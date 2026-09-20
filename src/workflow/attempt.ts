import type {
  TaskState,
  TransitionRejection,
  TransitionResult,
  Workflow,
  WorkType,
} from "./types.ts";

export function startAttempt(
  workflow: Workflow,
  workType: WorkType,
  queueEntryId: string,
  attemptId: string,
): TransitionResult {
  const expectedState = workType === "software" ? "software_queued" : "qa_queued";

  if (workflow.state !== expectedState) {
    return reject("invalid_transition");
  }

  if (!workflow.queueEntry || workflow.queueEntry.workType !== workType) {
    return reject("invalid_transition");
  }

  if (workflow.queueEntry.id !== queueEntryId) {
    return reject("queue_entry_mismatch");
  }

  return {
    accepted: true,
    workflow: {
      ...workflow,
      state: workType === "software" ? "implementing" : "in_qa",
      queueEntry: null,
      activeAttempt: { id: attemptId, workType, queueEntryId },
    },
    nextAction: { type: "none" },
  };
}

export function validateAttempt(
  workflow: Workflow,
  expectedState: TaskState,
  workType: WorkType,
  attemptId: string,
): Extract<TransitionResult, { accepted: false }> | null {
  if (workflow.state !== expectedState) {
    return reject("invalid_transition");
  }

  if (!workflow.activeAttempt || workflow.activeAttempt.workType !== workType) {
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
