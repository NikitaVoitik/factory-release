import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type TestInfo } from "@playwright/test";
import * as v from "valibot";
import { ReusableWorkerStartCoordinator } from "../../src/dispatcher/reusable-worker-start-coordinator.ts";
import { openFactoryDatabase } from "../../src/persistence/database.ts";
import { TaskStore } from "../../src/persistence/task-store.ts";
import { WorkerBootstrapMailbox } from "../../src/worker/ssm-bootstrap.ts";

const keyArn = "arn:aws:kms:us-east-1:123456789012:key/11111111-2222-3333-4444-555555555555";

const pinnedInstance = "i-synthetic-1";

type StartReceipt =
  | {
      readonly scenario: "lost_put" | "lost_start" | "wrong_identity";
      readonly putCount: number;
      readonly committedVersion: number | null;
      readonly startRequests: readonly string[];
      readonly finalLeaseState: "quarantined";
      readonly remainingQueuedTasks: 1;
    }
  | {
      readonly outcome: "queue_empty" | "start_requested" | "quarantined";
      readonly instanceId: string;
      readonly bootstrapVersion: number | null | undefined;
      readonly putCount: number;
      readonly remainingQueuedTasks: 1;
    };

// Failure matrix at the durable reservation -> SSM -> EC2 start boundary:
// lost Put response (may have committed), lost Start response (may have started),
// wrong Start identity, and coordinator restart with a second DB connection.
for (const failure of ["lost_put", "lost_start", "wrong_identity"] as const) {
  test(`ambiguous reusable start ${failure} fences its attempt and never reassigns`, async ({
    request: _request,
  }, testInfo) => {
    const root = await mkdtemp(join(tmpdir(), "factory-reusable-start-"));
    const databasePath = join(root, "factory.sqlite");
    const puts: Array<{ name: string; value: string; version: number }> = [];
    const server = fakeSsm(puts, failure === "lost_put");
    let mailbox: WorkerBootstrapMailbox | undefined;
    let reservedTaskStates: readonly (string | undefined)[] = [];

    try {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();

      if (!address || !(address instanceof Object)) {
        throw new Error("Fake SSM did not bind");
      }

      mailbox = new WorkerBootstrapMailbox({
        endpoint: `http://127.0.0.1:${address.port}`,
        region: "us-east-1",
        credentials: { accessKeyId: "SYNTHETIC", secretAccessKey: "SYNTHETIC" },
      });

      const database = openFactoryDatabase(databasePath);
      const starts: string[] = [];

      try {
        const store = new TaskStore(database);
        store.registerReusableWorker("worker-1", pinnedInstance);
        createTask(store, "task-1");
        createTask(store, "task-2");

        const coordinator = new ReusableWorkerStartCoordinator(
          store,
          mailbox,
          {
            async startInstance(instanceId) {
              starts.push(instanceId);

              if (failure === "lost_start") {
                throw new Error("synthetic-token must not escape in Start errors");
              }

              return { instanceId: failure === "wrong_identity" ? "i-other" : instanceId };
            },
          },
          keyArn,
        );

        const first = await coordinator.startNext("worker-1");
        expect(first).toMatchObject({ type: "quarantined", attemptId: expect.any(String) });
        expect(puts).toHaveLength(1);
        expect(starts).toEqual(failure === "lost_put" ? [] : [pinnedInstance]);
        expect(store.getReusableWorker("worker-1")).toMatchObject({
          state: "quarantined",
          bootstrapVersion: failure === "lost_put" ? null : 1,
        });

        const firstPut = puts[0];

        if (!firstPut) {
          throw new Error("No bootstrap was published");
        }

        const token = v.parse(
          v.strictObject({ attemptId: v.string(), bearerToken: v.string() }),
          JSON.parse(firstPut.value),
        );

        expect(Object.keys(token).toSorted()).toEqual(["attemptId", "bearerToken"]);

        if (first.type !== "quarantined") {
          throw new Error("Expected a quarantined start");
        }

        expect(token.attemptId).toBe(first.attemptId);
        expect(JSON.stringify(first)).not.toContain(token.bearerToken);
        expect(JSON.stringify(first)).not.toContain("synthetic-token");
        expect(store.getWorkOrder(token.attemptId, token.bearerToken)).toBeNull();
        reservedTaskStates = taskStates(store);
        expect(reservedTaskStates.filter((state) => state === "software_queued")).toHaveLength(1);
      } finally {
        database.$client.close();
      }

      const reopened = openFactoryDatabase(databasePath);

      try {
        const recovered = new TaskStore(reopened);

        const coordinator = new ReusableWorkerStartCoordinator(
          recovered,
          mailbox,
          {
            async startInstance(instanceId) {
              starts.push(instanceId);

              return { instanceId };
            },
          },
          keyArn,
        );

        expect(await coordinator.startNext("worker-1")).toEqual({ type: "queue_empty" });
        expect(recovered.getReusableWorker("worker-1")?.state).toBe("quarantined");
        expect(taskStates(recovered)).toEqual(reservedTaskStates);
        expect(puts).toHaveLength(1);
        expect(starts).toHaveLength(failure === "lost_put" ? 0 : 1);
      } finally {
        reopened.$client.close();
      }

      await attachReceipt(testInfo, {
        scenario: failure,
        putCount: puts.length,
        committedVersion: puts[0]?.version ?? null,
        startRequests: starts,
        finalLeaseState: "quarantined",
        remainingQueuedTasks: 1,
      });
    } finally {
      mailbox?.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(root, { recursive: true, force: true });
    }
  });
}

