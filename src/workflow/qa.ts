import { validateAttempt } from "./attempt.ts";
import type { Complexity, TransitionResult, Workflow } from "./types.ts";

export function queueQa(workflow: Workflow, queueEntryId: string): TransitionResult {
  if (workflow.state !== "prepped") {
    return { accepted: false, reason: "invalid_transition" };
  }

  return {
    accepted: true,
    workflow: {
      ...workflow,
      state: "qa_queued",
      queueEntry: { id: queueEntryId, workType: "qa" },
    },
    nextAction: { type: "none" },
  };
}

export function passQa(workflow: Workflow, attemptId: string): TransitionResult {
  const mismatch = validateAttempt(workflow, "in_qa", "qa", attemptId);

  if (mismatch) {
    return mismatch;
  }

  return {
    accepted: true,
    workflow: {
      ...workflow,
      state: "qa_passed",
      activeAttempt: null,
    },
    nextAction: { type: "none" },
  };
}

export function failQa(workflow: Workflow, attemptId: string): TransitionResult {
  const mismatch = validateAttempt(workflow, "in_qa", "qa", attemptId);

  if (mismatch) {
    return mismatch;
  }

  return {
    accepted: true,
    workflow: {
      ...workflow,
      state: "qa_failed",
      activeAttempt: null,
    },
    nextAction: needsAutomaticRepair(workflow.complexity)
      ? { type: "enqueue", workType: "software" }
      : { type: "wait_for_human" },
  };
}

export function blockQa(workflow: Workflow, attemptId: string): TransitionResult {
  const mismatch = validateAttempt(workflow, "in_qa", "qa", attemptId);

  if (mismatch) {
    return mismatch;
  }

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

function needsAutomaticRepair(complexity: Complexity): boolean {
  return complexity !== "L" && complexity !== "XL";
}
