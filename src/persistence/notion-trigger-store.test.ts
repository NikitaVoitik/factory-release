import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { QaReport } from "../worker/qa-report.ts";
import { openFactoryDatabase, type FactoryDatabase } from "./database.ts";
import { TaskStore } from "./task-store.ts";

const databases: FactoryDatabase[] = [];

const directories: string[] = [];

afterEach(() => {
  for (const database of databases.splice(0)) {
    database.$client.close();
  }

  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("Notion In QA triggers", () => {
  it("creates a new task directly in the QA queue and deduplicates its event", () => {
    const store = createStore(["task-1", "qa-queue-1"]);
    const input = notionInput("Initial snapshot");

    expect(store.acceptNotionInQaTrigger(input, "2026-05-01T10:00:00.000Z")).toMatchObject({
      outcome: "accepted",
      task: { id: "task-1", state: "qa_queued", description: "Initial snapshot" },
    });
    expect(store.getQueuedEntries()).toMatchObject([{ taskId: "task-1", workType: "qa" }]);
    expect(store.acceptNotionInQaTrigger(input, "2026-05-01T10:00:00.000Z")).toEqual({
      outcome: "duplicate",
    });
    expect(store.getNotionTriggerEvents("page-1")).toHaveLength(1);
  });

  it("records a changed event as rejected while the task is active", () => {
    const store = createStore(["task-1", "qa-queue-1"]);
    store.acceptNotionInQaTrigger(notionInput("First"), "2026-05-01T10:00:00.000Z");

    expect(
      store.acceptNotionInQaTrigger(notionInput("Changed"), "2026-05-01T11:00:00.000Z"),
    ).toMatchObject({ outcome: "rejected_active", task: { description: "First" } });
    expect(store.getQueuedEntries()).toHaveLength(1);
    expect(store.getNotionTriggerEvents("page-1").map((event) => event.outcome)).toEqual([
      "accepted",
      "rejected_active",
    ]);
  });

  it("accepts a changed event after the prior QA attempt reaches an idle state", () => {
    const store = createStore(["task-1", "qa-queue-1", "claim-1", "qa-queue-2"]);

    const accepted = store.acceptNotionInQaTrigger(
      notionInput("First"),
      "2026-05-01T10:00:00.000Z",
    );

    if (accepted.outcome !== "accepted") {
      throw new Error("Expected accepted trigger");
    }

    const claim = store.claimNext();

    if (!claim) {
      throw new Error("Expected QA claim");
    }

    expect(store.startClaim(claim.id, claim.claimId, "attempt-1", claim.taskVersion).accepted).toBe(
      true,
    );
    expect(store.finishQaAttempt("task-1", "attempt-1", passedReport()).accepted).toBe(true);

    expect(
      store.acceptNotionInQaTrigger(notionInput("Changed"), "2026-05-01T11:00:00.000Z"),
    ).toMatchObject({
      outcome: "accepted",
      task: { state: "qa_queued", description: "Changed" },
    });
    expect(store.getTaskQueueEntries("task-1")).toHaveLength(2);
  });

  it("persists an inspectable first-poll baseline across restart and accepts only a later edit", () => {
    const directory = mkdtempSync(join(tmpdir(), "product-notion-baseline-"));
    directories.push(directory);
    const path = join(directory, "factory.sqlite");
    const firstDatabase = openFactoryDatabase(path);

    const firstStore = new TaskStore(
      firstDatabase,
      () => "unused",
      () => "2026-05-01T12:00:00.000Z",
    );

    expect(
      firstStore.initializeNotionPolling([
        { pageId: "page-1", editedAt: "2026-05-01T10:00:00.000Z", valid: true },
        { pageId: "bad-page", editedAt: "2026-05-01T10:00:00.000Z", valid: false },
      ]),
    ).toBe(true);
    expect(firstStore.getQueuedEntries()).toEqual([]);
    expect(firstStore.getNotionTriggerEvents().map((event) => event.outcome)).toEqual([
      "baseline",
      "rejected_snapshot",
    ]);
    firstDatabase.$client.close();

    const reopened = openFactoryDatabase(path);
    databases.push(reopened);

    const store = new TaskStore(
      reopened,
      createIdSequence(["task-1", "qa-queue-1"]),
      () => "2026-05-01T13:00:00.000Z",
    );

    expect(store.isNotionPollingInitialized()).toBe(true);
    expect(
      store.acceptNotionInQaTrigger(notionInput("Unchanged"), "2026-05-01T10:00:00.000Z"),
    ).toEqual({ outcome: "duplicate" });
    expect(
      store.acceptNotionInQaTrigger(notionInput("Changed"), "2026-05-01T11:00:00.000Z"),
    ).toMatchObject({ outcome: "accepted", task: { state: "qa_queued" } });
  });

  it("initializes successfully from an empty complete poll", () => {
    const store = createStore([]);

    expect(store.initializeNotionPolling([])).toBe(true);
    expect(store.isNotionPollingInitialized()).toBe(true);
    expect(store.initializeNotionPolling([])).toBe(false);
  });

  it("enforces trigger status, outcome, and polling singleton constraints", () => {
    const directory = mkdtempSync(join(tmpdir(), "product-notion-constraints-"));
    directories.push(directory);
    const database = openFactoryDatabase(join(directory, "factory.sqlite"));
    databases.push(database);

    expect(() =>
      database.$client
        .prepare(
          `INSERT INTO notion_trigger_events
             (page_id, status, edited_at, outcome, created_at)
           VALUES ('page', 'Prepped', 'edited', 'baseline', 'created')`,
        )
        .run(),
    ).toThrow(/CHECK constraint failed/u);
    expect(() =>
      database.$client
        .prepare(
          `INSERT INTO notion_trigger_events
             (page_id, status, edited_at, outcome, created_at)
           VALUES ('page', 'In QA', 'edited', 'ignored', 'created')`,
        )
        .run(),
    ).toThrow(/CHECK constraint failed/u);
    expect(() =>
      database.$client
        .prepare(
          `INSERT INTO notion_poll_state (singleton, initialized_at)
           VALUES (2, 'created')`,
        )
        .run(),
    ).toThrow(/CHECK constraint failed/u);
  });
});

function createStore(ids: readonly string[]): TaskStore {
  const directory = mkdtempSync(join(tmpdir(), "product-notion-trigger-"));
  directories.push(directory);
  const database = openFactoryDatabase(join(directory, "factory.sqlite"));
  databases.push(database);
  let index = 0;

  return new TaskStore(
    database,
    () => ids[index++] ?? `id-${index}`,
    () => "2026-05-01T12:00:00.000Z",
  );
}

function notionInput(description: string) {
  return {
    source: "notion" as const,
    sourceId: "page-1",
    title: "Verify board",
    description,
    complexity: "S" as const,
    taskTypes: ["Bug" as const],
  };
}

function createIdSequence(ids: readonly string[]): () => string {
  let index = 0;

  return () => ids[index++] ?? `id-${index}`;
}

function passedReport(): QaReport {
  return {
    outcome: "passed" as const,
    summary: "Passed.",
    blockingReason: null,
    repositories: [],
    evidencePackage: {
      status: "complete" as const,
      warnings: [],
      directory: "/artifacts",
      report: "report.json",
      manifest: "manifest.json",
    },
    checks: [],
  };
}
