import { validateAttempt } from "./attempt.ts";
import type { TransitionResult, Workflow } from "./types.ts";

export function queueSoftware(workflow: Workflow, queueEntryId: string): TransitionResult {
  if (workflow.state !== "received" && workflow.state !== "qa_failed") {
    return { accepted: false, reason: "invalid_transition" };
  }

  return {
    accepted: true,
    workflow: {
      ...workflow,
      state: "software_queued",
      queueEntry: { id: queueEntryId, workType: "software" },
    },
    nextAction: { type: "none" },
  };
}

export function finishSoftware(
  workflow: Workflow,
  attemptId: string,
  prepped: boolean,
): TransitionResult {
  const mismatch = validateAttempt(workflow, "implementing", "software", attemptId);

  if (mismatch) {
    return mismatch;
  }

  if (!prepped) {
    return {
      accepted: true,
      workflow: {
        ...workflow,
        state: "blocked",
        activeAttempt: null,
      },
      nextAction: { type: "wait_for_human" },
    };
  }

  return {
    accepted: true,
    workflow: {
      ...workflow,
      state: "prepped",
      activeAttempt: null,
    },
    nextAction: { type: "enqueue", workType: "qa" },
  };
}
