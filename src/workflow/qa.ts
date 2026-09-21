import { validateAttempt } from "./attempt.ts";
import type { Complexity, Task, TransitionResult } from "./types.ts";

export function queueQa(task: Task, queueEntryId: string): TransitionResult {
  if (task.state !== "prepped") {
    return { accepted: false, reason: "invalid_transition" };
  }

  return {
    accepted: true,
    task: {
      ...task,
      state: "qa_queued",
      version: task.version + 1,
      queueEntry: { id: queueEntryId, workType: "qa" },
    },
    nextAction: { type: "none" },
  };
}

export function passQa(task: Task, attemptId: string): TransitionResult {
  const mismatch = validateAttempt(task, "in_qa", "qa", attemptId);

  if (mismatch) {
    return mismatch;
  }

  return {
    accepted: true,
    task: {
      ...task,
      state: "qa_passed",
      version: task.version + 1,
      activeAttempt: null,
    },
    nextAction: { type: "none" },
  };
}

export function failQa(task: Task, attemptId: string): TransitionResult {
  const mismatch = validateAttempt(task, "in_qa", "qa", attemptId);

  if (mismatch) {
    return mismatch;
  }

  return {
    accepted: true,
    task: {
      ...task,
      state: "qa_failed",
      version: task.version + 1,
      activeAttempt: null,
    },
    nextAction: needsAutomaticRepair(task.complexity)
      ? { type: "enqueue", workType: "software" }
      : { type: "wait_for_human" },
  };
}

export function blockQa(task: Task, attemptId: string): TransitionResult {
  const mismatch = validateAttempt(task, "in_qa", "qa", attemptId);

  if (mismatch) {
    return mismatch;
  }

  return {
    accepted: true,
    task: {
      ...task,
      state: "blocked",
      version: task.version + 1,
      activeAttempt: null,
    },
    nextAction: { type: "wait_for_human" },
  };
}

function needsAutomaticRepair(complexity: Complexity): boolean {
  return complexity !== "L" && complexity !== "XL";
}