test("a reusable start publishes and persists a version before requesting the pinned instance", async ({
  request: _request,
}, testInfo) => {
  const root = await mkdtemp(join(tmpdir(), "factory-reusable-start-"));
  const puts: Array<{ name: string; value: string; version: number }> = [];
  const server = fakeSsm(puts, false);
  let mailbox: WorkerBootstrapMailbox | undefined;

  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();

    if (!address || !(address instanceof Object)) {
      throw new Error("Fake SSM did not bind");
    }

    mailbox = new WorkerBootstrapMailbox({
      endpoint: `http://127.0.0.1:${address.port}`,
      region: "us-east-1",
      credentials: { accessKeyId: "SYNTHETIC", secretAccessKey: "SYNTHETIC" },
    });
    const database = openFactoryDatabase(join(root, "factory.sqlite"));

    try {
      const store = new TaskStore(database);
      store.registerReusableWorker("worker-1", pinnedInstance);
      createTask(store, "task-1");
      createTask(store, "task-2");

      const coordinator = new ReusableWorkerStartCoordinator(
        store,
        mailbox,
        {
          async startInstance(instanceId) {
            expect(instanceId).toBe(pinnedInstance);
            expect(store.getReusableWorker("worker-1")).toMatchObject({
              state: "starting",
              bootstrapVersion: 1,
            });
            expect(puts).toHaveLength(1);

            return { instanceId };
          },
        },
        keyArn,
      );

      const result = await coordinator.startNext("worker-1");
      expect(result).toMatchObject({ type: "start_requested", instanceId: pinnedInstance });
      expect(store.getReusableWorker("worker-1")?.state).toBe("starting");
      const reservedTaskStates = taskStates(store);
      expect(reservedTaskStates).toEqual(
        expect.arrayContaining(["implementing", "software_queued"]),
      );
      expect(await coordinator.startNext("worker-1")).toEqual({ type: "queue_empty" });
      expect(taskStates(store)).toEqual(reservedTaskStates);
      await attachReceipt(testInfo, {
        outcome: result.type,
        instanceId: pinnedInstance,
        bootstrapVersion: store.getReusableWorker("worker-1")?.bootstrapVersion,
        putCount: puts.length,
        remainingQueuedTasks: 1,
      });
    } finally {
      database.$client.close();
    }
  } finally {
    mailbox?.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

// Queue timestamps can tie; insertion order is not a contract. A busy or
// quarantined worker must preserve both tasks' states regardless of which won.
function taskStates(store: TaskStore): readonly (string | undefined)[] {
  return ["task-1", "task-2"].map((id) => store.getTask(id)?.state);
}

function createTask(store: TaskStore, id: string): void {
  store.createTask(id, {
    source: "cli",
    title: `Synthetic ${id}`,
    description: "Synthetic remote work",
    complexity: "S",
    taskTypes: [],
  });
}

async function attachReceipt(testInfo: TestInfo, evidence: StartReceipt): Promise<void> {
  const path = testInfo.outputPath("reusable-start-receipt.json");

  await writeFile(path, JSON.stringify(evidence, null, 2));
  await testInfo.attach("reusable-start-receipt", { path, contentType: "application/json" });
}

function fakeSsm(
  puts: Array<{ name: string; value: string; version: number }>,
  loseFirstResponse: boolean,
) {
  return createServer((request, response) => {
    void (async () => {
      let body = "";
      request.setEncoding("utf8");

      for await (const chunk of request) {
        body += String(chunk);
      }

      const input = v.parse(v.object({ Name: v.string(), Value: v.string() }), JSON.parse(body));

      if (request.headers["x-amz-target"] !== "AmazonSSM.PutParameter") {
        response.statusCode = 400;
        response.end();

        return;
      }

      const version = puts.length + 1;
      puts.push({ name: input.Name, value: input.Value, version });
      response.setHeader("content-type", "application/x-amz-json-1.1");

      if (loseFirstResponse && version === 1) {
        response.statusCode = 503;
        response.end(JSON.stringify({ __type: "InternalServerError" }));
      } else {
        response.end(JSON.stringify({ Version: version }));
      }
    })().catch(() => {
      response.statusCode = 500;
      response.end();
    });
  });
}
