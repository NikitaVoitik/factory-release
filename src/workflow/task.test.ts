import { describe, expect, it } from "vitest";
import {
  initializeTask,
  transitionTask,
  type Task,
  type TaskEvent,
  type TransitionResult,
} from "../task.ts";

const TASK_ID = "task-1";

const SOFTWARE_QUEUE_ID = "queue-software-1";

const SOFTWARE_ATTEMPT_ID = "attempt-software-1";

const QA_QUEUE_ID = "queue-qa-1";

const QA_ATTEMPT_ID = "attempt-qa-1";

const NOW = "2026-04-20T10:00:00.000Z";

describe("task progress", () => {
  it("completes the successful software and QA flow", () => {
    const received = initialTask();

    expect(received).toMatchObject({
      id: TASK_ID,
      title: "Test task",
      state: "received",
      version: 1,
      queueEntry: null,
      activeAttempt: null,
    });

    const softwareQueued = apply(received, {
      type: "software.queued",
      queueEntryId: SOFTWARE_QUEUE_ID,
    });

    const implementing = apply(softwareQueued.task, {
      type: "software.started",
      queueEntryId: SOFTWARE_QUEUE_ID,
      attemptId: SOFTWARE_ATTEMPT_ID,
    });

    const prepped = apply(implementing.task, {
      type: "software.prepped",
      attemptId: SOFTWARE_ATTEMPT_ID,
    });

    const qaQueued = apply(prepped.task, {
      type: "qa.queued",
      queueEntryId: QA_QUEUE_ID,
    });

    const inQa = apply(qaQueued.task, {
      type: "qa.started",
      queueEntryId: QA_QUEUE_ID,
      attemptId: QA_ATTEMPT_ID,
    });

    const passed = apply(inQa.task, {
      type: "qa.passed",
      attemptId: QA_ATTEMPT_ID,
    });

    expect(softwareQueued).toMatchObject({
      task: {
        state: "software_queued",
        version: 2,
        queueEntry: { id: SOFTWARE_QUEUE_ID, workType: "software" },
      },
      nextAction: { type: "none" },
    });
    expect(implementing.task).toMatchObject({
      state: "implementing",
      version: 3,
      activeAttempt: {
        id: SOFTWARE_ATTEMPT_ID,
        workType: "software",
        queueEntryId: SOFTWARE_QUEUE_ID,
      },
    });
    expect(prepped).toMatchObject({
      task: { state: "prepped", version: 4, activeAttempt: null },
      nextAction: { type: "none" },
    });
    expect(qaQueued.task).toMatchObject({
      state: "qa_queued",
      version: 5,
      queueEntry: { id: QA_QUEUE_ID, workType: "qa" },
    });
    expect(inQa.task).toMatchObject({
      state: "in_qa",
      version: 6,
      activeAttempt: { id: QA_ATTEMPT_ID, workType: "qa", queueEntryId: QA_QUEUE_ID },
    });
    expect(passed).toMatchObject({
      task: { state: "qa_passed", version: 7, queueEntry: null, activeAttempt: null },
      nextAction: { type: "none" },
    });
  });

  it("queues automatic repair when QA fails", () => {
    const failed = apply(buildInQaTask(), {
      type: "qa.failed",
      attemptId: QA_ATTEMPT_ID,
    });

    expect(failed).toMatchObject({
      task: { state: "qa_failed", activeAttempt: null },
      nextAction: { type: "enqueue", workType: "software" },
    });

    expect(
      apply(failed.task, {
        type: "software.queued",
        queueEntryId: "queue-software-2",
      }).task,
    ).toMatchObject({
      state: "software_queued",
      queueEntry: { id: "queue-software-2", workType: "software" },
    });
  });

  it("blocks the task when software fails", () => {
    expect(
      apply(buildImplementingTask(), {
        type: "software.failed",
        attemptId: SOFTWARE_ATTEMPT_ID,
      }),
    ).toMatchObject({
      task: { state: "blocked", activeAttempt: null },
      nextAction: { type: "wait_for_human" },
    });
  });

  it("allows a blocked software task to be retried", () => {
    const blocked = apply(buildImplementingTask(), {
      type: "software.failed",
      attemptId: SOFTWARE_ATTEMPT_ID,
    }).task;

    expect(
      apply(blocked, {
        type: "software.queued",
        queueEntryId: SOFTWARE_QUEUE_ID,
      }),
    ).toMatchObject({
      task: {
        state: "software_queued",
        queueEntry: { id: SOFTWARE_QUEUE_ID, workType: "software" },
      },
      nextAction: { type: "none" },
    });
  });

  it("blocks the task when QA cannot conclude", () => {
    expect(
      apply(buildInQaTask(), {
        type: "qa.blocked",
        attemptId: QA_ATTEMPT_ID,
      }),
    ).toMatchObject({
      task: { state: "blocked", activeAttempt: null },
      nextAction: { type: "wait_for_human" },
    });
  });

  it("rejects a worker claiming the wrong queue entry", () => {
    expect(
      transitionTask(queueInitialSoftware(), {
        type: "software.started",
        queueEntryId: "stale-queue-entry",
        attemptId: SOFTWARE_ATTEMPT_ID,
      }),
    ).toEqual({ accepted: false, reason: "queue_entry_mismatch" });
  });

  it.each([
    { queueEntry: null },
    { queueEntry: { id: SOFTWARE_QUEUE_ID, workType: "qa" } },
  ] as const)("rejects an inconsistent queued task: $queueEntry", ({ queueEntry }) => {
    const task = { ...queueInitialSoftware(), queueEntry };

    expect(
      transitionTask(task, {
        type: "software.started",
        queueEntryId: SOFTWARE_QUEUE_ID,
        attemptId: SOFTWARE_ATTEMPT_ID,
      }),
    ).toEqual({ accepted: false, reason: "invalid_transition" });
  });

  it("rejects a queue entry attached to the wrong task state", () => {
    const task = { ...queueInitialSoftware(), state: "received" } as const;

    expect(
      transitionTask(task, {
        type: "software.started",
        queueEntryId: SOFTWARE_QUEUE_ID,
        attemptId: SOFTWARE_ATTEMPT_ID,
      }),
    ).toEqual({ accepted: false, reason: "invalid_transition" });
  });

  it("rejects a completion from the wrong attempt", () => {
    expect(
      transitionTask(buildImplementingTask(), {
        type: "software.prepped",
        attemptId: "stale-attempt",
      }),
    ).toEqual({ accepted: false, reason: "attempt_mismatch" });
  });

  it.each([
    { activeAttempt: null },
    {
      activeAttempt: {
        id: SOFTWARE_ATTEMPT_ID,
        workType: "qa",
        queueEntryId: SOFTWARE_QUEUE_ID,
      },
    },
  ] as const)("rejects an inconsistent active task: $activeAttempt", ({ activeAttempt }) => {
    const task = { ...buildImplementingTask(), activeAttempt };

    expect(
      transitionTask(task, {
        type: "software.prepped",
        attemptId: SOFTWARE_ATTEMPT_ID,
      }),
    ).toEqual({ accepted: false, reason: "invalid_transition" });
  });

  it("rejects an active attempt attached to the wrong task state", () => {
    const task = { ...buildImplementingTask(), state: "prepped" } as const;

    expect(
      transitionTask(task, {
        type: "software.prepped",
        attemptId: SOFTWARE_ATTEMPT_ID,
      }),
    ).toEqual({ accepted: false, reason: "invalid_transition" });
  });

  it("rejects invalid transitions", () => {
    const passed = apply(buildInQaTask(), {
      type: "qa.passed",
      attemptId: QA_ATTEMPT_ID,
    }).task;

    const events: readonly TaskEvent[] = [
      { type: "software.queued", queueEntryId: SOFTWARE_QUEUE_ID },
      {
        type: "software.started",
        queueEntryId: SOFTWARE_QUEUE_ID,
        attemptId: SOFTWARE_ATTEMPT_ID,
      },
      { type: "software.prepped", attemptId: SOFTWARE_ATTEMPT_ID },
      { type: "software.failed", attemptId: SOFTWARE_ATTEMPT_ID },
      { type: "qa.queued", queueEntryId: QA_QUEUE_ID },
      { type: "qa.started", queueEntryId: QA_QUEUE_ID, attemptId: QA_ATTEMPT_ID },
      { type: "qa.passed", attemptId: QA_ATTEMPT_ID },
      { type: "qa.failed", attemptId: QA_ATTEMPT_ID },
      { type: "qa.blocked", attemptId: QA_ATTEMPT_ID },
    ];

    for (const event of events) {
      expect(transitionTask(passed, event)).toEqual({
        accepted: false,
        reason: "invalid_transition",
      });
    }
  });

  it("does not mutate the input task", () => {
    const task = queueInitialSoftware();
    const before = structuredClone(task);

    apply(task, {
      type: "software.started",
      queueEntryId: SOFTWARE_QUEUE_ID,
      attemptId: SOFTWARE_ATTEMPT_ID,
    });

    expect(task).toEqual(before);
  });
});

