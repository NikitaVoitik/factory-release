import type {
  TaskState,
  TransitionRejection,
  TransitionResult,
  Workflow,
  WorkPhase,
} from "./types.ts";

export function startAttempt(
  workflow: Workflow,
  phase: WorkPhase,
  queueEntryId: string,
  attemptId: string,
): TransitionResult {
  const expectedState = phase === "software" ? "software_queued" : "qa_queued";

  if (workflow.state !== expectedState) {
    return reject("invalid_transition");
  }

  if (!workflow.queueEntry || workflow.queueEntry.phase !== phase) {
    return reject("invalid_transition");
  }

  if (workflow.queueEntry.id !== queueEntryId) {
    return reject("queue_entry_mismatch");
  }

  return {
    accepted: true,
    workflow: {
      ...workflow,
      state: phase === "software" ? "implementing" : "in_qa",
      queueEntry: null,
      activeAttempt: { id: attemptId, phase, queueEntryId },
    },
    nextAction: { type: "none" },
  };
}

export function validateAttempt(
  workflow: Workflow,
  expectedState: TaskState,
  phase: WorkPhase,
  attemptId: string,
): Extract<TransitionResult, { accepted: false }> | null {
  if (workflow.state !== expectedState) {
    return reject("invalid_transition");
  }

  if (!workflow.activeAttempt || workflow.activeAttempt.phase !== phase) {
    return reject("invalid_transition");
  }

  if (workflow.activeAttempt.id !== attemptId) {
    return reject("attempt_mismatch");
  }

  return null;
}

function reject(reason: TransitionRejection): Extract<TransitionResult, { accepted: false }> {
  return { accepted: false, reason };
}
