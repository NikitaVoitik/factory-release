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

describe("Notion workflow triggers", () => {
  it("waits for the delivered Prepped observation before queuing software-produced QA", () => {
    const store = createStore(["software-queue", "software-claim", "qa-queue"]);
    store.createTask("task-1", notionInput("Check the published PR"));
    const claim = store.claimNext();

    if (!claim) {
      throw new Error("Expected software claim");
    }

    expect(
      store.startClaim(
        claim.id,
        claim.claimId,
        "software-attempt",
        claim.taskVersion,
        "0".repeat(64),
      ).accepted,
    ).toBe(true);
    expect(
      store.finishSoftwareAttempt("task-1", "software-attempt", {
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
    expect(store.getTask("task-1")?.state).toBe("prepped");
    expect(store.getQueuedEntries()).toEqual([]);
    expect(store.getPendingNotionStatusUpdates()).toMatchObject([{ status: "Prepped" }]);

    const snapshot = {
      ...notionInput("Check the published PR"),
      pullRequests: [
        {
          repository: "client" as const,
          branch: "factory/task-1",
          url: "https://github.com/example-org/client/pull/42",
        },
      ],
    };

    expect(
      store.acceptNotionTrigger(snapshot, "Prepped", "2026-05-01T10:00:00.000Z"),
    ).toMatchObject({
      outcome: "accepted",
      task: { state: "qa_queued" },
    });
    expect(store.getQueuedEntries()).toMatchObject([
      { id: "qa-queue", workType: "qa", notionTriggerStatus: "Prepped" },
    ]);
    expect(store.acceptNotionTrigger(snapshot, "Prepped", "2026-05-01T10:00:00.000Z")).toEqual({
      outcome: "duplicate",
    });
    expect(store.getQueuedEntries()).toHaveLength(1);
  });

  it.each([
    { trigger: "Prepped", passedStatus: "In review" },
    { trigger: "In QA", passedStatus: "QA Passed" },
  ] as const)("routes a $trigger QA pass to $passedStatus", ({ trigger, passedStatus }) => {
    const store = createStore(["task-1", "qa-queue", "qa-claim"]);
    expect(
      store.acceptNotionTrigger(
        notionInput("Test the selected target"),
        trigger,
        "2026-05-01T10:00:00.000Z",
      ).outcome,
    ).toBe("accepted");
    const claim = store.claimNext();

    if (!claim) {
      throw new Error("Expected QA claim");
    }

    expect(claim.notionTriggerStatus).toBe(trigger);
    expect(
      store.startClaim(claim.id, claim.claimId, "qa-attempt", claim.taskVersion, "0".repeat(64))
        .accepted,
    ).toBe(true);
    expect(store.finishQaAttempt("task-1", "qa-attempt", passedReport()).accepted).toBe(true);
    expect(store.getPendingNotionStatusUpdates()).toMatchObject([{ status: passedStatus }]);
  });

  it("creates a new task directly in the QA queue and deduplicates its event", () => {
    const store = createStore(["task-1", "qa-queue-1"]);
    const input = notionInput("Initial snapshot");

    expect(store.acceptNotionTrigger(input, "In QA", "2026-05-01T10:00:00.000Z")).toMatchObject({
      outcome: "accepted",
      task: { id: "task-1", state: "qa_queued", description: "Initial snapshot" },
    });
    expect(store.getQueuedEntries()).toMatchObject([{ taskId: "task-1", workType: "qa" }]);
    expect(store.acceptNotionTrigger(input, "In QA", "2026-05-01T10:00:00.000Z")).toEqual({
      outcome: "duplicate",
    });
    expect(store.getNotionTriggerEvents("page-1")).toHaveLength(1);
  });

  it("persists Prepped separately from In QA through a restart", () => {
    const directory = mkdtempSync(join(tmpdir(), "product-notion-status-restart-"));
    directories.push(directory);
    const path = join(directory, "factory.sqlite");
    const firstDatabase = openFactoryDatabase(path);
    const ids = ["task-1", "qa-queue-1"][Symbol.iterator]();
    const firstStore = new TaskStore(firstDatabase, () => ids.next().value ?? "unexpected-id");

    expect(
      firstStore.acceptNotionTrigger(
        notionInput("Branch QA"),
        "Prepped",
        "2026-05-01T10:00:00.000Z",
      ).outcome,
    ).toBe("accepted");
    expect(firstStore.getQueuedEntries()).toMatchObject([
      { notionTriggerStatus: "Prepped", workType: "qa" },
    ]);
    firstDatabase.$client.close();

    const secondDatabase = openFactoryDatabase(path);
    databases.push(secondDatabase);
    const secondStore = new TaskStore(secondDatabase);

    expect(secondStore.getQueuedEntries()).toMatchObject([{ notionTriggerStatus: "Prepped" }]);
    expect(secondStore.hasNotionObservation("page-1", "Prepped", "2026-05-01T10:00:00.000Z")).toBe(
      true,
    );
    expect(secondStore.hasNotionObservation("page-1", "In QA", "2026-05-01T10:00:00.000Z")).toBe(
      false,
    );
  });

  it("records a status move at the same edit timestamp as a distinct observation", () => {
    const store = createStore(["task-1", "qa-queue-1"]);
    const editedAt = "2026-05-01T10:00:00.000Z";

    expect(store.acceptNotionTrigger(notionInput("Branch QA"), "Prepped", editedAt).outcome).toBe(
      "accepted",
    );
    expect(store.acceptNotionTrigger(notionInput("Deployed QA"), "In QA", editedAt).outcome).toBe(
      "rejected_active",
    );
    expect(
      store.getNotionTriggerEvents("page-1").map(({ status, outcome }) => ({ status, outcome })),
    ).toEqual([
      { status: "Prepped", outcome: "accepted" },
      { status: "In QA", outcome: "rejected_active" },
    ]);
  });

  it("records a changed event as rejected while the task is active", () => {
    const store = createStore(["task-1", "qa-queue-1"]);
    store.acceptNotionTrigger(notionInput("First"), "In QA", "2026-05-01T10:00:00.000Z");

    expect(
      store.acceptNotionTrigger(notionInput("Changed"), "In QA", "2026-05-01T11:00:00.000Z"),
    ).toMatchObject({ outcome: "rejected_active", task: { description: "First" } });
    expect(store.getQueuedEntries()).toHaveLength(1);
    expect(store.getNotionTriggerEvents("page-1").map((event) => event.outcome)).toEqual([
      "accepted",
      "rejected_active",
    ]);
  });

  it("accepts a changed event after the prior QA attempt reaches an idle state", () => {
    const store = createStore(["task-1", "qa-queue-1", "claim-1", "qa-queue-2"]);

    const accepted = store.acceptNotionTrigger(
      notionInput("First"),
      "In QA",
      "2026-05-01T10:00:00.000Z",
    );

    if (accepted.outcome !== "accepted") {
      throw new Error("Expected accepted trigger");
    }

    const claim = store.claimNext();

    if (!claim) {
      throw new Error("Expected QA claim");
    }

    expect(
      store.startClaim(claim.id, claim.claimId, "attempt-1", claim.taskVersion, "0".repeat(64))
        .accepted,
    ).toBe(true);
    expect(store.finishQaAttempt("task-1", "attempt-1", passedReport()).accepted).toBe(true);

    expect(
      store.acceptNotionTrigger(notionInput("Changed"), "In QA", "2026-05-01T11:00:00.000Z"),
    ).toMatchObject({
      outcome: "accepted",
      task: { state: "qa_queued", description: "Changed" },
    });
    expect(store.getTaskQueueEntries("task-1")).toHaveLength(2);
  });

  it("queues software when an XS through M task is moved to QA Failed", () => {
    const store = createStore(["task-1", "qa-queue-1", "qa-claim-1", "software-queue-1"]);

    const initial = store.acceptNotionTrigger(
      { ...notionInput("Initial"), complexity: "S+" },
      "In QA",
      "2026-05-01T10:00:00.000Z",
    );

    if (initial.outcome !== "accepted") {
      throw new Error("Expected accepted QA trigger");
    }

    const claim = store.claimNext();

    if (!claim) {
      throw new Error("Expected QA claim");
    }

    expect(
      store.startClaim(claim.id, claim.claimId, "qa-attempt-1", claim.taskVersion, "0".repeat(64))
        .accepted,
    ).toBe(true);
    expect(store.finishQaAttempt("task-1", "qa-attempt-1", passedReport()).accepted).toBe(true);

    expect(
      store.acceptNotionTrigger(
        { ...notionInput("Corrected externally"), complexity: "S+" },
        "QA Failed",
        "2026-05-01T11:00:00.000Z",
      ),
    ).toMatchObject({
      outcome: "accepted",
      task: { state: "software_queued", description: "Corrected externally" },
    });
    expect(store.getQueuedEntries()).toMatchObject([
      { taskId: "task-1", workType: "software", notionTriggerStatus: null },
    ]);
  });

  it("records L and XL QA Failed triggers without automatically queueing software", () => {
    const store = createStore(["task-1"]);

    expect(
      store.acceptNotionTrigger(
        { ...notionInput("Large task"), complexity: "L" },
        "QA Failed",
        "2026-05-01T10:00:00.000Z",
      ),
    ).toMatchObject({
      outcome: "accepted",
      task: { state: "qa_failed", complexity: "L" },
    });
    expect(store.getQueuedEntries()).toEqual([]);
  });

  it("does not duplicate software already queued by the factory QA failure", () => {
    const store = createStore(["task-1", "qa-queue-1", "qa-claim-1", "software-queue-1"]);

    const initial = store.acceptNotionTrigger(
      notionInput("Initial"),
      "In QA",
      "2026-05-01T10:00:00.000Z",
    );

    if (initial.outcome !== "accepted") {
      throw new Error("Expected accepted QA trigger");
    }

    const claim = store.claimNext();

    if (!claim) {
      throw new Error("Expected QA claim");
    }

    expect(
      store.startClaim(claim.id, claim.claimId, "qa-attempt-1", claim.taskVersion, "0".repeat(64))
        .accepted,
    ).toBe(true);
    expect(
      store.finishQaAttempt("task-1", "qa-attempt-1", {
        ...passedReport(),
        outcome: "failed",
        summary: "Failed.",
      }).accepted,
    ).toBe(true);

    expect(
      store.acceptNotionTrigger(
        notionInput("Factory status update"),
        "QA Failed",
        "2026-05-01T11:00:00.000Z",
      ),
    ).toMatchObject({
      outcome: "rejected_active",
      task: { state: "software_queued" },
    });
    expect(store.getQueuedEntries()).toHaveLength(1);
  });

  it("persists and conditionally advances the polling watermark across restart", () => {
    const directory = mkdtempSync(join(tmpdir(), "product-notion-baseline-"));
    directories.push(directory);
    const path = join(directory, "factory.sqlite");
    const firstDatabase = openFactoryDatabase(path);

    const firstStore = new TaskStore(
      firstDatabase,
      () => "unused",
      () => "2026-05-01T12:00:00.000Z",
    );

    expect(firstStore.initializeNotionPolling("2026-05-01T10:00:00.000Z")).toBe(true);
    expect(firstStore.getQueuedEntries()).toEqual([]);
    expect(firstStore.getNotionTriggerEvents()).toEqual([]);
    firstDatabase.$client.close();

    const reopened = openFactoryDatabase(path);
    databases.push(reopened);

    const store = new TaskStore(
      reopened,
      createIdSequence(["task-1", "qa-queue-1"]),
      () => "2026-05-01T13:00:00.000Z",
    );

    expect(store.getNotionPollWatermark()).toBe("2026-05-01T10:00:00.000Z");
    expect(
      store.advanceNotionPollWatermark("2026-05-01T09:00:00.000Z", "2026-05-01T11:00:00.000Z"),
    ).toBe(false);
    expect(
      store.advanceNotionPollWatermark("2026-05-01T10:00:00.000Z", "2026-05-01T11:00:00.000Z"),
    ).toBe(true);
  });

  it("initializes successfully from an empty complete poll", () => {
    const store = createStore([]);

    expect(store.initializeNotionPolling("2026-05-01T10:00:00.000Z")).toBe(true);
    expect(store.getNotionPollWatermark()).toBe("2026-05-01T10:00:00.000Z");
    expect(store.initializeNotionPolling("2026-05-01T11:00:00.000Z")).toBe(false);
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
           VALUES ('page', 'Ready', 'edited', 'baseline', 'created')`,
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
          `INSERT INTO notion_poll_state (singleton, watermark_at)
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
    externalId: "ECM-42",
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