function initialTask(): Task {
  return expectAccepted(
    initializeTask(
      TASK_ID,
      {
        source: "cli",
        title: "Test task",
        description: "Test description",
        taskTypes: [],
      },
      NOW,
    ),
  ).task;
}

function queueInitialSoftware(): Task {
  return apply(initialTask(), {
    type: "software.queued",
    queueEntryId: SOFTWARE_QUEUE_ID,
  }).task;
}

function buildImplementingTask(): Task {
  return apply(queueInitialSoftware(), {
    type: "software.started",
    queueEntryId: SOFTWARE_QUEUE_ID,
    attemptId: SOFTWARE_ATTEMPT_ID,
  }).task;
}

function buildInQaTask(): Task {
  const prepped = apply(buildImplementingTask(), {
    type: "software.prepped",
    attemptId: SOFTWARE_ATTEMPT_ID,
  }).task;

  const queued = apply(prepped, {
    type: "qa.queued",
    queueEntryId: QA_QUEUE_ID,
  }).task;

  return apply(queued, {
    type: "qa.started",
    queueEntryId: QA_QUEUE_ID,
    attemptId: QA_ATTEMPT_ID,
  }).task;
}

function apply(task: Task, event: TaskEvent) {
  return expectAccepted(transitionTask(task, event));
}

function expectAccepted(result: TransitionResult): Extract<TransitionResult, { accepted: true }> {
  expect(result.accepted).toBe(true);

  if (!result.accepted) {
    throw new Error(`Expected accepted transition, received ${result.reason}`);
  }

  return result;
}
