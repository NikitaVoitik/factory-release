import { startAttempt } from "./attempt.ts";
import { blockQa, failQa, passQa, queueQa } from "./qa.ts";
import { finishSoftware, queueSoftware } from "./software.ts";
import type { Complexity, TransitionResult, Workflow, WorkflowEvent } from "./types.ts";

export type {
  ActiveAttempt,
  Complexity,
  NextAction,
  QueueEntry,
  TaskState,
  TransitionRejection,
  TransitionResult,
  Workflow,
  WorkflowEvent,
  WorkType,
} from "./types.ts";

export function createWorkflow(
  taskId: string,
  complexity: Complexity,
): Extract<TransitionResult, { accepted: true }> {
  return {
    accepted: true,
    workflow: {
      taskId,
      complexity,
      state: "received",
      queueEntry: null,
      activeAttempt: null,
    },
    nextAction: { type: "enqueue", workType: "software" },
  };
}

export function transitionWorkflow(workflow: Workflow, event: WorkflowEvent): TransitionResult {
  switch (event.type) {
    case "software.queued":
      return queueSoftware(workflow, event.queueEntryId);
    case "software.started":
      return startAttempt(workflow, "software", event.queueEntryId, event.attemptId);
    case "software.prepped":
      return finishSoftware(workflow, event.attemptId, true);
    case "software.failed":
      return finishSoftware(workflow, event.attemptId, false);
    case "qa.queued":
      return queueQa(workflow, event.queueEntryId);
    case "qa.started":
      return startAttempt(workflow, "qa", event.queueEntryId, event.attemptId);
    case "qa.passed":
      return passQa(workflow, event.attemptId);
    case "qa.failed":
      return failQa(workflow, event.attemptId);
    case "qa.blocked":
      return blockQa(workflow, event.attemptId);
  }

  /* v8 ignore next -- compile-time exhaustiveness guard */
  return event;
}
