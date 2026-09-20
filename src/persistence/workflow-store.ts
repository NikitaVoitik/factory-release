import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import {
  createWorkflow,
  transitionWorkflow,
  type ActiveAttempt,
  type Complexity,
  type NextAction,
  type QueueEntry,
  type TaskState,
  type TransitionRejection,
  type Workflow,
  type WorkflowEvent,
  type WorkType,
} from "../workflow/workflow.ts";

export type QueueEntryStatus = "queued" | "consumed";

export type AttemptStatus = "running" | "succeeded" | "failed" | "blocked";

export interface StoredWorkflow {
  readonly workflow: Workflow;
  readonly version: number;
}

export interface QueueEntryRecord {
  readonly id: string;
  readonly taskId: string;
  readonly workType: WorkType;
  readonly status: QueueEntryStatus;
  readonly createdAt: string;
  readonly consumedAt: string | null;
}

export interface AttemptRecord {
  readonly id: string;
  readonly taskId: string;
  readonly queueEntryId: string;
  readonly workType: WorkType;
  readonly status: AttemptStatus;
  readonly startedAt: string;
  readonly finishedAt: string | null;
}

export interface TransitionRecord {
  readonly id: number;
  readonly taskId: string;
  readonly taskVersion: number;
  readonly eventType: string;
  readonly fromState: TaskState | null;
  readonly toState: TaskState;
  readonly queueEntryId: string | null;
  readonly attemptId: string | null;
  readonly createdAt: string;
}

export type StoreRejection = TransitionRejection | "task_not_found" | "version_mismatch";

export type StoredTransitionResult =
  | {
      readonly accepted: true;
      readonly stored: StoredWorkflow;
    }
  | {
      readonly accepted: false;
      readonly reason: StoreRejection;
    };

export type StoreEvent = Exclude<WorkflowEvent, { readonly type: "software.queued" | "qa.queued" }>;

type CreateId = () => string;

type ReadClock = () => string;

interface TaskRow {
  readonly id: string;
  readonly complexity: Complexity;
  readonly state: TaskState;
  readonly version: number;
  readonly created_at: string;
  readonly updated_at: string;
}

interface QueueEntryRow {
  readonly id: string;
  readonly task_id: string;
  readonly work_type: WorkType;
  readonly status: QueueEntryStatus;
  readonly created_at: string;
  readonly consumed_at: string | null;
}

interface AttemptRow {
  readonly id: string;
  readonly task_id: string;
  readonly queue_entry_id: string;
  readonly work_type: WorkType;
  readonly status: AttemptStatus;
  readonly started_at: string;
  readonly finished_at: string | null;
}

interface TransitionRow {
  readonly id: number;
  readonly task_id: string;
  readonly task_version: number;
  readonly event_type: string;
  readonly from_state: TaskState | null;
  readonly to_state: TaskState;
  readonly queue_entry_id: string | null;
  readonly attempt_id: string | null;
  readonly created_at: string;
}

export class WorkflowStore {
  readonly #database: Database.Database;
  readonly #createId: CreateId;
  readonly #readClock: ReadClock;

  constructor(
    database: Database.Database,
    createId: CreateId = randomUUID,
    readClock: ReadClock = () => new Date().toISOString(),
  ) {
    this.#database = database;
    this.#createId = createId;
    this.#readClock = readClock;
  }

