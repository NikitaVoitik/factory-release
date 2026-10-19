import { expect, test } from "vitest";
import { openFactoryDatabase } from "../persistence/database.ts";
import { TaskStore } from "../persistence/task-store.ts";
import { digestAttemptCredential } from "../attempt-credential.ts";
import type { TaskInput } from "../tasks/task-input.ts";
import { QaTurnWorkflow } from "./qa-turn-workflow.ts";

const baseInput: TaskInput = {
  source: "slack",
  sourceId: "thread-1",
  title: "Check the reported behavior",
  description: "Verify the supplied environment; block if it is unavailable.",
  complexity: "S",
  taskTypes: [],
};

test.each(["agent", "slack"] as const)(
  "%s QA uses regular attempts, stays QA-only on failure, and resolves only new accepted evidence",
  (source) => {
    const input: TaskInput = { ...baseInput, source };
    const database = openFactoryDatabase(":memory:");
    const store = new TaskStore(database);

    const adapter = new QaTurnWorkflow(store, {
      bucket: "synthetic-evidence",
      origin: "https://factory.example",
    });

    try {
      const admitted = adapter.admit(null, input);
      expect(store.getTask(admitted.sessionRef)?.state).toBe("qa_queued");
      expect(adapter.resolveCompleted(admitted.sessionRef, admitted.afterVersion)).toBeNull();
      expect(() => adapter.admit(admitted.sessionRef, input)).toThrow(/active/u);
      expect(() => adapter.admit("missing", input)).toThrow(/agent QA task/u);
      expect(() => adapter.admit(null, { ...input, source: "cli" })).toThrow(/agent/u);
      expect(() => adapter.resolveCompleted(admitted.sessionRef, 1)).toThrow(/admitted/u);

      const attempt = store.reserveNextWorkOrder("attempt-1", digestAttemptCredential("token"));
      expect(attempt?.claim.workType).toBe("qa");

      if (!attempt) {
        throw new Error("Missing regular attempt");
      }

      expect(
        store.finishQaAttempt(admitted.sessionRef, "foreign", {
          outcome: "blocked",
          summary: "Not accepted",
          blockingReason: "Unavailable",
          checks: [],
          repositories: [],
          evidencePackage: { status: "unavailable", warnings: ["Unavailable"] },
        }).accepted,
      ).toBe(false);
      expect(adapter.resolveCompleted(admitted.sessionRef, admitted.afterVersion)).toBeNull();

      const accepted = store.finishQaAttempt(admitted.sessionRef, attempt.attemptId, {
        outcome: "failed",
        summary: "Observed failure",
        blockingReason: null,
        checks: [],
        repositories: [],
        evidencePackage: {
          status: "complete",
          warnings: [],
          manifestRef: {
            bucket: "synthetic-evidence",
            key: `qa/${admitted.sessionRef}/${attempt.attemptId}/${"a".repeat(64)}-11111111-1111-4111-8111-111111111111/manifest.json`,
            sha256: "a".repeat(64),
          },
        },
      });

      expect(accepted.accepted).toBe(true);
      const completed = adapter.resolveCompleted(admitted.sessionRef, admitted.afterVersion);
      expect(completed?.attemptId).toBe(attempt.attemptId);
      expect(completed?.reply).toContain("failed");
      expect(completed?.reply).toContain(
        `QA report: https://factory.example/evidence/${admitted.sessionRef}/${attempt.attemptId}`,
      );
      expect(store.getTask(admitted.sessionRef)?.state).toBe("qa_failed");
      expect(store.getTaskQueueEntries(admitted.sessionRef).map((entry) => entry.workType)).toEqual(
        ["qa"],
      );
      expect(store.getPendingNotionStatusUpdates()).toEqual([]);
      expect(store.getNotionQaEvidenceCandidates()).toEqual([]);

      // Terminal tasks must still match both parts of their durable source binding.
      expect(() =>
        adapter.admit(admitted.sessionRef, { ...input, sourceId: "another-thread" }),
      ).toThrow(/agent QA task/u);
      expect(() =>
        adapter.admit(admitted.sessionRef, {
          ...input,
          source: source === "agent" ? "slack" : "agent",
        }),
      ).toThrow(/agent QA task/u);
      expect(store.getTask(admitted.sessionRef)?.state).toBe("qa_failed");
      expect(store.getTask(admitted.sessionRef)?.description).toBe(input.description);

      const followup = adapter.admit(admitted.sessionRef, { ...input, description: "Check again" });
      expect(followup.sessionRef).toBe(admitted.sessionRef);
      expect(store.getTask(admitted.sessionRef)?.description).toBe("Check again");
      expect(adapter.resolveCompleted(followup.sessionRef, followup.afterVersion)).toBeNull();
      const next = store.reserveNextWorkOrder("attempt-2", digestAttemptCredential("token"));

      if (!next) {
        throw new Error("Missing followup");
      }

      store.finishQaAttempt(followup.sessionRef, next.attemptId, {
        outcome: "blocked",
        summary: "Environment unavailable",
        blockingReason: "No environment supplied",
        checks: [],
        repositories: [],
        evidencePackage: { status: "unavailable", warnings: ["No evidence"] },
      });
      const blocked = adapter.resolveCompleted(followup.sessionRef, followup.afterVersion);
      expect(blocked?.attemptId).toBe(next.attemptId);
      expect(blocked?.reply).toContain("blocked");
      expect(blocked?.reply).toContain("No environment supplied");
      expect(blocked?.reply).not.toContain("https://");
      expect(blocked?.reply).toContain("unavailable");

      expect(store.retrySoftware(admitted.sessionRef)).toEqual({
        accepted: false,
        reason: "invalid_transition",
      });
      expect(
        store
          .getTaskQueueEntries(admitted.sessionRef)
          .some((entry) => entry.workType === "software"),
      ).toBe(false);
      expect(store.getTask(admitted.sessionRef)?.state).toBe("blocked");

      const third = adapter.admit(admitted.sessionRef, input);
      const exited = store.reserveNextWorkOrder("attempt-exit", digestAttemptCredential("token"));

      if (!exited) {
        throw new Error("Missing exit attempt");
      }

      store.failAttempt(third.sessionRef, exited.attemptId, "qa");
      const failure = adapter.resolveCompleted(third.sessionRef, third.afterVersion);
      expect(failure?.attemptId).toBe(exited.attemptId);
      expect(failure?.reply).toContain("blocked");
      expect(failure?.reply).toContain("without an accepted QA report");
      expect(failure?.reply).not.toContain("https://");
      // An old turn's durable cursor still resolves its exact report, not the latest.
      expect(adapter.resolveCompleted(admitted.sessionRef, admitted.afterVersion)?.attemptId).toBe(
        attempt.attemptId,
      );
    } finally {
      database.$client.close();
    }
  },
);

