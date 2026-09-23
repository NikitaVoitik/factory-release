import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  LocalDispatcher,
  type LaunchRequest,
  type WorkerHandle,
  type WorkerLauncher,
} from "../dispatcher/local-dispatcher.ts";
import type { NotionTaskStatus, NotionTaskStatusSink } from "../notion/notion-task-source.ts";
import { openFactoryDatabase } from "../persistence/database.ts";
import { TaskStore } from "../persistence/task-store.ts";
import type { QaReport } from "../worker/qa-report.ts";
import { CoordinatorRunner } from "./coordinator-runner.ts";

describe("CoordinatorRunner", () => {
  it("runs the Notion software, QA failure, software fix, and QA pass cycle", async () => {
    const directory = mkdtempSync(join(tmpdir(), "product-factory-runner-"));
    const database = openFactoryDatabase(join(directory, "factory.sqlite"));

    const store = new TaskStore(
      database,
      createIdSequence([
        "software-queue-1",
        "claim-1",
        "qa-queue-1",
        "claim-2",
        "software-queue-2",
        "claim-3",
        "qa-queue-2",
        "claim-4",
      ]),
      () => "2026-04-20T10:00:00.000Z",
    );

    const software = new RecordingLauncher();
    const qa = new RecordingLauncher();
    const notion = new RecordingNotionStatusSink();
    const errors: unknown[] = [];

    const dispatcher = new LocalDispatcher(
      store,
      software,
      qa,
      createIdSequence([
        "software-attempt-1",
        "qa-attempt-1",
        "software-attempt-2",
        "qa-attempt-2",
      ]),
    );

    const runner = new CoordinatorRunner(store, dispatcher, notion, (error) => errors.push(error));

    try {
      store.createTask("task-1", {
        source: "notion",
        sourceId: "notion-page-1",
        title: "Repair board loading",
        description: "Make the board load, then verify the fix.",
        complexity: "S",
        taskTypes: ["Bug"],
      });

      await runner.runOnce();
      expect(software.requests.map((request) => request.attemptId)).toEqual(["software-attempt-1"]);

      expect(
        store.finishSoftwareAttempt("task-1", "software-attempt-1", {
          outcome: "prepped",
          publications: [
            {
              repository: "client",
              branch: "factory/task-1",
              url: "https://github.com/example-org/client/pull/42",
            },
          ],
        }).accepted,
      ).toBe(true);
      await runner.runOnce();
      expect(qa.requests.map((request) => request.attemptId)).toEqual(["qa-attempt-1"]);

      expect(store.finishQaAttempt("task-1", "qa-attempt-1", qaReport("failed")).accepted).toBe(
        true,
      );
      await runner.runOnce();
      expect(software.requests.map((request) => request.attemptId)).toEqual([
        "software-attempt-1",
        "software-attempt-2",
      ]);

      expect(
        store.finishSoftwareAttempt("task-1", "software-attempt-2", {
          outcome: "prepped",
          publications: [
            {
              repository: "client",
              branch: "factory/task-1",
              url: "https://github.com/example-org/client/pull/42",
            },
          ],
        }).accepted,
      ).toBe(true);
      await runner.runOnce();
      expect(qa.requests.map((request) => request.attemptId)).toEqual([
        "qa-attempt-1",
        "qa-attempt-2",
      ]);

      expect(store.finishQaAttempt("task-1", "qa-attempt-2", qaReport("passed")).accepted).toBe(
        true,
      );
      await runner.runOnce();

      expect(notion.updates).toEqual([
        { pageId: "notion-page-1", status: "Prepped" },
        { pageId: "notion-page-1", status: "QA Failed" },
        { pageId: "notion-page-1", status: "Prepped" },
        { pageId: "notion-page-1", status: "QA Passed" },
      ]);
      expect(store.getPendingNotionStatusUpdates()).toEqual([]);
      expect(store.getTask("task-1")).toMatchObject({
        state: "qa_passed",
        activeAttempt: null,
        queueEntry: null,
      });
      expect(errors).toEqual([]);
    } finally {
      database.$client.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("leaves failed Notion updates pending for a later retry", async () => {
    const directory = mkdtempSync(join(tmpdir(), "product-factory-runner-retry-"));
    const database = openFactoryDatabase(join(directory, "factory.sqlite"));

    const store = new TaskStore(
      database,
      createIdSequence([
        "software-queue-1",
        "claim-1",
        "qa-queue-1",
        "claim-2",
        "software-queue-2",
        "claim-3",
      ]),
      () => "2026-04-20T10:00:00.000Z",
    );

    const software = new RecordingLauncher();

    const dispatcher = new LocalDispatcher(
      store,
      software,
      new RecordingLauncher(),
      createIdSequence(["software-attempt-1", "qa-attempt-1", "software-attempt-2"]),
    );

    const errors: unknown[] = [];
    let shouldFail = true;
    let pollCalls = 0;
    let activePolls = 0;
    let maximumActivePolls = 0;

    const notion: NotionTaskStatusSink = {
      updateStatus: async () => {
        if (shouldFail) {
          shouldFail = false;
          throw new Error("Notion is unavailable");
        }
      },
    };

    const triggerSource = {
      pollInQa: async () => {
        const call = ++pollCalls;
        activePolls += 1;
        maximumActivePolls = Math.max(maximumActivePolls, activePolls);
        await new Promise<void>((resolve) => setImmediate(resolve));
        activePolls -= 1;

        if (call === 1) {
          throw new Error("Notion polling is unavailable");
        }

        return [];
      },
    };

    const runner = new CoordinatorRunner(
      store,
      dispatcher,
      notion,
      (error) => errors.push(error),
      1_000,
      triggerSource,
    );

    try {
      store.createTask("task-1", {
        source: "notion",
        sourceId: "notion-page-1",
        title: "Retry status synchronization",
        description: "Do not lose the status when Notion is unavailable.",
        complexity: "S",
        taskTypes: [],
      });
      await runner.runOnce();
      store.finishSoftwareAttempt("task-1", "software-attempt-1", {
        outcome: "prepped",
        publications: [
          {
            repository: "client",
            branch: "factory/task-1",
            url: "https://github.com/example-org/client/pull/42",
          },
        ],
      });

      await runner.runOnce();
      store.finishQaAttempt("task-1", "qa-attempt-1", qaReport("failed"));

      await runner.runOnce();
      expect(store.getPendingNotionStatusUpdates()).toHaveLength(1);
      expect(errors).toHaveLength(2);

      await Promise.all([runner.runOnce(), runner.runOnce()]);
      expect(store.getPendingNotionStatusUpdates()).toEqual([]);
      expect(pollCalls).toBe(4);
      expect(maximumActivePolls).toBe(1);
    } finally {
      database.$client.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

class RecordingLauncher implements WorkerLauncher {
  readonly requests: LaunchRequest[] = [];

  async launch(request: LaunchRequest): Promise<WorkerHandle> {
    this.requests.push(request);

    return {
      abort: () => undefined,
      start: async () => undefined,
    };
  }
}

class RecordingNotionStatusSink implements NotionTaskStatusSink {
  readonly updates: { readonly pageId: string; readonly status: NotionTaskStatus }[] = [];

  async updateStatus(pageId: string, status: NotionTaskStatus): Promise<void> {
    this.updates.push({ pageId, status });
  }
}

function createIdSequence(ids: readonly string[]): () => string {
  let index = 0;

  return () => {
    const id = ids[index];

    if (!id) {
      throw new Error("Test requested more IDs than provided");
    }

    index += 1;

    return id;
  };
}

function qaReport(outcome: "passed" | "failed"): QaReport {
  return {
    outcome,
    summary: `QA ${outcome}.`,
    blockingReason: null,
    repositories: [],
    evidencePackage: {
      status: "complete",
      warnings: [],
      directory: "/artifacts/task/task-attempt",
      report: "report.json",
      manifest: "manifest.json",
    },
    checks: [
      {
        checkId: "task-check",
        name: "Task check",
        status: outcome,
        expected: "The task works.",
        observed: `The task ${outcome}.`,
        evidence: [],
        startedAt: "2026-04-20T10:00:00.000Z",
        completedAt: "2026-04-20T10:01:00.000Z",
      },
    ],
  };
}
