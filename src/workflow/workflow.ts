import { startAttempt } from "./attempt.ts";
import { blockQa, failQa, passQa, queueQa } from "./qa.ts";
import { finishSoftware, queueSoftware } from "./software.ts";
import type { TaskInput } from "../tasks/task-input.ts";
import type { TaskEvent, TransitionResult } from "./types.ts";

export type {
  ActiveAttempt,
  Complexity,
  NextAction,
  QueueEntry,
  Task,
  TaskEvent,
  TaskState,
  TransitionRejection,
  TransitionResult,
  WorkType,
} from "./types.ts";

export function initializeTask(
  id: string,
  input: TaskInput,
  createdAt: string,
): Extract<TransitionResult, { accepted: true }> {
  return {
    accepted: true,
    task: {
      id,
      source: input.source,
      sourceId: input.sourceId ?? null,
      externalId: input.externalId ?? null,
      title: input.title,
      summary: input.summary ?? null,
      description: input.description,
      complexity: input.complexity,
      taskTypes: input.taskTypes,
      pullRequests: (input.pullRequests ?? []).map((pullRequest) => ({
        ...pullRequest,
        published: false,
      })),
      state: "received",
      version: 1,
      queueEntry: null,
      activeAttempt: null,
      createdAt,
      updatedAt: createdAt,
    },
    nextAction: { type: "enqueue", workType: "software" },
  };
}

export function transitionTask(
  task: Extract<TransitionResult, { accepted: true }>["task"],
  event: TaskEvent,
): TransitionResult {
  switch (event.type) {
    case "software.queued":
      return queueSoftware(task, event.queueEntryId);
    case "software.started":
      return startAttempt(task, "software", event.queueEntryId, event.attemptId);
    case "software.prepped":
      return finishSoftware(task, event.attemptId, true);
    case "software.failed":
      return finishSoftware(task, event.attemptId, false);
    case "qa.queued":
      return queueQa(task, event.queueEntryId);
    case "qa.started":
      return startAttempt(task, "qa", event.queueEntryId, event.attemptId);
    case "qa.passed":
      return passQa(task, event.attemptId);
    case "qa.failed":
      return failQa(task, event.attemptId);
    case "qa.blocked":
      return blockQa(task, event.attemptId);
  }

  /* v8 ignore next -- compile-time exhaustiveness guard */
  return event;
}