  receiveTask(taskId: string, complexity: Complexity): StoredWorkflow {
    const receive = this.#database.transaction(() => {
      const created = createWorkflow(taskId, complexity);

      const now = this.#readClock();
      this.#database
        .prepare<[string, Complexity, TaskState, number, string, string]>(
          `INSERT INTO tasks (id, complexity, state, version, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(taskId, complexity, created.workflow.state, 1, now, now);
      this.#insertTransition(taskId, 1, "task.created", null, created.workflow.state, null, null);

      return this.#settleNextAction(taskId, 1, created.workflow, created.nextAction);
    });

    return receive();
  }

  handleEvent(taskId: string, expectedVersion: number, event: StoreEvent): StoredTransitionResult {
    const handle = this.#database.transaction((): StoredTransitionResult => {
      const stored = this.getWorkflow(taskId);

      if (!stored) {
        return { accepted: false, reason: "task_not_found" };
      }

      if (stored.version !== expectedVersion) {
        return { accepted: false, reason: "version_mismatch" };
      }

      const transitioned = transitionWorkflow(stored.workflow, event);

      if (!transitioned.accepted) {
        return transitioned;
      }

      this.#recordEventSideEffects(taskId, event);
      const version = stored.version + 1;
      this.#updateTask(taskId, transitioned.workflow.state, version);
      this.#insertTransition(
        taskId,
        version,
        event.type,
        stored.workflow.state,
        transitioned.workflow.state,
        queueEntryIdFor(event, stored.workflow),
        attemptIdFor(event),
      );

      return {
        accepted: true,
        stored: this.#settleNextAction(
          taskId,
          version,
          transitioned.workflow,
          transitioned.nextAction,
        ),
      };
    });

    return handle();
  }

  getWorkflow(taskId: string): StoredWorkflow | null {
    const task = this.#database
      .prepare<[string], TaskRow>(
        "SELECT id, complexity, state, version, created_at, updated_at FROM tasks WHERE id = ?",
      )
      .get(taskId);

    if (!task) {
      return null;
    }

    const queueEntry = this.#database
      .prepare<[string], QueueEntryRow>(
        `SELECT id, task_id, work_type, status, created_at, consumed_at
         FROM queue_entries
         WHERE task_id = ? AND status = 'queued'`,
      )
      .get(taskId);

    const activeAttempt = this.#database
      .prepare<[string], AttemptRow>(
        `SELECT id, task_id, queue_entry_id, work_type, status, started_at, finished_at
         FROM attempts
         WHERE task_id = ? AND status = 'running'`,
      )
      .get(taskId);

    return {
      workflow: {
        taskId: task.id,
        complexity: task.complexity,
        state: task.state,
        queueEntry: queueEntry ? toQueueEntry(queueEntry) : null,
        activeAttempt: activeAttempt ? toActiveAttempt(activeAttempt) : null,
      },
      version: task.version,
    };
  }

  getTaskHistory(taskId: string): readonly TransitionRecord[] {
    return this.#database
      .prepare<[string], TransitionRow>(
        `SELECT id, task_id, task_version, event_type, from_state, to_state,
                queue_entry_id, attempt_id, created_at
         FROM transitions
         WHERE task_id = ?
         ORDER BY task_version`,
      )
      .all(taskId)
      .map(toTransitionRecord);
  }

  getQueuedEntries(): readonly QueueEntryRecord[] {
    return this.#database
      .prepare<[], QueueEntryRow>(
        `SELECT id, task_id, work_type, status, created_at, consumed_at
         FROM queue_entries
         WHERE status = 'queued'
         ORDER BY created_at, id`,
      )
      .all()
      .map(toQueueEntryRecord);
  }

  getTaskQueueEntries(taskId: string): readonly QueueEntryRecord[] {
    return this.#database
      .prepare<[string], QueueEntryRow>(
        `SELECT id, task_id, work_type, status, created_at, consumed_at
         FROM queue_entries
         WHERE task_id = ?
         ORDER BY created_at, id`,
      )
      .all(taskId)
      .map(toQueueEntryRecord);
  }

  getAttempts(taskId: string): readonly AttemptRecord[] {
    return this.#database
      .prepare<[string], AttemptRow>(
        `SELECT id, task_id, queue_entry_id, work_type, status, started_at, finished_at
         FROM attempts
         WHERE task_id = ?
         ORDER BY started_at, id`,
      )
      .all(taskId)
      .map(toAttemptRecord);
  }

  #settleNextAction(
    taskId: string,
    version: number,
    workflow: Workflow,
    nextAction: NextAction,
  ): StoredWorkflow {
    if (nextAction.type !== "enqueue") {
      return { workflow, version };
    }

    const queueEntryId = this.#createId();
    const now = this.#readClock();
    this.#database
      .prepare<[string, string, WorkType, QueueEntryStatus, string]>(
        `INSERT INTO queue_entries (id, task_id, work_type, status, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(queueEntryId, taskId, nextAction.workType, "queued", now);

    const queuedEvent: WorkflowEvent =
      nextAction.workType === "software"
        ? { type: "software.queued", queueEntryId }
        : { type: "qa.queued", queueEntryId };

    const queued = transitionWorkflow(workflow, queuedEvent);

    if (!queued.accepted) {
      throw new Error(`Automatic queue transition was rejected: ${queued.reason}`);
    }

    const queuedVersion = version + 1;
    this.#updateTask(taskId, queued.workflow.state, queuedVersion);
    this.#insertTransition(
      taskId,
      queuedVersion,
      queuedEvent.type,
      workflow.state,
      queued.workflow.state,
      queueEntryId,
      null,
    );

    return { workflow: queued.workflow, version: queuedVersion };
  }

  #recordEventSideEffects(taskId: string, event: StoreEvent): void {
    const now = this.#readClock();

    if (event.type === "software.started" || event.type === "qa.started") {
      this.#database
        .prepare<[string, string, string]>(
          `UPDATE queue_entries
           SET status = 'consumed', consumed_at = ?
           WHERE id = ? AND task_id = ? AND status = 'queued'`,
        )
        .run(now, event.queueEntryId, taskId);
      this.#database
        .prepare<[string, string, string, WorkType, AttemptStatus, string]>(
          `INSERT INTO attempts
             (id, task_id, queue_entry_id, work_type, status, started_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          event.attemptId,
          taskId,
          event.queueEntryId,
          event.type === "software.started" ? "software" : "qa",
          "running",
          now,
        );

      return;
    }

    const attemptStatus = completedAttemptStatus(event);

    this.#database
      .prepare<[AttemptStatus, string, string, string]>(
        `UPDATE attempts
         SET status = ?, finished_at = ?
         WHERE id = ? AND task_id = ? AND status = 'running'`,
      )
      .run(attemptStatus, now, event.attemptId, taskId);
  }

  #updateTask(taskId: string, state: TaskState, version: number): void {
    this.#database
      .prepare<[TaskState, number, string, string]>(
        "UPDATE tasks SET state = ?, version = ?, updated_at = ? WHERE id = ?",
      )
      .run(state, version, this.#readClock(), taskId);
  }

  #insertTransition(
    taskId: string,
    taskVersion: number,
    eventType: string,
    fromState: TaskState | null,
    toState: TaskState,
    queueEntryId: string | null,
    attemptId: string | null,
  ): void {
    this.#database
      .prepare<
        [string, number, string, TaskState | null, TaskState, string | null, string | null, string]
      >(
        `INSERT INTO transitions
           (task_id, task_version, event_type, from_state, to_state,
            queue_entry_id, attempt_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        taskId,
        taskVersion,
        eventType,
        fromState,
        toState,
        queueEntryId,
        attemptId,
        this.#readClock(),
      );
  }
}

function queueEntryIdFor(event: StoreEvent, workflow: Workflow): string | null {
  if (event.type === "software.started" || event.type === "qa.started") {
    return event.queueEntryId;
  }

  return workflow.activeAttempt?.queueEntryId ?? null;
}

function attemptIdFor(event: StoreEvent): string {
  return event.attemptId;
}

function completedAttemptStatus(
  event: Exclude<StoreEvent, { readonly type: "software.started" | "qa.started" }>,
): Exclude<AttemptStatus, "running"> {
  switch (event.type) {
    case "software.prepped":
    case "qa.passed":
      return "succeeded";
    case "software.failed":
    case "qa.failed":
      return "failed";
    case "qa.blocked":
      return "blocked";
  }

  /* v8 ignore next -- compile-time exhaustiveness guard */
  return event;
}

function toQueueEntry(row: QueueEntryRow): QueueEntry {
  return { id: row.id, workType: row.work_type };
}

function toActiveAttempt(row: AttemptRow): ActiveAttempt {
  return {
    id: row.id,
    workType: row.work_type,
    queueEntryId: row.queue_entry_id,
  };
}

function toQueueEntryRecord(row: QueueEntryRow): QueueEntryRecord {
  return {
    id: row.id,
    taskId: row.task_id,
    workType: row.work_type,
    status: row.status,
    createdAt: row.created_at,
    consumedAt: row.consumed_at,
  };
}

function toAttemptRecord(row: AttemptRow): AttemptRecord {
  return {
    id: row.id,
    taskId: row.task_id,
    queueEntryId: row.queue_entry_id,
    workType: row.work_type,
    status: row.status,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  };
}

function toTransitionRecord(row: TransitionRow): TransitionRecord {
  return {
    id: row.id,
    taskId: row.task_id,
    taskVersion: row.task_version,
    eventType: row.event_type,
    fromState: row.from_state,
    toState: row.to_state,
    queueEntryId: row.queue_entry_id,
    attemptId: row.attempt_id,
    createdAt: row.created_at,
  };
}
