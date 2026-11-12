import BetterSqlite3 from "better-sqlite3";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { digestAttemptCredential } from "../attempt-credential.ts";
import type { TaskInput } from "../tasks/task-input.ts";
import type { Complexity } from "../task.ts";
import type { QaReport } from "../worker/qa-report.ts";
import { openFactoryDatabase, type FactoryDatabase } from "./database.ts";
import { TaskStore } from "./task-store.ts";

const TASK_ID = "task-1";

const NOW = "2026-04-20T10:00:00.000Z";

const CREDENTIAL = "attempt-token";

const CREDENTIAL_DIGEST = digestAttemptCredential(CREDENTIAL);

describe("TaskStore", () => {
  it("receives a task and durably queues software work", () => {
    withStore(["software-queue-1"], ({ store }) => {
      const stored = store.createTask(TASK_ID, taskInput("M")).task;

      expect(stored).toMatchObject({
        id: TASK_ID,
        complexity: "M",
        state: "software_queued",
        queueEntry: { id: "software-queue-1", workType: "software" },
        activeAttempt: null,
        version: 2,
      });
      expect(store.getQueuedEntries()).toEqual([
        {
          id: "software-queue-1",
          taskId: TASK_ID,
          workType: "software",
          status: "queued",
          claimId: null,
          createdAt: NOW,
          claimedAt: null,
          consumedAt: null,
          notionTriggerStatus: null,
        },
      ]);
      expect(store.getTaskHistory(TASK_ID)).toMatchObject([
        {
          taskVersion: 1,
          eventType: "task.created",
          fromState: null,
          toState: "received",
        },
        {
          taskVersion: 2,
          eventType: "software.queued",
          fromState: "received",
          toState: "software_queued",
          queueEntryId: "software-queue-1",
        },
      ]);
    });
  });

  it("stores a Notion task snapshot and deduplicates its source page", () => {
    withStore(["software-queue-1"], ({ store }) => {
      const input: TaskInput = {
        source: "notion",
        sourceId: "notion-page-1",
        title: "Repair board loading",
        summary: "The board remains blank",
        description: "## Expected\n\nThe board loads its cards.",
        complexity: "S+",
        taskTypes: ["Bug", "Improvement"],
        pullRequests: [
          {
            repository: "client",
            branch: "fix/board-loading",
            url: "https://github.com/example-org/client/pull/42",
          },
        ],
      };

      const created = store.createTask(TASK_ID, input);

      const duplicate = store.createTask("duplicate-task-id", {
        ...input,
        title: "A later duplicate delivery",
      });

      expect(created).toMatchObject({
        created: true,
        task: {
          id: TASK_ID,
          source: "notion",
          sourceId: "notion-page-1",
          title: "Repair board loading",
          summary: "The board remains blank",
          description: "## Expected\n\nThe board loads its cards.",
          taskTypes: ["Bug", "Improvement"],
          pullRequests: [
            {
              repository: "client",
              branch: "fix/board-loading",
              url: "https://github.com/example-org/client/pull/42",
            },
          ],
        },
      });
      expect(duplicate).toEqual({ created: false, task: created.task });
      expect(store.getQueuedEntries()).toHaveLength(1);
      expect(store.getTask("duplicate-task-id")).toBeNull();
    });
  });

  it("persists attempts and Notion-triggered QA and automatic repair queue entries", () => {
    withStore(
      ["software-queue-1", "claim-1", "qa-queue-1", "claim-2", "software-queue-2"],
      ({ store }) => {
        const input = notionTaskInput("M");
        store.createTask(TASK_ID, input);

        const implementing = startNext(store, 2, "software-attempt-1");

        expect(implementing).toMatchObject({
          version: 3,
          state: "implementing",
        });

        const prepped = expectStored(
          store.handleEvent(TASK_ID, 3, {
            type: "software.prepped",
            attemptId: "software-attempt-1",
          }),
        );

        expect(prepped).toMatchObject({ version: 4, state: "prepped", queueEntry: null });
        expect(store.getQueuedEntries()).toEqual([]);
        const qaQueued = store.acceptNotionTrigger(input, "Prepped", NOW);
        expect(qaQueued).toMatchObject({
          outcome: "accepted",
          task: {
            version: 5,
            state: "qa_queued",
            queueEntry: { id: "qa-queue-1", workType: "qa" },
          },
        });

        startNext(store, 5, "qa-attempt-1");

        const repairQueued = expectStored(
          store.finishQaAttempt(TASK_ID, "qa-attempt-1", qaReport("failed")),
        );

        expect(repairQueued).toMatchObject({
          version: 8,
          state: "software_queued",
          queueEntry: { id: "software-queue-2", workType: "software" },
          activeAttempt: null,
        });
        expect(store.getAttempts(TASK_ID)).toEqual([
          {
            id: "qa-attempt-1",
            taskId: TASK_ID,
            queueEntryId: "qa-queue-1",
            workType: "qa",
            status: "failed",
            startedAt: NOW,
            finishedAt: NOW,
          },
          {
            id: "software-attempt-1",
            taskId: TASK_ID,
            queueEntryId: "software-queue-1",
            workType: "software",
            status: "succeeded",
            startedAt: NOW,
            finishedAt: NOW,
          },
        ]);
        expect(store.getTaskQueueEntries(TASK_ID)).toMatchObject([
          { id: "qa-queue-1", status: "consumed" },
          { id: "software-queue-1", status: "consumed" },
          { id: "software-queue-2", status: "queued" },
        ]);
        expect(store.getLatestQaReport(TASK_ID)).toEqual({
          attemptId: "qa-attempt-1",
          taskId: TASK_ID,
          report: qaReport("failed"),
          createdAt: NOW,
        });
        expect(store.getTaskHistory(TASK_ID)).toMatchObject([
          { eventType: "task.created", queueEntryId: null, attemptId: null },
          {
            eventType: "software.queued",
            queueEntryId: "software-queue-1",
            attemptId: null,
          },
          {
            eventType: "software.started",
            queueEntryId: "software-queue-1",
            attemptId: "software-attempt-1",
          },
          {
            eventType: "software.prepped",
            queueEntryId: "software-queue-1",
            attemptId: "software-attempt-1",
          },
          { eventType: "notion.prepped", queueEntryId: "qa-queue-1", attemptId: null },
          {
            eventType: "qa.started",
            queueEntryId: "qa-queue-1",
            attemptId: "qa-attempt-1",
          },
          {
            eventType: "qa.failed",
            queueEntryId: "qa-queue-1",
            attemptId: "qa-attempt-1",
          },
          {
            eventType: "software.queued",
            queueEntryId: "software-queue-2",
            attemptId: null,
          },
        ]);
      },
    );
  });

  it("leaves large failed tasks waiting without creating repair work", () => {
    withStore(["software-queue-1", "claim-1", "qa-queue-1", "claim-2"], ({ store }) => {
      const input = notionTaskInput("L");
      store.createTask(TASK_ID, input);
      startNext(store, 2, "software-attempt-1");
      expectStored(
        store.handleEvent(TASK_ID, 3, {
          type: "software.prepped",
          attemptId: "software-attempt-1",
        }),
      );
      expect(store.acceptNotionTrigger(input, "Prepped", NOW).outcome).toBe("accepted");
      startNext(store, 5, "qa-attempt-1");

      const failed = expectStored(
        store.handleEvent(TASK_ID, 6, {
          type: "qa.failed",
          attemptId: "qa-attempt-1",
        }),
      );

      expect(failed).toMatchObject({
        version: 7,
        state: "qa_failed",
        queueEntry: null,
        activeAttempt: null,
      });
      expect(store.getQueuedEntries()).toEqual([]);
    });
  });

  it("recognizes a software result after the task advances and the database reopens", () => {
    withDatabase(({ database, databasePath }) => {
      const store = new TaskStore(
        database,
        createIdSequence(["software-queue-1", "claim-1", "qa-queue-1", "claim-2"]),
        () => NOW,
      );

      const input = notionTaskInput("S");
      store.createTask(TASK_ID, input);
      startNext(store, 2, "software-attempt-1");

      const result = {
        outcome: "prepped" as const,
        publications: [
          {
            repository: "client" as const,
            branch: "factory/task-1",
            url: "https://github.com/example-org/client/pull/42",
          },
        ],
      };

      expect(store.finishSoftwareAttempt(TASK_ID, "software-attempt-1", result).accepted).toBe(
        true,
      );
      expect(store.acceptNotionTrigger(input, "Prepped", NOW).outcome).toBe("accepted");
      startNext(store, 5, "qa-attempt-1");
      const history = store.getTaskHistory(TASK_ID);
      database.$client.close();

      const reopened = openFactoryDatabase(databasePath);

      try {
        const restored = new TaskStore(reopened);

        const reordered = {
          publications: result.publications.map((publication) => ({
            url: publication.url,
            branch: publication.branch,
            repository: publication.repository,
          })),
          outcome: "prepped" as const,
        };

        expect(
          restored.finishSoftwareAttempt(TASK_ID, "software-attempt-1", reordered),
        ).toMatchObject({
          accepted: true,
          replayed: true,
          task: { state: "in_qa" },
        });
        expect(
          restored.finishSoftwareAttempt(TASK_ID, "software-attempt-1", {
            ...result,
            publications: [
              {
                repository: "client",
                branch: "factory/task-1",
                url: "https://github.com/example-org/client/pull/43",
              },
            ],
          }).accepted,
        ).toBe(false);
        expect(
          restored.finishSoftwareAttempt(TASK_ID, "software-attempt-1", { outcome: "failed" })
            .accepted,
        ).toBe(false);
        expect(restored.getTaskHistory(TASK_ID)).toEqual(history);
        expect(restored.getTaskQueueEntries(TASK_ID)).toHaveLength(2);
      } finally {
        reopened.$client.close();
      }
    });
  });

  it("does not enqueue another repair or replace the report on a repeated QA result", () => {
    withStore(
      ["software-queue-1", "claim-1", "qa-queue-1", "claim-2", "repair-queue-1"],
      ({ store }) => {
        const input = notionTaskInput("S");
        store.createTask(TASK_ID, input);
        startNext(store, 2, "software-attempt-1");
        expectStored(
          store.handleEvent(TASK_ID, 3, {
            type: "software.prepped",
            attemptId: "software-attempt-1",
          }),
        );
        expect(store.acceptNotionTrigger(input, "Prepped", NOW).outcome).toBe("accepted");
        startNext(store, 5, "qa-attempt-1");
        const report = qaReport("failed");

        expect(store.finishQaAttempt(TASK_ID, "qa-attempt-1", report).accepted).toBe(true);
        const history = store.getTaskHistory(TASK_ID);
        const entries = store.getTaskQueueEntries(TASK_ID);
        const { summary, ...reportWithoutSummary } = report;

        expect(
          store.finishQaAttempt(TASK_ID, "qa-attempt-1", {
            summary,
            ...reportWithoutSummary,
          }),
        ).toMatchObject({
          accepted: true,
          replayed: true,
          task: { state: "software_queued" },
        });
        expect(
          store.finishQaAttempt(TASK_ID, "qa-attempt-1", {
            ...report,
            summary: "A different report",
          }).accepted,
        ).toBe(false);
        expect(store.getTaskHistory(TASK_ID)).toEqual(history);
        expect(store.getTaskQueueEntries(TASK_ID)).toEqual(entries);
        expect(store.getLatestQaReport(TASK_ID)?.report).toEqual(report);
      },
    );
  });

  it("does not acknowledge failure callbacks for attempts failed by the coordinator", () => {
    withStore(["software-queue-1", "claim-1"], ({ store }) => {
      store.createTask(TASK_ID, taskInput("S"));
      startNext(store, 2, "software-attempt-1");

      expect(store.failAttempt(TASK_ID, "software-attempt-1", "software").accepted).toBe(true);
      expect(
        store.finishSoftwareAttempt(TASK_ID, "software-attempt-1", { outcome: "failed" }).accepted,
      ).toBe(false);
    });
  });

  it("records software failures as blocked attempts", () => {
    withStore(["software-queue-1", "claim-1"], ({ store }) => {
      store.createTask(TASK_ID, taskInput("S"));
      startNext(store, 2, "software-attempt-1");

      const blocked = expectStored(
        store.handleEvent(TASK_ID, 3, {
          type: "software.failed",
          attemptId: "software-attempt-1",
        }),
      );

      expect(blocked).toMatchObject({
        version: 4,
        state: "blocked",
        activeAttempt: null,
      });
      expect(store.getAttempts(TASK_ID)).toMatchObject([
        { id: "software-attempt-1", status: "failed", finishedAt: NOW },
      ]);
    });
  });

  it("queues a new software attempt when a blocked task is retried", () => {
    withStore(["software-queue-1", "claim-1", "software-retry-queue"], ({ store }) => {
      store.createTask(TASK_ID, taskInput("S"));
      startNext(store, 2, "software-attempt-1");
      expectStored(
        store.handleEvent(TASK_ID, 3, {
          type: "software.failed",
          attemptId: "software-attempt-1",
        }),
      );

      expect(store.retrySoftware(TASK_ID)).toMatchObject({
        accepted: true,
        task: {
          state: "software_queued",
          version: 5,
          queueEntry: { id: "software-retry-queue", workType: "software" },
        },
      });
      expect(store.getQueuedEntries()).toMatchObject([
        {
          id: "software-retry-queue",
          taskId: TASK_ID,
          workType: "software",
          status: "queued",
        },
      ]);
    });
  });

  it.each([
    { eventType: "qa.passed", expectedState: "qa_passed", attemptStatus: "succeeded" },
    { eventType: "qa.blocked", expectedState: "blocked", attemptStatus: "blocked" },
  ] as const)(
    "records $eventType as a finished QA attempt",
    ({ eventType, expectedState, attemptStatus }) => {
      withStore(["software-queue-1", "claim-1", "qa-queue-1", "claim-2"], ({ store }) => {
        const input = notionTaskInput("M");
        store.createTask(TASK_ID, input);
        startNext(store, 2, "software-attempt-1");
        expectStored(
          store.handleEvent(TASK_ID, 3, {
            type: "software.prepped",
            attemptId: "software-attempt-1",
          }),
        );
        expect(store.acceptNotionTrigger(input, "Prepped", NOW).outcome).toBe("accepted");
        startNext(store, 5, "qa-attempt-1");

        const outcome = eventType === "qa.passed" ? "passed" : "blocked";

        const finished = expectStored(
          store.finishQaAttempt(TASK_ID, "qa-attempt-1", qaReport(outcome)),
        );

        expect(finished).toMatchObject({
          version: 7,
          state: expectedState,
          activeAttempt: null,
        });
        expect(store.getAttempts(TASK_ID)).toContainEqual(
          expect.objectContaining({
            id: "qa-attempt-1",
            status: attemptStatus,
            finishedAt: NOW,
          }),
        );
      });
    },
  );

  it("rejects missing, stale, and invalid events without writing history", () => {
    withStore(["software-queue-1"], ({ store }) => {
      expect(
        store.handleEvent("missing-task", 1, {
          type: "software.prepped",
          attemptId: "attempt-1",
        }),
      ).toEqual({ accepted: false, reason: "task_not_found" });

      store.createTask(TASK_ID, taskInput("S"));
      const historyLength = store.getTaskHistory(TASK_ID).length;

      expect(
        store.handleEvent(TASK_ID, 1, {
          type: "software.prepped",
          attemptId: "software-attempt-1",
        }),
      ).toEqual({ accepted: false, reason: "version_mismatch" });
      expect(
        store.handleEvent(TASK_ID, 2, {
          type: "qa.passed",
          attemptId: "qa-attempt-1",
        }),
      ).toEqual({ accepted: false, reason: "invalid_transition" });
      expect(store.getTaskHistory(TASK_ID)).toHaveLength(historyLength);
    });
  });

  it("claims, releases, reclaims, and starts queued work", () => {
    withStore(["software-queue-1", "claim-1", "claim-2"], ({ store }) => {
      store.createTask(TASK_ID, taskInput("M"));

      const firstClaim = expectClaim(store.claimNext());

      expect(firstClaim).toEqual({
        id: "software-queue-1",
        taskId: TASK_ID,
        workType: "software",
        status: "claimed",
        claimId: "claim-1",
        createdAt: NOW,
        claimedAt: NOW,
        consumedAt: null,
        notionTriggerStatus: null,
        taskVersion: 2,
      });
      expect(store.claimNext()).toBeNull();
      expect(store.releaseClaim("software-queue-1", "wrong-claim")).toBe(false);
      expect(store.releaseClaim("software-queue-1", "claim-1")).toBe(true);

      const secondClaim = expectClaim(store.claimNext());
      expect(secondClaim).toMatchObject({
        id: "software-queue-1",
        claimId: "claim-2",
        status: "claimed",
      });
      expect(
        store.startClaim(
          "software-queue-1",
          "wrong-claim",
          "software-attempt-1",
          2,
          CREDENTIAL_DIGEST,
        ),
      ).toEqual({
        accepted: false,
        reason: "queue_claim_mismatch",
      });
      expect(
        store.startClaim("software-queue-1", "claim-2", "software-attempt-1", 1, CREDENTIAL_DIGEST),
      ).toEqual({
        accepted: false,
        reason: "version_mismatch",
      });

      const implementing = expectStored(
        store.startClaim("software-queue-1", "claim-2", "software-attempt-1", 2, CREDENTIAL_DIGEST),
      );

      expect(implementing).toMatchObject({
        version: 3,
        state: "implementing",
        queueEntry: null,
        activeAttempt: {
          id: "software-attempt-1",
          queueEntryId: "software-queue-1",
          workType: "software",
        },
      });
      expect(store.getTaskQueueEntries(TASK_ID)).toMatchObject([
        {
          id: "software-queue-1",
          status: "consumed",
          claimId: "claim-2",
          claimedAt: NOW,
          consumedAt: NOW,
        },
      ]);
    });
  });

  it("authenticates a credential only for its own task, attempt, and work type", () => {
    withStore(["software-queue-1", "software-queue-2", "claim-1", "claim-2"], ({ store }) => {
      store.createTask("task-1", taskInput("S"));
      store.createTask("task-2", taskInput("S"));

      const firstClaim = expectClaim(store.claimNext());
      expectStored(
        store.startClaim(
          firstClaim.id,
          firstClaim.claimId,
          "attempt-1",
          firstClaim.taskVersion,
          digestAttemptCredential("token-1"),
        ),
      );

      const secondClaim = expectClaim(store.claimNext());
      expectStored(
        store.startClaim(
          secondClaim.id,
          secondClaim.claimId,
          "attempt-2",
          secondClaim.taskVersion,
          digestAttemptCredential("token-2"),
        ),
      );

      expect(store.authenticateAttempt("task-1", "attempt-1", "software", "token-1")).toBe(true);
      expect(store.authenticateAttempt("task-2", "attempt-2", "software", "token-1")).toBe(false);
      expect(store.authenticateAttempt("task-1", "attempt-1", "qa", "token-1")).toBe(false);
      expect(store.authenticateAttempt("task-1", "attempt-1", "software", "wrong-token")).toBe(
        false,
      );
    });
  });

  it("claims queued entries in stable FIFO order", () => {
    withStore(["queue-b", "queue-a", "claim-1"], ({ store }) => {
      store.createTask("task-b", taskInput("S"));
      store.createTask("task-a", taskInput("S"));

      expect(store.claimNext()).toMatchObject({
        id: "queue-a",
        taskId: "task-a",
        claimId: "claim-1",
      });
    });
  });

  it("rolls back a transition when its automatic queue insert fails", () => {
    withStore(
      ["duplicate-queue", "claim-1", "qa-queue", "qa-claim", "duplicate-queue"],
      ({ store }) => {
        const input = notionTaskInput("S");
        store.createTask(TASK_ID, input);
        startNext(store, 2, "software-attempt-1");
        expectStored(
          store.handleEvent(TASK_ID, 3, {
            type: "software.prepped",
            attemptId: "software-attempt-1",
          }),
        );
        expect(store.acceptNotionTrigger(input, "Prepped", NOW).outcome).toBe("accepted");
        startNext(store, 5, "qa-attempt-1");

        expect(() =>
          store.handleEvent(TASK_ID, 6, {
            type: "qa.failed",
            attemptId: "qa-attempt-1",
          }),
        ).toThrow(/UNIQUE constraint failed/u);
        expect(store.getTask(TASK_ID)).toMatchObject({
          version: 6,
          state: "in_qa",
          activeAttempt: { id: "qa-attempt-1" },
        });
        expect(store.getAttempts(TASK_ID)).toContainEqual(
          expect.objectContaining({ id: "qa-attempt-1", status: "running", finishedAt: null }),
        );
        expect(store.getTaskHistory(TASK_ID)).toHaveLength(6);
      },
    );
  });

  it("reopens a database without reapplying migrations", () => {
    withDatabase(({ database, databasePath }) => {
      const store = new TaskStore(database, createIdSequence(["software-queue-1"]), () => NOW);
      store.createTask(TASK_ID, taskInput("XS"));
      expect(journalMode(database)).toBe("wal");

      const applied = database.$client
        .prepare<[], { version: number; filename: string; applied_at: string }>(
          "SELECT version, filename, applied_at FROM schema_migrations ORDER BY version",
        )
        .all();

      database.$client.close();

      const reopened = openFactoryDatabase(databasePath);

      try {
        expect(new TaskStore(reopened).getTask(TASK_ID)).toMatchObject({
          version: 2,
          state: "software_queued",
        });
        expect(
          reopened.$client
            .prepare<[], { version: number; filename: string; applied_at: string }>(
              "SELECT version, filename, applied_at FROM schema_migrations ORDER BY version",
            )
            .all(),
        ).toEqual(applied);
      } finally {
        reopened.$client.close();
      }
    });
  });

  it("migrates a supported legacy pull request and removes legacy task columns", () => {
    const directory = mkdtempSync(join(tmpdir(), "product-factory-pr-migration-test-"));
    const databasePath = join(directory, "factory.sqlite");

    createVersionSevenDatabase(
      databasePath,
      "factory/task-1",
      "https://github.com/example-org/client/pull/42",
    );

    const migrated = openFactoryDatabase(databasePath);

    try {
      expect(new TaskStore(migrated).getTask(TASK_ID)?.pullRequests).toEqual([
        {
          repository: "client",
          branch: "factory/task-1",
          url: "https://github.com/example-org/client/pull/42",
          published: false,
        },
      ]);
      expect(
        migrated.$client
          .prepare<[], { name: string }>("PRAGMA table_info(tasks)")
          .all()
          .map((column) => column.name),
      ).not.toEqual(expect.arrayContaining(["side", "pull_request_branch", "pull_request_url"]));
    } finally {
      migrated.$client.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("migrates a populated version 8 database and starts Notion polling uninitialized", () => {
    const directory = mkdtempSync(join(tmpdir(), "product-factory-v8-migration-test-"));
    const databasePath = join(directory, "factory.sqlite");
    createVersionEightDatabase(databasePath);
    const migrated = openFactoryDatabase(databasePath);

    try {
      const store = new TaskStore(migrated);

      expect(store.getTask(TASK_ID)).toMatchObject({
        id: TASK_ID,
        title: "Task",
        state: "received",
        pullRequests: [
          {
            repository: "client",
            branch: "factory/task-1",
            url: "https://github.com/example-org/client/pull/42",
          },
        ],
      });
      expect(store.getNotionPollWatermark()).toBeUndefined();
      expect(store.getNotionTriggerEvents()).toEqual([]);
    } finally {
      migrated.$client.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each([
    ["factory/task-1", "https://github.com/another-org/client/pull/42"],
    ["factory/task-1", "https://example.com/not-a-pull-request"],
    ["factory/task-1", null],
    [null, "https://github.com/example-org/client/pull/42"],
  ])("rejects unsupported or incomplete legacy pull request data", (branch, url) => {
    const directory = mkdtempSync(join(tmpdir(), "product-factory-pr-migration-test-"));
    const databasePath = join(directory, "factory.sqlite");

    createVersionSevenDatabase(databasePath, branch, url);

    try {
      expect(() => openFactoryDatabase(databasePath)).toThrow(/constraint failed/u);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("retires a pre-auth running attempt without breaking its queue reference", () => {
    const directory = mkdtempSync(join(tmpdir(), "product-factory-migration-test-"));
    const databasePath = join(directory, "factory.sqlite");
    const legacy = new BetterSqlite3(databasePath);

    try {
      legacy.exec(readFileSync(new URL("./migrations/001_initial.sql", import.meta.url), "utf8"));
      legacy.exec(`
        CREATE TABLE schema_migrations (
          version INTEGER PRIMARY KEY,
          filename TEXT NOT NULL UNIQUE,
          applied_at TEXT NOT NULL
        ) STRICT;
        INSERT INTO schema_migrations VALUES (1, '001_initial.sql', '${NOW}');
        INSERT INTO tasks VALUES ('${TASK_ID}', 'M', 'implementing', 3, '${NOW}', '${NOW}');
        INSERT INTO queue_entries
          VALUES ('software-queue-1', '${TASK_ID}', 'software', 'consumed', '${NOW}', '${NOW}');
        INSERT INTO attempts
          VALUES (
            'software-attempt-1',
            '${TASK_ID}',
            'software-queue-1',
            'software',
            'running',
            '${NOW}',
            NULL
          );
      `);
    } finally {
      legacy.close();
    }

    const migrated = openFactoryDatabase(databasePath);

    try {
      const store = new TaskStore(migrated);

      expect(store.getTaskQueueEntries(TASK_ID)).toMatchObject([
        {
          id: "software-queue-1",
          status: "consumed",
          claimId: "migrated:software-queue-1",
          claimedAt: NOW,
          consumedAt: NOW,
        },
      ]);
      expect(store.getAttempts(TASK_ID)).toMatchObject([
        {
          id: "software-attempt-1",
          queueEntryId: "software-queue-1",
          status: "failed",
        },
      ]);
      expect(store.getTask(TASK_ID)).toMatchObject({
        version: 4,
        state: "blocked",
        activeAttempt: null,
      });
      expect(store.getTaskHistory(TASK_ID).at(-1)).toMatchObject({
        eventType: "software.failed",
        attemptId: "software-attempt-1",
      });
      expect(store.authenticateAttempt(TASK_ID, "software-attempt-1", "software", CREDENTIAL)).toBe(
        false,
      );
      expect(
        migrated.$client.prepare<[], { table: string }>("PRAGMA foreign_key_check").all(),
      ).toEqual([]);
      expect(foreignKeysEnabled(migrated)).toBe(1);
    } finally {
      migrated.$client.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("retires version-13 software and QA attempts while preserving linked records", () => {
    const directory = mkdtempSync(join(tmpdir(), "product-factory-migration-test-"));
    const databasePath = join(directory, "factory.sqlite");
    createVersionThirteenDatabaseWithActiveAttempts(databasePath);

    try {
      const migrated = openFactoryDatabase(databasePath);

      try {
        const store = new TaskStore(migrated);

        expect(store.getTask(TASK_ID)).toMatchObject({
          state: "blocked",
          version: 4,
          activeAttempt: null,
        });
        expect(store.getAttempts(TASK_ID)).toMatchObject([
          { id: "software-attempt-1", status: "failed" },
        ]);
        expect(store.getTaskHistory(TASK_ID).at(-1)).toMatchObject({
          eventType: "software.failed",
          attemptId: "software-attempt-1",
        });
        expect(store.getTask("qa-task")).toMatchObject({
          state: "blocked",
          version: 7,
          activeAttempt: null,
        });
        expect(store.getAttempts("qa-task")).toMatchObject([
          { id: "previous-qa-attempt", status: "succeeded" },
          { id: "qa-attempt-1", status: "blocked" },
        ]);
        expect(store.getTaskHistory("qa-task").at(-1)).toMatchObject({
          eventType: "qa.blocked",
          attemptId: "qa-attempt-1",
        });
        expect(migrated.$client.prepare("SELECT attempt_id FROM qa_reports").all()).toEqual([
          { attempt_id: "previous-qa-attempt" },
        ]);
        expect(
          migrated.$client
            .prepare("SELECT attempt_id FROM pull_requests WHERE attempt_id IS NOT NULL")
            .all(),
        ).toEqual([{ attempt_id: "software-attempt-1" }]);
        expect(migrated.$client.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      } finally {
        migrated.$client.close();
      }

      const reopened = openFactoryDatabase(databasePath);

      try {
        const store = new TaskStore(reopened);

        expect(
          store.getTaskHistory(TASK_ID).filter((entry) => entry.eventType === "software.failed"),
        ).toHaveLength(1);
        expect(
          store.getTaskHistory("qa-task").filter((entry) => entry.eventType === "qa.blocked"),
        ).toHaveLength(1);
        expect(store.retrySoftware(TASK_ID).accepted).toBe(true);
      } finally {
        reopened.$client.close();
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("refuses to silently leave an inconsistent pre-auth attempt running", () => {
    const directory = mkdtempSync(join(tmpdir(), "product-factory-migration-test-"));
    const databasePath = join(directory, "factory.sqlite");
    createVersionThirteenDatabaseWithActiveAttempts(databasePath);
    const legacy = new BetterSqlite3(databasePath);

    try {
      legacy.exec(`UPDATE tasks SET state = 'received' WHERE id = '${TASK_ID}'`);
    } finally {
      legacy.close();
    }

    try {
      expect(() => openFactoryDatabase(databasePath)).toThrow(
        "Could not retire pre-auth attempt software-attempt-1: invalid_transition",
      );

      const inspected = new BetterSqlite3(databasePath);

      try {
        expect(inspected.prepare("SELECT state FROM tasks WHERE id = 'qa-task'").get()).toEqual({
          state: "in_qa",
        });
        expect(
          inspected.prepare("SELECT status FROM attempts WHERE id = 'qa-attempt-1'").get(),
        ).toEqual({ status: "running" });
        expect(
          inspected
            .prepare("SELECT event_type FROM transitions WHERE attempt_id = 'qa-attempt-1'")
            .all(),
        ).toEqual([]);
      } finally {
        inspected.close();
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("keeps authenticated running attempts active across database opens", () => {
    const directory = mkdtempSync(join(tmpdir(), "product-factory-reopen-test-"));
    const databasePath = join(directory, "factory.sqlite");
    const first = openFactoryDatabase(databasePath);

    try {
      const store = new TaskStore(
        first,
        createIdSequence(["software-queue-1", "claim-1"]),
        () => NOW,
      );

      store.createTask(TASK_ID, taskInput("M"));
      const claim = expectClaim(store.claimNext());

      expectStored(
        store.startClaim(claim.id, claim.claimId, "software-attempt-1", 2, CREDENTIAL_DIGEST),
      );
    } finally {
      first.$client.close();
    }

    try {
      const reopened = openFactoryDatabase(databasePath);

      try {
        const store = new TaskStore(reopened);

        expect(store.getTask(TASK_ID)).toMatchObject({
          state: "implementing",
          activeAttempt: { id: "software-attempt-1" },
        });
        expect(
          store.authenticateAttempt(TASK_ID, "software-attempt-1", "software", CREDENTIAL),
        ).toBe(true);
        expect(store.getTaskHistory(TASK_ID)).toHaveLength(3);
      } finally {
        reopened.$client.close();
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("supports an in-memory database and default IDs and timestamps", () => {
    const database = openFactoryDatabase(":memory:");

    try {
      const stored = new TaskStore(database).createTask(TASK_ID, taskInput("XS")).task;

      expect(stored).toMatchObject({
        version: 2,
        state: "software_queued",
        queueEntry: { workType: "software" },
      });
      expect(stored.queueEntry?.id).toMatch(
        /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[\dA-Fa-f]{4}-[\da-f]{12}$/u,
      );
      expect(storeTimestamp(database)).toMatch(/^\d{4}-\d{2}-\d{2}T/u);
      expect(journalMode(database)).toBe("memory");
    } finally {
      database.$client.close();
    }
  });

  it("stores product-landing pull requests like any other software repository", () => {
    withStore(["software-queue-1"], ({ store }) => {
      const pullRequest = {
        repository: "product-landing",
        branch: "fix/round-pricing",
        url: "https://github.com/example-org/product-landing/pull/19",
      } as const;

      store.createTask(TASK_ID, { ...taskInput("M"), pullRequests: [pullRequest] });

      expect(store.getTask(TASK_ID)?.pullRequests).toEqual([{ ...pullRequest, published: false }]);
    });
  });

  it("enforces enum and single-active-work constraints in SQLite", () => {
    withStore(["software-queue-1"], ({ database, store }) => {
      store.createTask(TASK_ID, taskInput("M"));

      expect(() =>
        database.$client
          .prepare(
            `INSERT INTO queue_entries
               (id, task_id, work_type, status, created_at)
             VALUES ('invalid-status', ?, 'software', 'waiting', ?)`,
          )
          .run(TASK_ID, NOW),
      ).toThrow(/CHECK constraint failed/u);
      expect(() =>
        database.$client
          .prepare(
            `INSERT INTO queue_entries
               (id, task_id, work_type, status, created_at)
             VALUES ('second-active', ?, 'qa', 'queued', ?)`,
          )
          .run(TASK_ID, NOW),
      ).toThrow(/UNIQUE constraint failed/u);
    });
  });
});

interface StoreFixture {
  readonly database: FactoryDatabase;
  readonly store: TaskStore;
}

interface DatabaseFixture {
  readonly database: FactoryDatabase;
  readonly databasePath: string;
}

function withStore(ids: readonly string[], run: (fixture: StoreFixture) => void): void {
  withDatabase(({ database }) => {
    const store = new TaskStore(database, createIdSequence(ids), () => NOW);
    run({ database, store });
  });
}

function withDatabase(run: (fixture: DatabaseFixture) => void): void {
  const directory = mkdtempSync(join(tmpdir(), "product-factory-test-"));
  const databasePath = join(directory, "factory.sqlite");
  const database = openFactoryDatabase(databasePath);

  try {
    run({ database, databasePath });
  } finally {
    if (database.$client.open) {
      database.$client.close();
    }

    rmSync(directory, { recursive: true, force: true });
  }
}

function createVersionSevenDatabase(
  databasePath: string,
  branch: string | null,
  url: string | null,
): void {
  const database = new BetterSqlite3(databasePath);

  const migrations = [
    "001_initial.sql",
    "002_queue_claims.sql",
    "003_task_snapshots.sql",
    "004_pull_request_branch.sql",
    "005_pull_request_url.sql",
    "006_notion_status_outbox.sql",
    "007_qa_reports.sql",
  ];

  try {
    database.pragma("foreign_keys = OFF");
    database.exec(`
      CREATE TABLE schema_migrations (
        version INTEGER PRIMARY KEY,
        filename TEXT NOT NULL UNIQUE,
        applied_at TEXT NOT NULL
      ) STRICT;
    `);

    for (const [index, filename] of migrations.entries()) {
      database.exec(readFileSync(new URL(`./migrations/${filename}`, import.meta.url), "utf8"));
      database
        .prepare("INSERT INTO schema_migrations (version, filename, applied_at) VALUES (?, ?, ?)")
        .run(index + 1, filename, NOW);
    }

    database
      .prepare(
        `INSERT INTO tasks (
           id,
           complexity,
           state,
           version,
           created_at,
           updated_at,
           source,
           title,
           description,
           task_types,
           side,
           pull_request_branch,
           pull_request_url
         ) VALUES (?, 'M', 'received', 1, ?, ?, 'cli', 'Task', 'Description', '[]', 'Front', ?, ?)`,
      )
      .run(TASK_ID, NOW, NOW, branch, url);
  } finally {
    database.close();
  }
}

function createVersionEightDatabase(databasePath: string): void {
  createVersionSevenDatabase(
    databasePath,
    "factory/task-1",
    "https://github.com/example-org/client/pull/42",
  );
  const database = new BetterSqlite3(databasePath);

  try {
    database.pragma("foreign_keys = OFF");
    database.exec(
      readFileSync(
        new URL("./migrations/008_multi_repository_publications.sql", import.meta.url),
        "utf8",
      ),
    );
    database
      .prepare("INSERT INTO schema_migrations (version, filename, applied_at) VALUES (8, ?, ?)")
      .run("008_multi_repository_publications.sql", NOW);
  } finally {
    database.close();
  }
}

function createVersionThirteenDatabaseWithActiveAttempts(databasePath: string): void {
  createVersionEightDatabase(databasePath);
  const database = new BetterSqlite3(databasePath);

  const migrations = [
    "009_notion_trigger_events.sql",
    "010_notion_poll_watermark.sql",
    "011_notion_qa_status_semantics.sql",
    "012_notion_qa_failed_trigger.sql",
    "013_task_external_id.sql",
  ];

  try {
    database.pragma("foreign_keys = OFF");

    for (const [index, filename] of migrations.entries()) {
      database.exec(readFileSync(new URL(`./migrations/${filename}`, import.meta.url), "utf8"));
      database
        .prepare("INSERT INTO schema_migrations (version, filename, applied_at) VALUES (?, ?, ?)")
        .run(index + 9, filename, NOW);
    }

    database.pragma("foreign_keys = ON");
    database.exec(`
      UPDATE tasks SET state = 'implementing', version = 3 WHERE id = '${TASK_ID}';
      INSERT INTO tasks (
        id, complexity, state, version, created_at, updated_at,
        source, title, description, task_types
      ) VALUES ('qa-task', 'M', 'in_qa', 6, '${NOW}', '${NOW}', 'cli', 'QA task', 'Test', '[]');
      INSERT INTO queue_entries (
        id, task_id, work_type, status, claim_id, created_at, claimed_at, consumed_at
      ) VALUES
        ('software-queue-1', '${TASK_ID}', 'software', 'consumed', 'claim-1', '${NOW}', '${NOW}', '${NOW}'),
        ('qa-queue-1', 'qa-task', 'qa', 'consumed', 'claim-2', '${NOW}', '${NOW}', '${NOW}'),
        ('prior-queue', 'qa-task', 'qa', 'consumed', 'claim-3', '${NOW}', '${NOW}', '${NOW}');
      INSERT INTO attempts (
        id, task_id, queue_entry_id, work_type, status, started_at, finished_at
      ) VALUES
        ('software-attempt-1', '${TASK_ID}', 'software-queue-1', 'software', 'running', '${NOW}', NULL),
        ('qa-attempt-1', 'qa-task', 'qa-queue-1', 'qa', 'running', '${NOW}', NULL),
        ('previous-qa-attempt', 'qa-task', 'prior-queue', 'qa', 'succeeded', '${NOW}', '${NOW}');
      INSERT INTO qa_reports (attempt_id, task_id, report_json, created_at)
        VALUES ('previous-qa-attempt', 'qa-task', '{}', '${NOW}');
      INSERT INTO pull_requests (task_id, attempt_id, kind, repository, branch, url, created_at)
        VALUES ('${TASK_ID}', 'software-attempt-1', 'publication', 'client',
          'factory/task-1', 'https://github.com/example-org/client/pull/43', '${NOW}');
    `);
  } finally {
    database.close();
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

function taskInput(complexity: Complexity): TaskInput {
  return {
    source: "cli",
    title: "Test task",
    description: "Test task description",
    complexity,
    taskTypes: [],
  };
}

function notionTaskInput(complexity: Complexity): TaskInput {
  return { ...taskInput(complexity), source: "notion", sourceId: "notion-page-1" };
}

function qaReport(outcome: "passed" | "failed" | "blocked"): QaReport {
  return {
    outcome,
    summary: `QA ${outcome}.`,
    blockingReason: outcome === "blocked" ? "QA was blocked." : null,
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
        startedAt: NOW,
        completedAt: NOW,
      },
    ],
  };
}

function startNext(store: TaskStore, version: number, attemptId: string) {
  const claim = expectClaim(store.claimNext());

  return expectStored(
    store.startClaim(claim.id, claim.claimId, attemptId, version, CREDENTIAL_DIGEST),
  );
}

function expectClaim(claim: ReturnType<TaskStore["claimNext"]>) {
  expect(claim).not.toBeNull();

  if (!claim) {
    throw new Error("Expected queued work to be claimed");
  }

  return claim;
}

function expectStored(
  result: ReturnType<TaskStore["handleEvent"]>,
): Extract<ReturnType<TaskStore["handleEvent"]>, { accepted: true }>["task"] {
  expect(result.accepted).toBe(true);

  if (!result.accepted) {
    throw new Error(`Expected accepted transition, received ${result.reason}`);
  }

  return result.task;
}

function storeTimestamp(database: FactoryDatabase): string {
  const row = database.$client
    .prepare<[], { created_at: string }>("SELECT created_at FROM tasks WHERE id = 'task-1'")
    .get();

  if (!row) {
    throw new Error("Expected persisted task timestamp");
  }

  return row.created_at;
}

function journalMode(database: FactoryDatabase): string {
  const row = database.$client.prepare<[], { journal_mode: string }>("PRAGMA journal_mode").get();

  if (!row) {
    throw new Error("Expected SQLite journal mode");
  }

  return row.journal_mode;
}

function foreignKeysEnabled(database: FactoryDatabase): number {
  const row = database.$client.prepare<[], { foreign_keys: number }>("PRAGMA foreign_keys").get();

  if (!row) {
    throw new Error("Expected SQLite foreign-key setting");
  }

  return row.foreign_keys;
}
