import { createServer, type Server } from "node:http";
import * as v from "valibot";
import { test, expect } from "vitest";
import { openFactoryDatabase } from "../persistence/database.ts";
import { TaskStore } from "../persistence/task-store.ts";
import { DeploymentDrain } from "../coordinator/deployment-drain.ts";
import { createControlPlaneHandler } from "./handler.ts";
import { digestAttemptCredential } from "../attempt-credential.ts";
import { qaRuntimeSelection } from "../dispatcher/local-qa-process-launcher.ts";

for (const scenario of [
  { source: "notion", trigger: "Prepped", outcome: "blocked" },
  { source: "notion", trigger: "In QA", outcome: "passed" },
  { source: "notion", trigger: "Prepped", outcome: "failed" },
  { source: "agent", trigger: null, outcome: "blocked" },
] as const) {
  test(`QA retry replays ${scenario.source} ${scenario.trigger ?? "request"} after ${scenario.outcome}`, async () => {
    const database = openFactoryDatabase(":memory:");
    const store = new TaskStore(database);

    const input = {
      source: scenario.source,
      sourceId: "retry-source",
      title: "Replay original QA trigger",
      description: "Check the original task inputs",
      complexity: "L" as const,
      taskTypes: ["Bug" as const],
      pullRequests: [
        {
          repository: "client" as const,
          branch: "feature/replay",
          url: "https://github.com/example-org/client/pull/42",
        },
      ],
    };

    const admitted = scenario.trigger
      ? store.acceptNotionTrigger(input, scenario.trigger, "2026-10-14T01:00:00.000Z")
      : { outcome: "accepted", task: store.admitAgentQa(null, input) };

    if (admitted.outcome !== "accepted" || !("task" in admitted)) {
      throw new Error("Fixture admission failed");
    }

    const taskId = admitted.task.id;

    const original = store.reserveNextWorkOrder(
      "original-attempt",
      digestAttemptCredential("original-credential"),
      "qa",
    );

    if (!original) {
      throw new Error("Fixture reservation failed");
    }

    store.finishQaAttempt(taskId, "original-attempt", {
      outcome: scenario.outcome,
      summary: "Original QA result",
      blockingReason: scenario.outcome === "blocked" ? "Synthetic blocker" : null,
      checks: [],
      repositories: [],
      evidencePackage: { status: "unavailable", warnings: [] },
    });

    const handler = createControlPlaneHandler({
      database,
      store,
      drain: new DeploymentDrain(database, undefined),
      token: "management-secret-for-test-only-123456",
      agents: async () => [],
      connections: () => ({ slack: false, notion: false, github: "runtime", evidence: false }),
      changed: () => undefined,
    });

    const server = createServer((incoming, outgoing) => {
      void handler(incoming, outgoing, new URL(incoming.url ?? "/", "http://fixture").pathname);
    });

    const origin = await listen(server);

    const headers = {
      authorization: "Bearer management-secret-for-test-only-123456",
      "x-factory-actor": "operator@example.com",
      "content-type": "application/json",
    };

    const action = {
      action: "retry-qa",
      taskId,
      expectedVersion: store.getTask(taskId)?.version,
    };

    const retry = (data = action) =>
      fetch(origin + "/control-plane/v1/actions", {
        method: "POST",
        headers,
        body: JSON.stringify(data),
      });

    const detail = () => fetch(origin + `/control-plane/v1/tasks/${taskId}`, { headers });

    try {
      expect(await (await detail()).json()).toMatchObject({ task: { canRetryQa: true } });
      expect((await retry({ ...action, expectedVersion: 1 })).status).toBe(409);
      expect((await retry()).status).toBe(200);
      expect((await retry()).status).toBe(409);
      expect(
        (await retry({ ...action, expectedVersion: store.getTask(taskId)?.version })).status,
      ).toBe(409);
      expect(await (await detail()).json()).toMatchObject({
        task: { state: "qa_queued", canRetryQa: false },
        reports: [{ attemptId: "original-attempt", summary: "Original QA result" }],
      });

      const replay = store.reserveNextWorkOrder(
        "replayed-attempt",
        digestAttemptCredential("replayed-credential"),
        "qa",
      );

      expect(replay).toMatchObject({
        claim: { workType: "qa", notionTriggerStatus: scenario.trigger },
        task: {
          source: scenario.source,
          sourceId: input.sourceId,
          description: input.description,
          pullRequests: input.pullRequests,
        },
      });

      if (!replay) {
        throw new Error("Retry did not reach the regular dispatcher");
      }

      expect(qaRuntimeSelection(replay, { client: "local", backend: "local" })).toEqual(
        scenario.trigger === "In QA"
          ? { client: "staging", backend: "staging" }
          : { client: "local", backend: "staging" },
      );
      expect(
        (await retry({ ...action, expectedVersion: store.getTask(taskId)?.version })).status,
      ).toBe(409);
      store.finishQaAttempt(taskId, "replayed-attempt", {
        outcome: "blocked",
        summary: "Retry result",
        blockingReason: "Synthetic blocker",
        checks: [],
        repositories: [],
        evidencePackage: { status: "unavailable", warnings: [] },
      });
      // Even a settled attempt cannot be replayed while operator reconciliation is needed.
      database.$client
        .prepare("UPDATE work_orders SET status='quarantined' WHERE attempt_id=?")
        .run("replayed-attempt");
      expect(
        (await retry({ ...action, expectedVersion: store.getTask(taskId)?.version })).status,
      ).toBe(409);
      expect(await (await detail()).json()).toMatchObject({ task: { canRetryQa: false } });
    } finally {
      await close(server);
      database.$client.close();
    }
  });
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = v.parse(v.object({ port: v.number() }), server.address());

  return `http://127.0.0.1:${address.port}`;
}

async function close(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) =>
    server.close((error) => {
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    }),
  );
}
