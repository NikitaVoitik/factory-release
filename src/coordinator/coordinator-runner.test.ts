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

    const input = {
      source: "notion" as const,
      sourceId: "notion-page-1",
      title: "Repair board loading",
      description: "Make the board load, then verify the fix.",
      complexity: "S" as const,
      taskTypes: ["Bug" as const],
    };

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

    const runner = new CoordinatorRunner(
      store,
      dispatcher,
      notion,
      (error) => errors.push(error),
      1_000,
      {
        pollTriggers: async () =>
          notion.updates.flatMap((update, index) =>
            update.status === "Prepped"
              ? [
                  {
                    pageId: update.pageId,
                    status: "Prepped" as const,
                    editedAt: new Date(
                      Date.parse("2026-04-20T10:00:00.000Z") + index,
                    ).toISOString(),
                    pageUrl: "https://notion.so/notion-page-1",
                  },
                ]
              : [],
          ),
        fetchTask: async () => input,
      },
      1_000,
      undefined,
      undefined,
      { stateOf: async () => "open" as const },
    );

    try {
      store.initializeNotionPolling("2026-04-20T09:00:00.000Z");
      store.createTask("task-1", input);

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
      expect(qa.requests).toEqual([]);
      expect(notion.updates).toEqual([{ pageId: "notion-page-1", status: "Prepped" }]);
      await runner.pollNotion();
      await runner.runOnce();
      expect(qa.requests.map((request) => request.attemptId)).toEqual(["qa-attempt-1"]);
      expect(qa.requests[0]?.claim.notionTriggerStatus).toBe("Prepped");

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
      expect(qa.requests.map((request) => request.attemptId)).toEqual(["qa-attempt-1"]);
      await runner.pollNotion();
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
        { pageId: "notion-page-1", status: "In review" },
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
      createIdSequence(["software-queue-1", "claim-1", "qa-queue-1"]),
      () => "2026-04-20T10:00:00.000Z",
    );

    const software = new RecordingLauncher();

    const dispatcher = new LocalDispatcher(
      store,
      software,
      new RecordingLauncher(),
      createIdSequence(["software-attempt-1"]),
    );

    const errors: unknown[] = [];
    let shouldFail = true;

    const notion: NotionTaskStatusSink = {
      updateStatus: async () => {
        if (shouldFail) {
          shouldFail = false;
          throw new Error("Notion is unavailable");
        }
      },
    };

    const runner = new CoordinatorRunner(store, dispatcher, notion, (error) => errors.push(error));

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
      expect(store.getPendingNotionStatusUpdates()).toHaveLength(1);
      expect(errors).toHaveLength(1);

      await Promise.all([runner.runOnce(), runner.runOnce()]);
      expect(store.getPendingNotionStatusUpdates()).toEqual([]);
    } finally {
      database.$client.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("delivers the outbox without dispatching QA while a Notion poll is unresolved", async () => {
    const directory = mkdtempSync(join(tmpdir(), "product-factory-independent-poll-"));
    const database = openFactoryDatabase(join(directory, "factory.sqlite"));

    const store = new TaskStore(
      database,
      createIdSequence(["software-queue", "claim", "qa-queue", "qa-claim"]),
      () => "2026-05-01T12:00:00.000Z",
    );

    const qa = new RecordingLauncher();
    const notion = new RecordingNotionStatusSink();

    const dispatcher = new LocalDispatcher(
      store,
      new RecordingLauncher(),
      qa,
      createIdSequence(["qa-attempt"]),
    );

    let resolvePoll: ((value: readonly []) => void) | undefined;
    let pollCalls = 0;
    let pollStart: string | undefined;

    const poll = new Promise<readonly []>((resolve) => {
      resolvePoll = resolve;
    });

    const runner = new CoordinatorRunner(store, dispatcher, notion, undefined, 1_000, {
      fetchTask: async () => {
        throw new Error("Unexpected snapshot fetch");
      },
      pollTriggers: (editedFrom) => {
        pollCalls += 1;
        pollStart = editedFrom;

        return poll;
      },
    });

    try {
      store.initializeNotionPolling("2026-05-01T11:00:00.000Z");
      store.createTask("task", {
        source: "notion",
        sourceId: "page",
        title: "Task",
        description: "Description",
        complexity: "S",
        taskTypes: [],
      });
      const claim = store.claimNext();

      if (!claim) {
        throw new Error("Expected software claim");
      }

      store.startClaim(
        claim.id,
        claim.claimId,
        "software-attempt",
        claim.taskVersion,
        "0".repeat(64),
      );
      store.finishSoftwareAttempt("task", "software-attempt", {
        outcome: "prepped",
        publications: [
          {
            repository: "client",
            branch: "factory/task",
            url: "https://github.com/example-org/client/pull/42",
          },
        ],
      });

      const firstPoll = runner.pollNotion();
      const secondPoll = runner.pollNotion();
      await runner.runOnce();

      expect(pollCalls).toBe(1);
      expect(pollStart).toBe("2026-05-01T10:59:00.000Z");
      expect(qa.requests).toHaveLength(0);
      expect(notion.updates).toEqual([{ pageId: "page", status: "Prepped" }]);

      resolvePoll?.([]);
      await Promise.all([firstPoll, secondPoll]);
    } finally {
      database.$client.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("isolates a bad page and wakes dispatch immediately for a valid edited page", async () => {
    const directory = mkdtempSync(join(tmpdir(), "product-factory-isolated-page-"));
    const database = openFactoryDatabase(join(directory, "factory.sqlite"));

    const store = new TaskStore(
      database,
      createIdSequence(["task", "qa-queue", "claim"]),
      () => "2026-05-01T12:00:00.000Z",
    );

    const qa = new RecordingLauncher();
    const errors: Error[] = [];
    let snapshotCalls = 0;

    const runner = new CoordinatorRunner(
      store,
      new LocalDispatcher(store, new RecordingLauncher(), qa, createIdSequence(["qa-attempt"])),
      undefined,
      (error) => errors.push(error),
      60_000,
      {
        pollTriggers: async () => [
          {
            pageId: "bad-page",
            status: "In QA" as const,
            editedAt: "2026-05-01T11:00:00.000Z",
            pageUrl: "https://notion.so/bad-page",
          },
          {
            pageId: "valid-page",
            status: "In QA" as const,
            editedAt: "2026-05-01T11:00:00.000Z",
            pageUrl: "https://notion.so/valid-page",
          },
        ],
        fetchTask: async (url: string) => {
          snapshotCalls += 1;

          if (url.endsWith("bad-page")) {
            throw new Error("invalid snapshot");
          }

          return {
            source: "notion" as const,
            sourceId: "valid-page",
            title: "Valid",
            description: "Valid snapshot",
            complexity: "S" as const,
            taskTypes: [],
          };
        },
      },
    );

    try {
      store.initializeNotionPolling("2026-05-01T10:00:00.000Z");
      await runner.pollNotion();
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(qa.requests).toHaveLength(1);
      expect(errors.map((error) => error.message)).toEqual([
        "Could not read Notion page snapshot bad-page: Error: invalid snapshot",
      ]);
      expect(store.getNotionTriggerEvents("bad-page")).toMatchObject([
        { outcome: "rejected_snapshot", taskId: null },
      ]);
      expect(store.getNotionTriggerEvents("valid-page")).toMatchObject([
        { outcome: "accepted", taskId: "task" },
      ]);

      await runner.pollNotion();
      expect(snapshotCalls).toBe(2);
    } finally {
      database.$client.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("initializes the first runner without querying and lets the next runner poll from the cursor", async () => {
    const directory = mkdtempSync(join(tmpdir(), "product-factory-concurrent-baseline-"));
    const path = join(directory, "factory.sqlite");
    const firstDatabase = openFactoryDatabase(path);
    const secondDatabase = openFactoryDatabase(path);
    const firstStore = new TaskStore(firstDatabase);
    const secondStore = new TaskStore(secondDatabase);
    const firstPoll = deferred<readonly [ReturnType<typeof notionTrigger>]>();
    const secondPoll = deferred<readonly [ReturnType<typeof notionTrigger>]>();
    const firstRunner = createPollingRunner(firstStore, () => firstPoll.promise);
    const secondRunner = createPollingRunner(secondStore, () => secondPoll.promise);

    try {
      const firstCompletion = firstRunner.pollNotion();
      const secondCompletion = secondRunner.pollNotion();
      firstPoll.resolve([notionTrigger("first-page")]);
      await firstCompletion;
      secondPoll.resolve([notionTrigger("second-page")]);
      await secondCompletion;

      expect(firstStore.getNotionTriggerEvents()).toMatchObject([
        { pageId: "second-page", outcome: "accepted" },
      ]);
    } finally {
      firstDatabase.$client.close();
      secondDatabase.$client.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("discards a poll completed after stop and starts cleanly again", async () => {
    const directory = mkdtempSync(join(tmpdir(), "product-factory-runner-restart-"));
    const database = openFactoryDatabase(join(directory, "factory.sqlite"));
    const store = new TaskStore(database);

    const polls = [
      deferred<readonly [ReturnType<typeof notionTrigger>]>(),
      deferred<readonly [ReturnType<typeof notionTrigger>]>(),
    ] as const;

    let calls = 0;

    const runner = createPollingRunner(store, () => polls[calls++].promise);

    try {
      store.initializeNotionPolling("2026-05-01T10:00:00.000Z");
      runner.start();
      expect(calls).toBe(1);
      runner.stop();
      runner.wake();
      polls[0].resolve([notionTrigger("stopped-page")]);
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(store.getNotionPollWatermark()).toBe("2026-05-01T10:00:00.000Z");
      expect(store.getNotionTriggerEvents()).toEqual([]);

      runner.start();
      expect(calls).toBe(2);
      polls[1].resolve([notionTrigger("restart-page")]);
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(store.getNotionPollWatermark()).toBeDefined();
      expect(store.getNotionTriggerEvents()).toMatchObject([
        { pageId: "restart-page", outcome: "accepted" },
      ]);
    } finally {
      runner.stop();
      database.$client.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("does not advance the watermark after a failed top-level poll", async () => {
    const directory = mkdtempSync(join(tmpdir(), "product-factory-poll-retry-"));
    const database = openFactoryDatabase(join(directory, "factory.sqlite"));
    const store = new TaskStore(database);
    const errors: Error[] = [];
    let calls = 0;

    const runner = createPollingRunner(
      store,
      async () => {
        calls += 1;

        if (calls === 1) {
          throw new Error("Notion unavailable");
        }

        return [notionTrigger("baseline-page")];
      },
      errors,
    );

    try {
      store.initializeNotionPolling("2026-05-01T10:00:00.000Z");
      await runner.pollNotion();
      expect(store.getNotionPollWatermark()).toBe("2026-05-01T10:00:00.000Z");
      await runner.pollNotion();

      expect(store.getNotionPollWatermark()).not.toBe("2026-05-01T10:00:00.000Z");
      expect(store.getNotionTriggerEvents()).toMatchObject([
        { pageId: "baseline-page", outcome: "accepted" },
      ]);
      expect(errors.map((error) => error.message)).toEqual(["Error: Notion unavailable"]);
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

function createPollingRunner(
  store: TaskStore,
  pollInQa: () => Promise<readonly ReturnType<typeof notionTrigger>[]>,
  errors: Error[] = [],
): CoordinatorRunner {
  return new CoordinatorRunner(
    store,
    new LocalDispatcher(store, new RecordingLauncher(), new RecordingLauncher()),
    undefined,
    (error) => errors.push(error),
    60_000,
    {
      pollTriggers: pollInQa,
      fetchTask: async (pageUrl: string) => {
        const pageId = pageUrl.split("/").at(-1) ?? "page";

        return {
          source: "notion",
          sourceId: pageId,
          title: pageId,
          description: "Snapshot",
          complexity: "S",
          taskTypes: [],
        };
      },
    },
    60_000,
  );
}

function notionTrigger(pageId: string) {
  return {
    pageId,
    status: "In QA" as const,
    editedAt: "2026-05-01T11:00:00.000Z",
    pageUrl: `https://notion.so/${pageId}`,
  };
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;

  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });

  return { promise, resolve } satisfies Deferred<T>;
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
