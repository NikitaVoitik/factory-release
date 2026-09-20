import { describe, expect, it } from "vitest";
import {
  createWorkflow,
  transitionWorkflow,
  type Complexity,
  type TransitionResult,
  type Workflow,
  type WorkflowEvent,
} from "./workflow.ts";

const TASK_ID = "task-1";

const SOFTWARE_QUEUE_ID = "queue-software-1";

const SOFTWARE_ATTEMPT_ID = "attempt-software-1";

const QA_QUEUE_ID = "queue-qa-1";

const QA_ATTEMPT_ID = "attempt-qa-1";

describe("workflow", () => {
  it("completes the successful software and QA flow", () => {
    const received = expectAccepted(createWorkflow(TASK_ID, "M"));
    expect(received).toMatchObject({
      workflow: {
        taskId: TASK_ID,
        complexity: "M",
        state: "received",
        queueEntry: null,
        activeAttempt: null,
      },
      nextAction: { type: "enqueue", workType: "software" },
    });

    const softwareQueued = apply(received.workflow, {
      type: "software.queued",
      queueEntryId: SOFTWARE_QUEUE_ID,
    });

    expect(softwareQueued).toMatchObject({
      workflow: {
        state: "software_queued",
        queueEntry: { id: SOFTWARE_QUEUE_ID, workType: "software" },
        activeAttempt: null,
      },
      nextAction: { type: "none" },
    });

    const implementing = apply(softwareQueued.workflow, {
      type: "software.started",
      queueEntryId: SOFTWARE_QUEUE_ID,
      attemptId: SOFTWARE_ATTEMPT_ID,
    });

    expect(implementing).toMatchObject({
      workflow: {
        state: "implementing",
        queueEntry: null,
        activeAttempt: {
          id: SOFTWARE_ATTEMPT_ID,
          workType: "software",
          queueEntryId: SOFTWARE_QUEUE_ID,
        },
      },
      nextAction: { type: "none" },
    });

    const prepped = apply(implementing.workflow, {
      type: "software.prepped",
      attemptId: SOFTWARE_ATTEMPT_ID,
    });

    expect(prepped).toMatchObject({
      workflow: {
        state: "prepped",
        queueEntry: null,
        activeAttempt: null,
      },
      nextAction: { type: "enqueue", workType: "qa" },
    });

    const qaQueued = apply(prepped.workflow, {
      type: "qa.queued",
      queueEntryId: QA_QUEUE_ID,
    });

    expect(qaQueued).toMatchObject({
      workflow: {
        state: "qa_queued",
        queueEntry: { id: QA_QUEUE_ID, workType: "qa" },
        activeAttempt: null,
      },
      nextAction: { type: "none" },
    });

    const inQa = apply(qaQueued.workflow, {
      type: "qa.started",
      queueEntryId: QA_QUEUE_ID,
      attemptId: QA_ATTEMPT_ID,
    });

    expect(inQa.workflow).toMatchObject({
      state: "in_qa",
      queueEntry: null,
      activeAttempt: {
        id: QA_ATTEMPT_ID,
        workType: "qa",
        queueEntryId: QA_QUEUE_ID,
      },
    });

    const passed = apply(inQa.workflow, {
      type: "qa.passed",
      attemptId: QA_ATTEMPT_ID,
    });

    expect(passed).toEqual({
      accepted: true,
      workflow: {
        taskId: TASK_ID,
        complexity: "M",
        state: "qa_passed",
        queueEntry: null,
        activeAttempt: null,
      },
      nextAction: { type: "none" },
    });
  });

  it.each(["XS", "S", "S+", "M"] as const)(
    "queues automatic repair when QA fails for complexity %s",
    (complexity) => {
      const inQa = buildInQaWorkflow(complexity);
      const failed = apply(inQa, { type: "qa.failed", attemptId: QA_ATTEMPT_ID });

      expect(failed).toMatchObject({
        workflow: { state: "qa_failed", activeAttempt: null },
        nextAction: { type: "enqueue", workType: "software" },
      });

      const repairQueued = apply(failed.workflow, {
        type: "software.queued",
        queueEntryId: "queue-software-2",
      });

      expect(repairQueued.workflow).toMatchObject({
        state: "software_queued",
        queueEntry: { id: "queue-software-2", workType: "software" },
      });
    },
  );

  it.each(["L", "XL"] as const)(
    "waits for a human when QA fails for complexity %s",
    (complexity) => {
      const failed = apply(buildInQaWorkflow(complexity), {
        type: "qa.failed",
        attemptId: QA_ATTEMPT_ID,
      });

      expect(failed).toMatchObject({
        workflow: { state: "qa_failed", activeAttempt: null },
        nextAction: { type: "wait_for_human" },
      });
    },
  );

  it("blocks the task when software fails", () => {
    const implementing = buildImplementingWorkflow("M");

    const blocked = apply(implementing, {
      type: "software.failed",
      attemptId: SOFTWARE_ATTEMPT_ID,
    });

    expect(blocked).toMatchObject({
      workflow: { state: "blocked", activeAttempt: null },
      nextAction: { type: "wait_for_human" },
    });
  });

  it("blocks the task when QA cannot conclude", () => {
    const blocked = apply(buildInQaWorkflow("M"), {
      type: "qa.blocked",
      attemptId: QA_ATTEMPT_ID,
    });

    expect(blocked).toMatchObject({
      workflow: { state: "blocked", activeAttempt: null },
      nextAction: { type: "wait_for_human" },
    });
  });

  it("rejects a worker claiming the wrong queue entry", () => {
    const queued = queueInitialSoftware("M");

    expect(
      transitionWorkflow(queued, {
        type: "software.started",
        queueEntryId: "stale-queue-entry",
        attemptId: SOFTWARE_ATTEMPT_ID,
      }),
    ).toEqual({ accepted: false, reason: "queue_entry_mismatch" });
  });

  it.each([
    { queueEntry: null },
    { queueEntry: { id: SOFTWARE_QUEUE_ID, workType: "qa" } },
  ] as const)("rejects an inconsistent queued workflow: $queueEntry", ({ queueEntry }) => {
    const queued = {
      ...queueInitialSoftware("M"),
      queueEntry,
    };

    expect(
      transitionWorkflow(queued, {
        type: "software.started",
        queueEntryId: SOFTWARE_QUEUE_ID,
        attemptId: SOFTWARE_ATTEMPT_ID,
      }),
    ).toEqual({ accepted: false, reason: "invalid_transition" });
  });

  it("rejects a queue entry attached to the wrong task state", () => {
    const receivedWithQueueEntry = {
      ...queueInitialSoftware("M"),
      state: "received",
    } as const;

    expect(
      transitionWorkflow(receivedWithQueueEntry, {
        type: "software.started",
        queueEntryId: SOFTWARE_QUEUE_ID,
        attemptId: SOFTWARE_ATTEMPT_ID,
      }),
    ).toEqual({ accepted: false, reason: "invalid_transition" });
  });

  it("rejects a completion from the wrong attempt", () => {
    const implementing = buildImplementingWorkflow("M");

    expect(
      transitionWorkflow(implementing, {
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
  ] as const)("rejects an inconsistent active workflow: $activeAttempt", ({ activeAttempt }) => {
    const implementing = {
      ...buildImplementingWorkflow("M"),
      activeAttempt,
    };

    expect(
      transitionWorkflow(implementing, {
        type: "software.prepped",
        attemptId: SOFTWARE_ATTEMPT_ID,
      }),
    ).toEqual({ accepted: false, reason: "invalid_transition" });
  });

  it("rejects an active attempt attached to the wrong task state", () => {
    const preppedWithActiveAttempt = {
      ...buildImplementingWorkflow("M"),
      state: "prepped",
    } as const;

    expect(
      transitionWorkflow(preppedWithActiveAttempt, {
        type: "software.prepped",
        attemptId: SOFTWARE_ATTEMPT_ID,
      }),
    ).toEqual({ accepted: false, reason: "invalid_transition" });
  });

  it("rejects invalid transitions", () => {
    const passed = apply(buildInQaWorkflow("M"), {
      type: "qa.passed",
      attemptId: QA_ATTEMPT_ID,
    }).workflow;

    const events: readonly WorkflowEvent[] = [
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
      expect(transitionWorkflow(passed, event)).toEqual({
        accepted: false,
        reason: "invalid_transition",
      });
    }
  });

  it("does not mutate the input workflow", () => {
    const queued = queueInitialSoftware("M");
    const before = structuredClone(queued);

    apply(queued, {
      type: "software.started",
      queueEntryId: SOFTWARE_QUEUE_ID,
      attemptId: SOFTWARE_ATTEMPT_ID,
    });

    expect(queued).toEqual(before);
  });
});

function queueInitialSoftware(complexity: Complexity): Workflow {
  const received = expectAccepted(createWorkflow(TASK_ID, complexity)).workflow;

  return apply(received, {
    type: "software.queued",
    queueEntryId: SOFTWARE_QUEUE_ID,
  }).workflow;
}

function buildImplementingWorkflow(complexity: Complexity): Workflow {
  return apply(queueInitialSoftware(complexity), {
    type: "software.started",
    queueEntryId: SOFTWARE_QUEUE_ID,
    attemptId: SOFTWARE_ATTEMPT_ID,
  }).workflow;
}

function buildInQaWorkflow(complexity: Complexity): Workflow {
  const prepped = apply(buildImplementingWorkflow(complexity), {
    type: "software.prepped",
    attemptId: SOFTWARE_ATTEMPT_ID,
  }).workflow;

  const queued = apply(prepped, {
    type: "qa.queued",
    queueEntryId: QA_QUEUE_ID,
  }).workflow;

  return apply(queued, {
    type: "qa.started",
    queueEntryId: QA_QUEUE_ID,
    attemptId: QA_ATTEMPT_ID,
  }).workflow;
}

function apply(workflow: Workflow, event: WorkflowEvent) {
  return expectAccepted(transitionWorkflow(workflow, event));
}

function expectAccepted(result: TransitionResult): Extract<TransitionResult, { accepted: true }> {
  expect(result.accepted).toBe(true);

  if (!result.accepted) {
    throw new Error(`Expected accepted transition, received ${result.reason}`);
  }

  return result;
}
