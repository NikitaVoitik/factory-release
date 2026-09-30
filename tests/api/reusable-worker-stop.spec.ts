import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type TestInfo } from "@playwright/test";
import { digestAttemptCredential } from "../../src/attempt-credential.ts";
import {
  ReusableWorkerStopCoordinator,
  type InstanceObservation,
} from "../../src/dispatcher/reusable-worker-stop-coordinator.ts";
import { openFactoryDatabase } from "../../src/persistence/database.ts";
import { TaskStore } from "../../src/persistence/task-store.ts";

const lease = { workerId: "worker-1", attemptId: "attempt-1", generation: 1, bootId: "boot-1" };

const pinnedInstance = "i-synthetic-1";

const keyArn = "arn:aws:kms:us-east-1:123456789012:key/11111111-2222-3333-4444-555555555555";

// Failure matrix at the coordinator/store boundary:
// result without current-boot cleanup ACK -> no Stop, describe, or clear;
// stale boot/generation -> no Stop; Stop with unknown result or wrong instance ->
// quarantine; Stop accepted but describe pending -> lease held, no clear;
// wrong-instance or failed describe -> no release; stopped observation alone ->
// no release until newer inactive mailbox version; lost/invalid clear ->
// quarantine/hold; reopened DB observation -> no second Stop request.
test("only a newly acknowledged cleanup can request Stop for the pinned host", async ({
  request: _request,
}, testInfo) => {
  await withFixture(testInfo, async ({ store, coordinator, events }) => {
    expect(store.finishSoftwareAttempt("task-1", "attempt-1", { outcome: "failed" }).accepted).toBe(
      true,
    );
    expect(await coordinator.onCleanupAcknowledged(lease)).toBe("held");
    expect(events).toEqual([]);
    expect(store.getReusableWorker(lease.workerId)?.state).toBe("running");
    expect(store.acknowledgeReusableWorkerCleanup("worker-1", "attempt-1", 1, "old-boot")).toBe(
      false,
    );
    expect(await coordinator.onCleanupAcknowledged({ ...lease, bootId: "old-boot" })).toBe("held");
    expect(events).toEqual([]);

    expect(store.acknowledgeReusableWorkerCleanup(...leaseArgs())).toBe(true);
    expect(await coordinator.onCleanupAcknowledged(lease)).toBe("held");
    expect(events).toEqual([`stop:${pinnedInstance}`, `describe:${pinnedInstance}`]);
    expect(store.getReusableWorker(lease.workerId)?.state).toBe("stopping");
    expect(await coordinator.onCleanupAcknowledged(lease)).toBe("held");
    expect(events).toHaveLength(2);
    expect(await coordinator.observeStopped({ ...lease, generation: 0 })).toBe("held");
    expect(events).toHaveLength(2);
  });
});

test("an accepted Stop is not proof of stop; recovery only observes and releases after clearing", async ({
  request: _request,
}, testInfo) => {
  await withFixture(testInfo, async ({ store, databasePath, coordinator, events, control }) => {
    acknowledgeCompletedCleanup(store);
    control.observation = { instanceId: pinnedInstance, state: "stopping" };
    expect(await coordinator.onCleanupAcknowledged(lease)).toBe("held");
    expect(events).toEqual([`stop:${pinnedInstance}`, `describe:${pinnedInstance}`]);
    expect(store.getReusableWorker(lease.workerId)?.state).toBe("stopping");

    const reopened = openFactoryDatabase(databasePath);

    try {
      const recoveredStore = new TaskStore(reopened);
      const recovered = createCoordinator(recoveredStore, events, control);

      control.observation = { instanceId: pinnedInstance, state: "pending" };
      expect(await recovered.observeStopped(lease)).toBe("held");
      expect(recoveredStore.getReusableWorker(lease.workerId)?.state).toBe("stopping");
      control.observation = { instanceId: pinnedInstance, state: "stopped" };
      expect(await recovered.observeStopped(lease)).toBe("released");
      expect(events).toEqual([
        `stop:${pinnedInstance}`,
        `describe:${pinnedInstance}`,
        `describe:${pinnedInstance}`,
        `describe:${pinnedInstance}`,
        `clear:${lease.workerId}`,
      ]);
      expect(recoveredStore.getReusableWorker(lease.workerId)).toMatchObject({
        state: "stopped",
        clearedVersion: 2,
        attemptId: null,
      });
      expect(await recovered.observeStopped(lease)).toBe("held");
      expect(events).toHaveLength(5);
    } finally {
      reopened.$client.close();
    }
  });
});

test("ambiguous Stop results quarantine instead of accepting a later stopped observation", async ({
  request: _request,
}, testInfo) => {
  await Promise.all(
    (
      [
        null,
        { instanceId: "i-different", state: "stopping" },
        { instanceId: pinnedInstance, state: "unknown" },
      ] as const
    ).map((result) =>
      withFixture(testInfo, async ({ store, coordinator, events, control }) => {
        acknowledgeCompletedCleanup(store);
        control.stopResult = result;
        expect(await coordinator.onCleanupAcknowledged(lease)).toBe("quarantined");
        expect(events).toEqual([`stop:${pinnedInstance}`]);
        expect(store.getReusableWorker(lease.workerId)?.state).toBe("quarantined");
        expect(await coordinator.observeStopped(lease)).toBe("held");
        expect(events).toHaveLength(1);
      }),
    ),
  );
});

