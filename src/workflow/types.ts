import type { PullRequestReference, TaskSide, TaskSource, TaskType } from "../tasks/task-input.ts";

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

export interface Task {
  readonly id: string;
  readonly source: TaskSource;
  readonly sourceId: string | null;
  readonly title: string;
  readonly summary: string | null;
  readonly description: string;
  readonly complexity: Complexity;
  readonly side: TaskSide | null;
  readonly taskTypes: readonly TaskType[];
  readonly pullRequests: readonly (PullRequestReference & { readonly published?: boolean })[];
  readonly state: TaskState;
  readonly version: number;
  readonly queueEntry: QueueEntry | null;
  readonly activeAttempt: ActiveAttempt | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type TaskEvent =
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
      readonly task: Task;
      readonly nextAction: NextAction;
    }
  | {
      readonly accepted: false;
      readonly reason: TransitionRejection;
    };
