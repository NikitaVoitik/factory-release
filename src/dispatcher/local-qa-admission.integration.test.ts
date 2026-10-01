import { randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import { openFactoryDatabase } from "../persistence/database.ts";
import { TaskStore } from "../persistence/task-store.ts";
import { LocalDispatcher, type LaunchRequest, type WorkerLauncher } from "./local-dispatcher.ts";
import { WorkOrderDispatcher } from "./work-order-dispatcher.ts";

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
