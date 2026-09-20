import BetterSqlite3 from "better-sqlite3";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openWorkflowDatabase, type WorkflowDatabase } from "./database.ts";
import { WorkflowStore } from "./workflow-store.ts";

const TASK_ID = "task-1";

const NOW = "2026-04-20T10:00:00.000Z";

describe("WorkflowStore", () => {
  it("receives a task and durably queues software work", () => {
    withStore(["software-queue-1"], ({ store }) => {
      const stored = store.receiveTask(TASK_ID, "M");

      expect(stored).toEqual({
        workflow: {
          taskId: TASK_ID,
          complexity: "M",
          state: "software_queued",
          queueEntry: { id: "software-queue-1", workType: "software" },
          activeAttempt: null,
        },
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

  it("persists attempts and automatic QA and repair queue entries", () => {
    withStore(
      ["software-queue-1", "claim-1", "qa-queue-1", "claim-2", "software-queue-2"],
      ({ store }) => {
        store.receiveTask(TASK_ID, "M");

        const implementing = startNext(store, 2, "software-attempt-1");

        expect(implementing).toMatchObject({
          version: 3,
          workflow: { state: "implementing" },
        });

        const qaQueued = expectStored(
          store.handleEvent(TASK_ID, 3, {
            type: "software.prepped",
            attemptId: "software-attempt-1",
          }),
        );

        expect(qaQueued).toMatchObject({
          version: 5,
          workflow: {
            state: "qa_queued",
            queueEntry: { id: "qa-queue-1", workType: "qa" },
          },
        });

        startNext(store, 5, "qa-attempt-1");

        const repairQueued = expectStored(
          store.handleEvent(TASK_ID, 6, {
            type: "qa.failed",
            attemptId: "qa-attempt-1",
          }),
        );

        expect(repairQueued).toMatchObject({
          version: 8,
          workflow: {
            state: "software_queued",
            queueEntry: { id: "software-queue-2", workType: "software" },
            activeAttempt: null,
          },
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
          { eventType: "qa.queued", queueEntryId: "qa-queue-1", attemptId: null },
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
      store.receiveTask(TASK_ID, "L");
      startNext(store, 2, "software-attempt-1");
      expectStored(
        store.handleEvent(TASK_ID, 3, {
          type: "software.prepped",
          attemptId: "software-attempt-1",
        }),
      );
      startNext(store, 5, "qa-attempt-1");

      const failed = expectStored(
        store.handleEvent(TASK_ID, 6, {
          type: "qa.failed",
          attemptId: "qa-attempt-1",
        }),
      );

      expect(failed).toMatchObject({
        version: 7,
        workflow: { state: "qa_failed", queueEntry: null, activeAttempt: null },
      });
      expect(store.getQueuedEntries()).toEqual([]);
    });
  });

  it("records software failures as blocked attempts", () => {
    withStore(["software-queue-1", "claim-1"], ({ store }) => {
      store.receiveTask(TASK_ID, "S");
      startNext(store, 2, "software-attempt-1");

      const blocked = expectStored(
        store.handleEvent(TASK_ID, 3, {
          type: "software.failed",
          attemptId: "software-attempt-1",
        }),
      );

      expect(blocked).toMatchObject({
        version: 4,
        workflow: { state: "blocked", activeAttempt: null },
      });
      expect(store.getAttempts(TASK_ID)).toMatchObject([
        { id: "software-attempt-1", status: "failed", finishedAt: NOW },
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
        store.receiveTask(TASK_ID, "M");
        startNext(store, 2, "software-attempt-1");
        expectStored(
          store.handleEvent(TASK_ID, 3, {
            type: "software.prepped",
            attemptId: "software-attempt-1",
          }),
        );
        startNext(store, 5, "qa-attempt-1");

        const finished = expectStored(
          store.handleEvent(TASK_ID, 6, {
            type: eventType,
            attemptId: "qa-attempt-1",
          }),
        );

        expect(finished).toMatchObject({
          version: 7,
          workflow: { state: expectedState, activeAttempt: null },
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

      store.receiveTask(TASK_ID, "S");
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
      store.receiveTask(TASK_ID, "M");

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
      expect(store.startClaim("software-queue-1", "wrong-claim", "software-attempt-1", 2)).toEqual({
        accepted: false,
        reason: "queue_claim_mismatch",
      });
      expect(store.startClaim("software-queue-1", "claim-2", "software-attempt-1", 1)).toEqual({
        accepted: false,
        reason: "version_mismatch",
      });

      const implementing = expectStored(
        store.startClaim("software-queue-1", "claim-2", "software-attempt-1", 2),
      );

      expect(implementing).toMatchObject({
        version: 3,
        workflow: {
          state: "implementing",
          queueEntry: null,
          activeAttempt: {
            id: "software-attempt-1",
            queueEntryId: "software-queue-1",
            workType: "software",
          },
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

  it("claims queued entries in stable FIFO order", () => {
    withStore(["queue-b", "queue-a", "claim-1"], ({ store }) => {
      store.receiveTask("task-b", "S");
      store.receiveTask("task-a", "S");

      expect(store.claimNext()).toMatchObject({
        id: "queue-a",
        taskId: "task-a",
        claimId: "claim-1",
      });
    });
  });

  it("rolls back a transition when its automatic queue insert fails", () => {
    withStore(["duplicate-queue", "claim-1", "duplicate-queue"], ({ store }) => {
      store.receiveTask(TASK_ID, "S");
      startNext(store, 2, "software-attempt-1");

      expect(() =>
        store.handleEvent(TASK_ID, 3, {
          type: "software.prepped",
          attemptId: "software-attempt-1",
        }),
      ).toThrow(/UNIQUE constraint failed/u);
      expect(store.getWorkflow(TASK_ID)).toMatchObject({
        version: 3,
        workflow: {
          state: "implementing",
          activeAttempt: { id: "software-attempt-1" },
        },
      });
      expect(store.getAttempts(TASK_ID)).toMatchObject([
        { id: "software-attempt-1", status: "running", finishedAt: null },
      ]);
      expect(store.getTaskHistory(TASK_ID)).toHaveLength(3);
    });
  });

  it("reopens a database without reapplying migrations", () => {
    withDatabase(({ database, databasePath }) => {
      const store = new WorkflowStore(database, createIdSequence(["software-queue-1"]), () => NOW);
      store.receiveTask(TASK_ID, "XS");
      expect(journalMode(database)).toBe("wal");
      database.$client.close();

      const reopened = openWorkflowDatabase(databasePath);

      try {
        expect(new WorkflowStore(reopened).getWorkflow(TASK_ID)).toMatchObject({
          version: 2,
          workflow: { state: "software_queued" },
        });
        expect(
          reopened.$client
            .prepare<[], { version: number; filename: string }>(
              "SELECT version, filename FROM schema_migrations",
            )
            .all(),
        ).toEqual([
          { version: 1, filename: "001_initial.sql" },
          { version: 2, filename: "002_queue_claims.sql" },
        ]);
      } finally {
        reopened.$client.close();
      }
    });
  });

  it("migrates existing consumed queue entries without breaking their references", () => {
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

    const migrated = openWorkflowDatabase(databasePath);

    try {
      const store = new WorkflowStore(migrated);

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
          status: "running",
        },
      ]);
      expect(
        migrated.$client.prepare<[], { table: string }>("PRAGMA foreign_key_check").all(),
      ).toEqual([]);
      expect(foreignKeysEnabled(migrated)).toBe(1);
    } finally {
      migrated.$client.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("supports an in-memory database and default IDs and timestamps", () => {
    const database = openWorkflowDatabase(":memory:");

    try {
      const stored = new WorkflowStore(database).receiveTask(TASK_ID, "XS");

      expect(stored).toMatchObject({
        version: 2,
        workflow: {
          state: "software_queued",
          queueEntry: { workType: "software" },
        },
      });
      expect(stored.workflow.queueEntry?.id).toMatch(
        /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[\dA-Fa-f]{4}-[\da-f]{12}$/u,
      );
      expect(storeTimestamp(database)).toMatch(/^\d{4}-\d{2}-\d{2}T/u);
      expect(journalMode(database)).toBe("memory");
    } finally {
      database.$client.close();
    }
  });

  it("enforces enum and single-active-work constraints in SQLite", () => {
    withStore(["software-queue-1"], ({ database, store }) => {
      store.receiveTask(TASK_ID, "M");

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
  readonly database: WorkflowDatabase;
  readonly store: WorkflowStore;
}

interface DatabaseFixture {
  readonly database: WorkflowDatabase;
  readonly databasePath: string;
}

function withStore(ids: readonly string[], run: (fixture: StoreFixture) => void): void {
  withDatabase(({ database }) => {
    const store = new WorkflowStore(database, createIdSequence(ids), () => NOW);
    run({ database, store });
  });
}

function withDatabase(run: (fixture: DatabaseFixture) => void): void {
  const directory = mkdtempSync(join(tmpdir(), "product-factory-test-"));
  const databasePath = join(directory, "factory.sqlite");
  const database = openWorkflowDatabase(databasePath);

  try {
    run({ database, databasePath });
  } finally {
    if (database.$client.open) {
      database.$client.close();
    }

    rmSync(directory, { recursive: true, force: true });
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

function startNext(store: WorkflowStore, version: number, attemptId: string) {
  const claim = expectClaim(store.claimNext());

  return expectStored(store.startClaim(claim.id, claim.claimId, attemptId, version));
}

function expectClaim(claim: ReturnType<WorkflowStore["claimNext"]>) {
  expect(claim).not.toBeNull();

  if (!claim) {
    throw new Error("Expected queued work to be claimed");
  }

  return claim;
}

function expectStored(
  result: ReturnType<WorkflowStore["handleEvent"]>,
): Extract<ReturnType<WorkflowStore["handleEvent"]>, { accepted: true }>["stored"] {
  expect(result.accepted).toBe(true);

  if (!result.accepted) {
    throw new Error(`Expected stored transition, received ${result.reason}`);
  }

  return result.stored;
}

function storeTimestamp(database: WorkflowDatabase): string {
  const row = database.$client
    .prepare<[], { created_at: string }>("SELECT created_at FROM tasks WHERE id = 'task-1'")
    .get();

  if (!row) {
    throw new Error("Expected persisted task timestamp");
  }

  return row.created_at;
}

function journalMode(database: WorkflowDatabase): string {
  const row = database.$client.prepare<[], { journal_mode: string }>("PRAGMA journal_mode").get();

  if (!row) {
    throw new Error("Expected SQLite journal mode");
  }

  return row.journal_mode;
}

function foreignKeysEnabled(database: WorkflowDatabase): number {
  const row = database.$client.prepare<[], { foreign_keys: number }>("PRAGMA foreign_keys").get();

  if (!row) {
    throw new Error("Expected SQLite foreign-key setting");
  }

  return row.foreign_keys;
}