test("quarantined regular QA work surfaces reconciliation rather than waiting for an impossible callback", () => {
  const database = openFactoryDatabase(":memory:");
  const store = new TaskStore(database);
  const adapter = new QaTurnWorkflow(store);

  try {
    const admitted = adapter.admit(null, baseInput);
    const attempt = store.reserveNextWorkOrder("quarantined-qa", digestAttemptCredential("token"));

    if (!attempt) {
      throw new Error("Missing regular QA attempt");
    }

    expect(store.quarantineWorkOrder(attempt.attemptId)).toBe(true);
    expect(() => adapter.resolveCompleted(admitted.sessionRef, admitted.afterVersion)).toThrow(
      "QA attempt is quarantined; manual reconciliation required",
    );
    expect(store.getLatestQaReport(admitted.sessionRef)).toBeNull();
    expect(store.getTask(admitted.sessionRef)?.state).toBe("in_qa");
  } finally {
    database.$client.close();
  }
});

test("conversation QA reuses its associated task and denies a mismatched conversation binding", () => {
  const database = openFactoryDatabase(":memory:");
  const store = new TaskStore(database);
  const adapter = new QaTurnWorkflow(store);
  const input: TaskInput = { ...baseInput, source: "agent", sourceId: "conversation-1" };

  try {
    expect(() => adapter.admitConversation("conversation-2", input)).toThrow(/binding/u);
    expect(() =>
      adapter.admitConversation("conversation-1", { ...input, source: "slack" }),
    ).toThrow(/binding/u);
    const admitted = adapter.admitConversation("conversation-1", input);
    expect(store.getTask(admitted.sessionRef)?.sourceId).toBe("conversation-1");
    expect(() => adapter.admitConversation("conversation-1", input)).toThrow(/active/u);

    const attempt = store.reserveNextWorkOrder(
      "conversation-attempt",
      digestAttemptCredential("token"),
    );

    if (!attempt) {
      throw new Error("Missing conversation QA attempt");
    }

    store.failAttempt(admitted.sessionRef, attempt.attemptId, "qa");

    const followup = adapter.admitConversation("conversation-1", {
      ...input,
      description: "Follow up on the same conversation",
    });

    expect(followup.sessionRef).toBe(admitted.sessionRef);
    expect(followup.afterVersion).toBeGreaterThan(admitted.afterVersion);
    expect(store.getTask(admitted.sessionRef)?.description).toBe(
      "Follow up on the same conversation",
    );
  } finally {
    database.$client.close();
  }
});
