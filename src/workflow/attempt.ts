import type { Task, TaskState, TransitionRejection, TransitionResult, WorkType } from "./types.ts";

export function startAttempt(
  task: Task,
  workType: WorkType,
  queueEntryId: string,
  attemptId: string,
): TransitionResult {
  const expectedState = workType === "software" ? "software_queued" : "qa_queued";

  if (task.state !== expectedState) {
    return reject("invalid_transition");
  }

  if (!task.queueEntry || task.queueEntry.workType !== workType) {
    return reject("invalid_transition");
  }

  if (task.queueEntry.id !== queueEntryId) {
    return reject("queue_entry_mismatch");
  }

  return {
    accepted: true,
    task: {
      ...task,
      state: workType === "software" ? "implementing" : "in_qa",
      version: task.version + 1,
      queueEntry: null,
      activeAttempt: { id: attemptId, workType, queueEntryId },
    },
    nextAction: { type: "none" },
  };
}

export function validateAttempt(
  task: Task,
  expectedState: TaskState,
  workType: WorkType,
  attemptId: string,
): Extract<TransitionResult, { accepted: false }> | null {
  if (task.state !== expectedState) {
    return reject("invalid_transition");
  }

  if (!task.activeAttempt || task.activeAttempt.workType !== workType) {
    return reject("invalid_transition");
  }

  if (task.activeAttempt.id !== attemptId) {
    return reject("attempt_mismatch");
  }

  return null;
}

function reject(reason: TransitionRejection): Extract<TransitionResult, { accepted: false }> {
  return { accepted: false, reason };
}
