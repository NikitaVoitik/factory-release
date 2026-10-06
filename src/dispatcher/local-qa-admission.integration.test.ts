import { randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import { openFactoryDatabase } from "../persistence/database.ts";
import { TaskStore } from "../persistence/task-store.ts";
import { NotionApiTaskSource } from "../notion/notion-task-source.ts";
import { LocalDispatcher, type LaunchRequest, type WorkerLauncher } from "./local-dispatcher.ts";
import { WorkOrderDispatcher } from "./work-order-dispatcher.ts";

test.each([
  ["In QA", undefined, "qa"],
  ["In QA", false, "qa"],
  ["In QA", true, null],
  ["Prepped", true, "qa"],
  ["QA Failed", true, "software"],
] as const)("Notion %s with Manual QA %s admits %s", async (status, manualQa, workType) => {
  const database = openFactoryDatabase(":memory:");
  const store = new TaskStore(database);
  const launched: LaunchRequest[] = [];

  const launcher: WorkerLauncher = {
    async launch(request) {
      launched.push(request);

      return { start: async () => {}, abort: () => {} };
    },
  };

  const dispatcher = new LocalDispatcher(store, launcher, launcher);
  const pageId = "12345678-1234-1234-1234-123456789abc";
  const pageUrl = "https://notion.so/12345678123412341234123456789abc";
  let checked = manualQa;
  const writes: string[] = [];

  const source = new NotionApiTaskSource(
    "synthetic-token",
    async (input, init) => {
      const request = new Request(input, init);

      if (request.method !== "GET" && !request.url.endsWith("/query")) {
        writes.push(request.method);
      }

      const properties = {
        Task: { type: "title", title: [{ plain_text: "Synthetic manual QA" }] },
        Summary: { type: "rich_text", rich_text: [] },
        "Task ID": { type: "unique_id", unique_id: { prefix: "ECM", number: 42 } },
        Complexity: { type: "select", select: { name: "S" } },
        "Type of task ": { type: "multi_select", multi_select: [] },
        "GitHub Pull Requests": { type: "relation", relation: [] },
        Status: { type: "status", status: { name: status } },
        "Manual QA": checked === undefined ? undefined : { type: "checkbox", checkbox: checked },
      };

      const page = {
        id: pageId,
        url: pageUrl,
        last_edited_time: "2026-01-01T00:00:00.000Z",
        properties,
      };

      return Response.json(
        request.url.endsWith("/query")
          ? { results: [page], has_more: false, next_cursor: null }
          : request.url.includes("/blocks/") || new URL(request.url).pathname === "/v1/comments"
            ? { results: [], has_more: false, next_cursor: null }
            : page,
      );
    },
    undefined,
    "synthetic-source",
    () => Date.now() + 1_000_000,
  );

  try {
    const [observation] = await source.pollTriggers(
      "2025-12-31T23:00:00.000Z",
      "2026-01-01T01:00:00.000Z",
    );

    expect(observation?.status).toBe(status);
    const snapshot = await source.fetchTask(pageUrl);
    store.acceptNotionTrigger(snapshot, status, observation.editedAt);
    expect(store.getQueuedEntries().map((entry) => entry.workType)).toEqual(
      workType === null ? [] : [workType],
    );
    await dispatcher.dispatchNext();
    expect(launched.map((request) => request.claim.workType)).toEqual(
      workType === null ? [] : [workType],
    );

    let replay = null;

    if (workType === null) {
      const events = store.getNotionTriggerEvents(pageId);
      const updates = store.getPendingNotionStatusUpdates();
      // A new edit is a fresh direct trigger, not a duplicate observation.
      store.acceptNotionTrigger(snapshot, status, "2026-01-01T00:01:00.000Z");
      const whileChecked = await dispatcher.dispatchNext();
      const suppressedLaunches = [...launched];
      checked = false;
      const enabled = await source.fetchTask(pageUrl);
      const admission = store.acceptNotionTrigger(enabled, status, "2026-01-01T00:02:00.000Z");
      const dispatched = await dispatcher.dispatchNext();
      replay = {
        events,
        updates,
        whileChecked,
        suppressedLaunches,
        admission: admission.outcome,
        dispatched: dispatched.type,
        launches: launched.map((request) => request.claim.workType),
      };
    }

    expect(replay).toEqual(
      workType === null
        ? {
            events: [],
            updates: [],
            whileChecked: { type: "queue_empty" },
            suppressedLaunches: [],
            admission: "accepted",
            dispatched: "started",
            launches: ["qa"],
          }
        : null,
    );
    expect(writes).toEqual([]);
  } finally {
    database.$client.close();
  }
});

// Local Cloud delegation is a peek, not reservation authority. If another
// SQLite writer removes the peeked QA head, its delegate must not consume
// software via a local fallback or quarantine a wrong work-order reservation.
// Test the actual claim/reserve owners, not a mock implementing the filter.
test.each(["local", "work-order"])(
  "QA-only %s admission cannot consume software",
  async (transport) => {
    const database = openFactoryDatabase(":memory:");
    let now = Date.parse("2026-01-01T00:00:00.000Z");
    const store = new TaskStore(database, randomUUID, () => new Date(++now).toISOString());
    const launched: LaunchRequest[] = [];

    const launcher: WorkerLauncher = {
      async launch(request) {
        launched.push(request);

        return { start: async () => {}, abort: () => {} };
      },
    };

    const dispatcher =
      transport === "local"
        ? new LocalDispatcher(store, launcher, launcher, undefined, undefined, "qa")
        : new WorkOrderDispatcher(store, launcher, launcher, "qa");

    try {
      store.acceptNotionTrigger(
        {
          source: "notion",
          sourceId: "synthetic-stale-head",
          title: "Synthetic old QA head",
          description: "",
          complexity: "S",
          taskTypes: [],
        },
        "In QA",
        "2026-01-01T00:00:00.000Z",
      );
      store.createTask("software-only", {
        source: "cli",
        title: "Synthetic software head",
        description: "",
        complexity: "S",
        taskTypes: [],
      });
      expect(store.getQueuedEntries()[0]?.workType).toBe("qa");
      // Another claimant removes the observed QA head before delegation. Claim
      // itself is real SQLite state, not a mocked queue/filter implementation.
      expect(store.claimNext()?.workType).toBe("qa");
      expect(store.getQueuedEntries()[0]?.workType).toBe("software");
      expect(await dispatcher.dispatchNext()).toEqual({ type: "queue_empty" });
      expect(launched).toEqual([]);
      expect(store.getTask("software-only")?.state).toBe("software_queued");
      expect(store.getQueuedEntries()).toHaveLength(1);
      store.acceptNotionTrigger(
        {
          source: "notion",
          sourceId: "synthetic-qa",
          title: "Synthetic QA",
          description: "",
          complexity: "S",
          taskTypes: [],
        },
        "In QA",
        "2026-01-01T00:00:00.000Z",
      );
      const result = await dispatcher.dispatchNext();
      expect(result.type).toBe("started");
      expect(launched).toHaveLength(1);
      expect(launched[0]?.claim.workType).toBe("qa");
      expect(store.getTask("software-only")?.state).toBe("software_queued");
    } finally {
      database.$client.close();
    }
  },
);
