import { validateAttempt } from "./attempt.ts";
import type { Task, TransitionResult } from "./types.ts";

export function queueSoftware(task: Task, queueEntryId: string): TransitionResult {
  if (task.state !== "received" && task.state !== "qa_failed" && task.state !== "blocked") {
    return { accepted: false, reason: "invalid_transition" };
  }

  return {
    accepted: true,
    task: {
      ...task,
      state: "software_queued",
      version: task.version + 1,
      queueEntry: { id: queueEntryId, workType: "software" },
    },
    nextAction: { type: "none" },
  };
}

export function finishSoftware(task: Task, attemptId: string, prepped: boolean): TransitionResult {
  const mismatch = validateAttempt(task, "implementing", "software", attemptId);

  if (mismatch) {
    return mismatch;
  }

  if (!prepped) {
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

  return {
    accepted: true,
    task: {
      ...task,
      state: "prepped",
      version: task.version + 1,
      activeAttempt: null,
    },
    nextAction: { type: "enqueue", workType: "qa" },
  };
}
