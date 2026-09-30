import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { digestAttemptCredential } from "../attempt-credential.ts";
import { openFactoryDatabase } from "./database.ts";
import { TaskStore } from "./task-store.ts";

// Failure matrix: two coordinators cannot lease the same stopped host; a
// restart cannot forget start intent; an unknown start is quarantined; a task
// result alone cannot free a host; stale boot, generation, and instance
// observations cannot release or acknowledge another attempt.
describe("reusable worker lease across coordinator connections", () => {
  it("atomically reserves one worker and work order, retaining start intent across reopen", async () => {
    await withStore(async (store, databasePath) => {
      expect(store.registerReusableWorker("worker-1", "i-synthetic-1")).toBe(true);
      expect(store.registerReusableWorker("worker-1", "i-synthetic-1")).toBe(false);
      expect(store.registerReusableWorker("worker-2", "i-synthetic-1")).toBe(false);
      expect(() => store.registerReusableWorker("worker_1", "i-synthetic-2")).toThrow(
        "Invalid reusable worker ID",
      );
      expect(store.getReusableWorker("worker_1")).toBeNull();
      expect(store.getReusableWorker("worker-2")).toBeNull();
      expect(
        store.reserveNextReusableWorkOrder(
          "worker-1",
          "unused-attempt",
          digestAttemptCredential("unused-token"),
        ),
      ).toBeNull();
      expect(store.getReusableWorker("worker-1")?.state).toBe("stopped");

      createTask(store, "first");
      createTask(store, "second");

      const first = store.reserveNextReusableWorkOrder(
        "worker-1",
        "attempt-1",
        digestAttemptCredential("first-token"),
      );

      expect(first).toMatchObject({
        workOrder: { task: { id: "first" }, attemptId: "attempt-1" },
        lease: {
          workerId: "worker-1",
          instanceId: "i-synthetic-1",
          generation: 1,
          attemptId: "attempt-1",
          state: "starting",
          bootId: null,
        },
      });
      expect(
        store.reserveNextReusableWorkOrder(
          "worker-1",
          "attempt-2",
          digestAttemptCredential("second-token"),
        ),
      ).toBeNull();
      expect(store.getTask("second")?.state).toBe("software_queued");

      const reopened = openFactoryDatabase(databasePath);

      try {
        const recovered = new TaskStore(reopened);

        expect(recovered.getReusableWorker("worker-1")).toMatchObject({
          state: "starting",
          attemptId: "attempt-1",
          generation: 1,
        });
        expect(recovered.getWorkOrder("attempt-1", "first-token")?.task.id).toBe("first");
        expect(
          recovered.reserveNextReusableWorkOrder(
            "worker-1",
            "attempt-2",
            digestAttemptCredential("second-token"),
          ),
        ).toBeNull();
        expect(recovered.getTask("second")?.state).toBe("software_queued");
      } finally {
        reopened.$client.close();
      }
    });
  });

  it("does not reuse a worker after a result until matching boot cleanup and verified stop", async () => {
    await withStore(async (store) => {
      store.registerReusableWorker("worker-1", "i-synthetic-1");
      createTask(store, "first");
      createTask(store, "second");
      expect(
        store.reserveNextReusableWorkOrder(
          "worker-1",
          "attempt-1",
          digestAttemptCredential("first-token"),
        )?.lease.generation,
      ).toBe(1);

      expect(store.recordReusableWorkerBootstrapVersion("worker-1", "attempt-1", 1, 1)).toBe(true);
      expect(store.acknowledgeReusableWorkerBoot("worker-1", "attempt-1", 0, "boot-1", 1)).toBe(
        false,
      );
      expect(store.acknowledgeReusableWorkerBoot("worker-1", "attempt-1", 1, "boot-1", 1)).toBe(
        true,
      );
      expect(store.acknowledgeReusableWorkerBoot("worker-1", "attempt-1", 1, "boot-1", 1)).toBe(
        true,
      );
      expect(store.acknowledgeReusableWorkerCleanup("worker-1", "attempt-1", 1, "boot-1")).toBe(
        false,
      );
      expect(
        store.finishSoftwareAttempt("first", "attempt-1", { outcome: "failed" }).accepted,
      ).toBe(true);
      expect(
        store.reserveNextReusableWorkOrder(
          "worker-1",
          "attempt-2",
          digestAttemptCredential("second-token"),
        ),
      ).toBeNull();

      expect(store.acknowledgeReusableWorkerCleanup("worker-1", "attempt-1", 1, "old-boot")).toBe(
        false,
      );
      expect(store.acknowledgeReusableWorkerCleanup("worker-1", "attempt-1", 1, "boot-1")).toBe(
        true,
      );
      expect(store.getReusableWorker("worker-1")?.state).toBe("stopping");
      expect(
        store.confirmReusableWorkerStopped("worker-1", "attempt-1", 1, "wrong-instance", 2),
      ).toBe(false);
      expect(store.getReusableWorker("worker-1")?.state).toBe("stopping");
      expect(
        store.confirmReusableWorkerStopped("worker-1", "attempt-1", 1, "i-synthetic-1", 2),
      ).toBe(true);

      const second = store.reserveNextReusableWorkOrder(
        "worker-1",
        "attempt-2",
        digestAttemptCredential("second-token"),
      );

      expect(second?.lease).toMatchObject({ generation: 2, state: "starting" });
      expect(second?.workOrder.task.id).toBe("second");
      expect(store.recordReusableWorkerBootstrapVersion("worker-1", "attempt-2", 2, 3)).toBe(true);
      expect(store.acknowledgeReusableWorkerBoot("worker-1", "attempt-1", 1, "boot-1", 1)).toBe(
        false,
      );
      expect(
        store.confirmReusableWorkerStopped("worker-1", "attempt-1", 1, "i-synthetic-1", 2),
      ).toBe(false);
      expect(store.acknowledgeReusableWorkerBoot("worker-1", "attempt-2", 2, "boot-1", 3)).toBe(
        false,
      );
      expect(store.getReusableWorker("worker-1")?.state).toBe("quarantined");
      expect(store.getWorkOrder("attempt-2", "second-token")).toBeNull();
    });
  });

  it("quarantines an ambiguous start and fences its credential without releasing the worker", async () => {
    await withStore(async (store, databasePath) => {
      store.registerReusableWorker("worker-1", "i-synthetic-1");
      createTask(store, "first");
      createTask(store, "second");
      store.reserveNextReusableWorkOrder(
        "worker-1",
        "attempt-1",
        digestAttemptCredential("first-token"),
      );

      expect(store.recordReusableWorkerBootstrapVersion("worker-1", "attempt-1", 1, 1)).toBe(true);
      expect(store.quarantineReusableWorker("worker-1", "attempt-1", 1)).toBe(true);
      expect(store.authenticateAttempt("first", "attempt-1", "software", "first-token")).toBe(
        false,
      );
      expect(store.acknowledgeReusableWorkerBoot("worker-1", "attempt-1", 1, "late-boot", 1)).toBe(
        false,
      );
      expect(
        store.reserveNextReusableWorkOrder(
          "worker-1",
          "attempt-2",
          digestAttemptCredential("second-token"),
        ),
      ).toBeNull();

      const reopened = openFactoryDatabase(databasePath);

      try {
        const recovered = new TaskStore(reopened);

        expect(recovered.getReusableWorker("worker-1")).toMatchObject({
          state: "quarantined",
          generation: 1,
          attemptId: "attempt-1",
        });
        expect(recovered.getWorkOrder("attempt-1", "first-token")).toBeNull();
        expect(recovered.getTask("second")?.state).toBe("software_queued");
      } finally {
        reopened.$client.close();
      }
    });
  });

  it("does not acknowledge boot or cleanup after another coordinator quarantines the attempt", async () => {
    await withStore(async (store, databasePath) => {
      store.registerReusableWorker("worker-1", "i-synthetic-1");
      createTask(store, "first");
      store.reserveNextReusableWorkOrder(
        "worker-1",
        "attempt-1",
        digestAttemptCredential("first-token"),
      );
      expect(store.recordReusableWorkerBootstrapVersion("worker-1", "attempt-1", 1, 1)).toBe(true);

      const secondConnection = openFactoryDatabase(databasePath);

      try {
        const other = new TaskStore(secondConnection);

        expect(store.authenticateAttempt("first", "attempt-1", "software", "first-token")).toBe(
          true,
        );
        expect(other.quarantineWorkOrder("attempt-1")).toBe(true);
        expect(store.acknowledgeReusableWorkerBoot("worker-1", "attempt-1", 1, "boot-1", 1)).toBe(
          false,
        );
        expect(store.getReusableWorker("worker-1")?.state).toBe("quarantined");

        store.registerReusableWorker("worker-2", "i-synthetic-2");
        createTask(store, "second");
        store.reserveNextReusableWorkOrder(
          "worker-2",
          "attempt-2",
          digestAttemptCredential("second-token"),
        );
        expect(store.recordReusableWorkerBootstrapVersion("worker-2", "attempt-2", 1, 2)).toBe(
          true,
        );
        expect(store.acknowledgeReusableWorkerBoot("worker-2", "attempt-2", 1, "boot-2", 2)).toBe(
          true,
        );
        expect(
          store.finishSoftwareAttempt("second", "attempt-2", { outcome: "failed" }).accepted,
        ).toBe(true);
        expect(store.authenticateAttempt("second", "attempt-2", "software", "second-token")).toBe(
          true,
        );
        expect(other.quarantineWorkOrder("attempt-2", true)).toBe(true);
        expect(store.acknowledgeReusableWorkerCleanup("worker-2", "attempt-2", 1, "boot-2")).toBe(
          false,
        );
        expect(store.getReusableWorker("worker-2")?.state).toBe("quarantined");
      } finally {
        secondConnection.$client.close();
      }
    });
  });

  it("quarantines an unexpected reboot rather than treating its new boot as the assigned process", async () => {
    await withStore(async (store) => {
      store.registerReusableWorker("worker-1", "i-synthetic-1");
      createTask(store, "first");
      store.reserveNextReusableWorkOrder(
        "worker-1",
        "attempt-1",
        digestAttemptCredential("first-token"),
      );

      expect(store.recordReusableWorkerBootstrapVersion("worker-1", "attempt-1", 1, 1)).toBe(true);
      expect(store.acknowledgeReusableWorkerBoot("worker-1", "attempt-1", 1, "boot-1", 1)).toBe(
        true,
      );
      expect(store.acknowledgeReusableWorkerBoot("worker-1", "attempt-1", 1, "boot-2", 1)).toBe(
        false,
      );
      expect(store.getReusableWorker("worker-1")?.state).toBe("quarantined");
      expect(store.getWorkOrder("attempt-1", "first-token")).toBeNull();
      expect(store.acknowledgeReusableWorkerCleanup("worker-1", "attempt-1", 1, "boot-1")).toBe(
        false,
      );
    });
  });

  it("revokes late callbacks when the host is quarantined after an accepted result", async () => {
    await withStore(async (store) => {
      store.registerReusableWorker("worker-1", "i-synthetic-1");
      createTask(store, "first");
      store.reserveNextReusableWorkOrder(
        "worker-1",
        "attempt-1",
        digestAttemptCredential("first-token"),
      );
      expect(store.recordReusableWorkerBootstrapVersion("worker-1", "attempt-1", 1, 1)).toBe(true);
      expect(store.acknowledgeReusableWorkerBoot("worker-1", "attempt-1", 1, "boot-1", 1)).toBe(
        true,
      );

      const result = { outcome: "failed" as const };

      expect(store.finishSoftwareAttempt("first", "attempt-1", result).accepted).toBe(true);
      expect(store.quarantineReusableWorker("worker-1", "attempt-1", 1)).toBe(true);
      expect(store.getReusableWorker("worker-1")?.state).toBe("quarantined");
      expect(store.authenticateAttempt("first", "attempt-1", "software", "first-token")).toBe(
        false,
      );
      expect(store.finishSoftwareAttempt("first", "attempt-1", result)).toMatchObject({
        accepted: false,
        reason: "attempt_quarantined",
      });
      expect(store.getTask("first")?.state).toBe("blocked");
      expect(store.getWorkOrderStatus("attempt-1")?.status).toBe("completed");
    });
  });

  it("quarantines a new boot observed after cleanup acknowledgement before confirming stop", async () => {
    await withStore(async (store) => {
      store.registerReusableWorker("worker-1", "i-synthetic-1");
      createTask(store, "first");
      store.reserveNextReusableWorkOrder(
        "worker-1",
        "attempt-1",
        digestAttemptCredential("first-token"),
      );
      expect(store.recordReusableWorkerBootstrapVersion("worker-1", "attempt-1", 1, 1)).toBe(true);
      expect(store.acknowledgeReusableWorkerBoot("worker-1", "attempt-1", 1, "boot-1", 1)).toBe(
        true,
      );
      expect(
        store.finishSoftwareAttempt("first", "attempt-1", { outcome: "failed" }).accepted,
      ).toBe(true);
      expect(store.acknowledgeReusableWorkerCleanup("worker-1", "attempt-1", 1, "boot-1")).toBe(
        true,
      );

      expect(store.acknowledgeReusableWorkerBoot("worker-1", "attempt-1", 1, "boot-2", 1)).toBe(
        false,
      );
      expect(store.getReusableWorker("worker-1")?.state).toBe("quarantined");
      expect(store.confirmReusableWorkerStopped("worker-1", "attempt-1", 1, "i-synthetic-1")).toBe(
        false,
      );
      expect(store.authenticateAttempt("first", "attempt-1", "software", "first-token")).toBe(
        false,
      );
    });
  });

  it("does not treat a coordinator-side failure as an accepted worker result", async () => {
    await withStore(async (store) => {
      store.registerReusableWorker("worker-1", "i-synthetic-1");
      createTask(store, "first");
      store.reserveNextReusableWorkOrder(
        "worker-1",
        "attempt-1",
        digestAttemptCredential("first-token"),
      );
      expect(store.recordReusableWorkerBootstrapVersion("worker-1", "attempt-1", 1, 1)).toBe(true);
      expect(store.acknowledgeReusableWorkerBoot("worker-1", "attempt-1", 1, "boot-1", 1)).toBe(
        true,
      );
      expect(store.failAttempt("first", "attempt-1", "software").accepted).toBe(true);

      expect(store.acknowledgeReusableWorkerCleanup("worker-1", "attempt-1", 1, "boot-1")).toBe(
        false,
      );
      expect(store.getReusableWorker("worker-1")?.state).toBe("running");
    });
  });

  it("requires a newer inactive mailbox version before reusing a stopped worker", async () => {
    await withStore(async (store, databasePath) => {
      store.registerReusableWorker("worker-1", "i-synthetic-1");
      createTask(store, "first");
      store.reserveNextReusableWorkOrder(
        "worker-1",
        "attempt-1",
        digestAttemptCredential("first-token"),
      );

      expect(store.recordReusableWorkerBootstrapVersion("worker-1", "attempt-1", 1, 1)).toBe(true);
      expect(store.recordReusableWorkerBootstrapVersion("worker-1", "attempt-1", 1, 1)).toBe(false);
      expect(store.acknowledgeReusableWorkerBoot("worker-1", "attempt-1", 1, "boot-1", 1)).toBe(
        true,
      );
      expect(
        store.finishSoftwareAttempt("first", "attempt-1", { outcome: "failed" }).accepted,
      ).toBe(true);
      expect(store.acknowledgeReusableWorkerCleanup("worker-1", "attempt-1", 1, "boot-1")).toBe(
        true,
      );
      expect(store.confirmReusableWorkerStopped("worker-1", "attempt-1", 1, "i-synthetic-1")).toBe(
        false,
      );
      expect(
        store.confirmReusableWorkerStopped("worker-1", "attempt-1", 1, "i-synthetic-1", 1),
      ).toBe(false);
      expect(store.getReusableWorker("worker-1")?.state).toBe("stopping");

      const reopened = openFactoryDatabase(databasePath);

      try {
        const recovered = new TaskStore(reopened);

        expect(recovered.getReusableWorker("worker-1")?.bootstrapVersion).toBe(1);
        expect(
          recovered.confirmReusableWorkerStopped("worker-1", "attempt-1", 1, "i-synthetic-1", 2),
        ).toBe(true);
        expect(recovered.getReusableWorker("worker-1")).toMatchObject({
          state: "stopped",
          bootstrapVersion: null,
          clearedVersion: 2,
        });

        createTask(recovered, "second");
        expect(
          recovered.reserveNextReusableWorkOrder(
            "worker-1",
            "attempt-2",
            digestAttemptCredential("second-token"),
          )?.lease.generation,
        ).toBe(2);
        expect(recovered.recordReusableWorkerBootstrapVersion("worker-1", "attempt-2", 2, 2)).toBe(
          false,
        );
        expect(recovered.recordReusableWorkerBootstrapVersion("worker-1", "attempt-2", 2, 3)).toBe(
          true,
        );
      } finally {
        reopened.$client.close();
      }
    });
  });

  it("quarantines an observed mailbox version that differs from the reserved attempt", async () => {
    await withStore(async (store) => {
      store.registerReusableWorker("worker-1", "i-synthetic-1");
      createTask(store, "first");
      store.reserveNextReusableWorkOrder(
        "worker-1",
        "attempt-1",
        digestAttemptCredential("first-token"),
      );
      expect(store.recordReusableWorkerBootstrapVersion("worker-1", "attempt-1", 1, 4)).toBe(true);

      expect(store.acknowledgeReusableWorkerBoot("worker-1", "attempt-1", 1, "boot-1", 3)).toBe(
        false,
      );
      expect(store.getReusableWorker("worker-1")?.state).toBe("quarantined");
      expect(store.authenticateAttempt("first", "attempt-1", "software", "first-token")).toBe(
        false,
      );
    });
  });

  it("cannot boot from an SSM write whose version was lost before durable recording", async () => {
    await withStore(async (store) => {
      store.registerReusableWorker("worker-1", "i-synthetic-1");
      createTask(store, "first");
      createTask(store, "second");
      store.reserveNextReusableWorkOrder(
        "worker-1",
        "attempt-1",
        digestAttemptCredential("first-token"),
      );

      // SSM may have accepted a write despite losing its response. The lease
      // has no recorded version, so even this boot ID cannot prove ownership.
      expect(store.acknowledgeReusableWorkerBoot("worker-1", "attempt-1", 1, "boot-1")).toBe(false);
      expect(store.getReusableWorker("worker-1")?.state).toBe("quarantined");
      expect(store.authenticateAttempt("first", "attempt-1", "software", "first-token")).toBe(
        false,
      );
      expect(
        store.reserveNextReusableWorkOrder(
          "worker-1",
          "attempt-2",
          digestAttemptCredential("second-token"),
        ),
      ).toBeNull();
    });
  });
});

function createTask(store: TaskStore, id: string): void {
  store.createTask(id, {
    source: "cli",
    title: `Synthetic ${id}`,
    description: `Synthetic ${id} work`,
    complexity: "S",
    taskTypes: [],
  });
}

async function withStore(
  run: (store: TaskStore, databasePath: string) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "factory-worker-lease-"));

  try {
    const databasePath = join(root, "factory.sqlite");
    const database = openFactoryDatabase(databasePath);

    try {
      let nextId = 0;

      const store = new TaskStore(
        database,
        () => `lease-${String(++nextId).padStart(6, "0")}`,
        () => "2026-01-01T00:00:00.000Z",
      );

      await run(store, databasePath);
    } finally {
      database.$client.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