test("wrong-instance and unknown observations never clear the mailbox", async ({
  request: _request,
}, testInfo) => {
  await Promise.all(
    ([{ instanceId: "i-different", state: "stopped" }, null] as const).map((observation) =>
      withFixture(testInfo, async ({ store, coordinator, events, control }) => {
        acknowledgeCompletedCleanup(store);
        control.observation = observation;
        expect(await coordinator.onCleanupAcknowledged(lease)).toBe(
          observation ? "quarantined" : "held",
        );
        expect(events).toEqual([`stop:${pinnedInstance}`, `describe:${pinnedInstance}`]);
        expect(store.getReusableWorker(lease.workerId)?.state).toBe(
          observation ? "quarantined" : "stopping",
        );
      }),
    ),
  );
});

test("a lost clear response or a non-newer version cannot release the host", async ({
  request: _request,
}, testInfo) => {
  await Promise.all(
    (["lost", 1] as const).map((clearResponse) =>
      withFixture(testInfo, async ({ store, coordinator, events, control }) => {
        acknowledgeCompletedCleanup(store);
        control.observation = { instanceId: pinnedInstance, state: "stopped" };
        control.clearResponse = clearResponse;
        expect(await coordinator.onCleanupAcknowledged(lease)).toBe("quarantined");
        expect(events).toEqual([
          `stop:${pinnedInstance}`,
          `describe:${pinnedInstance}`,
          `clear:${lease.workerId}`,
        ]);
        expect(store.getReusableWorker(lease.workerId)?.state).toBe("quarantined");
        expect(await coordinator.observeStopped(lease)).toBe("held");
        expect(events).toHaveLength(3);
      }),
    ),
  );
});

type StopResult = { instanceId: string; state: "stopping" | "stopped" | "unknown" } | null;

type Control = {
  stopResult: StopResult;
  observation: InstanceObservation | null;
  clearResponse: number | "lost";
};

function createCoordinator(store: TaskStore, events: string[], control: Control) {
  return new ReusableWorkerStopCoordinator(store, {
    stopInstance: async (instanceId) => {
      events.push(`stop:${instanceId}`);

      return control.stopResult;
    },
    describeInstance: async (instanceId) => {
      events.push(`describe:${instanceId}`);

      return control.observation;
    },
    mailbox: {
      clear: async (workerId, receivedKeyArn) => {
        expect(receivedKeyArn).toBe(keyArn);
        events.push(`clear:${workerId}`);

        if (control.clearResponse === "lost") {
          throw new Error("response lost after write");
        }

        return control.clearResponse;
      },
    },
    keyArn,
  });
}

async function withFixture(
  testInfo: TestInfo,
  run: (fixture: {
    store: TaskStore;
    databasePath: string;
    coordinator: ReturnType<typeof createCoordinator>;
    events: string[];
    control: Control;
  }) => Promise<void>,
) {
  const root = await mkdtemp(join(tmpdir(), "factory-stop-"));
  const databasePath = join(root, "factory.sqlite");
  const database = openFactoryDatabase(databasePath);
  const store = new TaskStore(database);
  const events: string[] = [];

  const control: Control = {
    stopResult: { instanceId: pinnedInstance, state: "stopping" },
    observation: { instanceId: pinnedInstance, state: "running" },
    clearResponse: 2,
  };

  try {
    expect(store.registerReusableWorker(lease.workerId, pinnedInstance)).toBe(true);
    store.createTask("task-1", {
      source: "cli",
      title: "Synthetic work",
      description: "No live resource",
      complexity: "S",
      taskTypes: [],
    });
    expect(
      store.reserveNextReusableWorkOrder(
        lease.workerId,
        lease.attemptId,
        digestAttemptCredential("synthetic-stop-token"),
      )?.lease.generation,
    ).toBe(1);
    expect(store.recordReusableWorkerBootstrapVersion("worker-1", "attempt-1", 1, 1)).toBe(true);
    expect(store.acknowledgeReusableWorkerBoot("worker-1", "attempt-1", 1, "boot-1", 1)).toBe(true);
    await run({
      store,
      databasePath,
      coordinator: createCoordinator(store, events, control),
      events,
      control,
    });
  } finally {
    try {
      await testInfo.attach("reusable-worker-stop-receipt", {
        body: JSON.stringify({
          events,
          state: store.getReusableWorker(lease.workerId)?.state ?? null,
        }),
        contentType: "application/json",
      });
    } finally {
      database.$client.close();
      await rm(root, { recursive: true, force: true });
    }
  }
}

function leaseArgs(): [string, string, number, string] {
  return [lease.workerId, lease.attemptId, lease.generation, lease.bootId];
}

function acknowledgeCompletedCleanup(store: TaskStore) {
  expect(store.finishSoftwareAttempt("task-1", "attempt-1", { outcome: "failed" }).accepted).toBe(
    true,
  );
  expect(store.acknowledgeReusableWorkerCleanup(...leaseArgs())).toBe(true);
}
