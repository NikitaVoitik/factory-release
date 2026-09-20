export type Complexity = "XS" | "S" | "S+" | "M" | "L" | "XL";

export type WorkType = "software" | "qa";

export type TaskState =
  | "received"
  | "software_queued"
  | "implementing"
  | "prepped"
  | "qa_queued"
  | "in_qa"
  | "qa_failed"
  | "qa_passed"
  | "blocked";

export interface QueueEntry {
  readonly id: string;
  readonly workType: WorkType;
}

export interface ActiveAttempt {
  readonly id: string;
  readonly workType: WorkType;
  readonly queueEntryId: string;
}

export interface Workflow {
  readonly taskId: string;
  readonly complexity: Complexity;
  readonly state: TaskState;
  readonly queueEntry: QueueEntry | null;
  readonly activeAttempt: ActiveAttempt | null;
}

export type WorkflowEvent =
  | {
      readonly type: "software.queued";
      readonly queueEntryId: string;
    }
  | {
      readonly type: "software.started";
      readonly queueEntryId: string;
      readonly attemptId: string;
    }
  | {
      readonly type: "software.prepped";
      readonly attemptId: string;
    }
  | {
      readonly type: "software.failed";
      readonly attemptId: string;
    }
  | {
      readonly type: "qa.queued";
      readonly queueEntryId: string;
    }
  | {
      readonly type: "qa.started";
      readonly queueEntryId: string;
      readonly attemptId: string;
    }
  | {
      readonly type: "qa.passed";
      readonly attemptId: string;
    }
  | {
      readonly type: "qa.failed";
      readonly attemptId: string;
    }
  | {
      readonly type: "qa.blocked";
      readonly attemptId: string;
    };

export type NextAction =
  | {
      readonly type: "none";
    }
  | {
      readonly type: "enqueue";
      readonly workType: WorkType;
    }
  | {
      readonly type: "wait_for_human";
    };

export type TransitionRejection =
  "invalid_transition" | "queue_entry_mismatch" | "attempt_mismatch";

export type TransitionResult =
  | {
      readonly accepted: true;
      readonly workflow: Workflow;
      readonly nextAction: NextAction;
    }
  | {
      readonly accepted: false;
      readonly reason: TransitionRejection;
    };
