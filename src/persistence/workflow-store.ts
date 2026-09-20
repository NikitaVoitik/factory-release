import { and, asc, eq, inArray } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import {
  createWorkflow,
  transitionWorkflow,
  type Complexity,
  type NextAction,
  type TaskState,
  type TransitionRejection,
  type Workflow,
  type WorkflowEvent,
  type WorkType,
} from "../workflow/workflow.ts";
import type { WorkflowDatabase } from "./database.ts";
import { attempts, queueEntries, tasks, transitions } from "./schema.ts";
import type { AttemptStatus, QueueEntryStatus } from "./types.ts";

export type { AttemptStatus, QueueEntryStatus } from "./types.ts";

export interface StoredWorkflow {
  readonly workflow: Workflow;
  readonly version: number;
}

export interface QueueEntryRecord {
  readonly id: string;
  readonly taskId: string;
  readonly workType: WorkType;
  readonly status: QueueEntryStatus;
  readonly claimId: string | null;
  readonly createdAt: string;
  readonly claimedAt: string | null;
  readonly consumedAt: string | null;
}

export interface QueueClaim extends QueueEntryRecord {
  readonly status: "claimed";
  readonly claimId: string;
  readonly claimedAt: string;
  readonly taskVersion: number;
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

export type StoreRejection =
  TransitionRejection | "queue_claim_mismatch" | "task_not_found" | "version_mismatch";

export type StoredTransitionResult =
  | {
      readonly accepted: true;
      readonly stored: StoredWorkflow;
    }
  | {
      readonly accepted: false;
      readonly reason: StoreRejection;
    };

export type StoreEvent = Exclude<
  WorkflowEvent,
  { readonly type: "software.queued" | "software.started" | "qa.queued" | "qa.started" }
>;

type StartEvent = Extract<WorkflowEvent, { readonly type: "software.started" | "qa.started" }>;

type PersistedEvent = StoreEvent | StartEvent;

type CreateId = () => string;

type ReadClock = () => string;

export class WorkflowStore {
  private readonly database: WorkflowDatabase;
  private readonly createId: CreateId;
  private readonly readClock: ReadClock;

  constructor(
    database: WorkflowDatabase,
    createId: CreateId = randomUUID,
    readClock: ReadClock = () => new Date().toISOString(),
  ) {
    this.database = database;
    this.createId = createId;
    this.readClock = readClock;
  }

  receiveTask(taskId: string, complexity: Complexity): StoredWorkflow {
    return this.database.transaction(() => {
      const created = createWorkflow(taskId, complexity);

      const now = this.readClock();
      this.database
        .insert(tasks)
        .values({
          id: taskId,
          complexity,
          state: created.workflow.state,
          version: 1,
          createdAt: now,
          updatedAt: now,
        })
        .run();
      this.insertTransition(taskId, 1, "task.created", null, created.workflow.state, null, null);

      return this.settleNextAction(taskId, 1, created.workflow, created.nextAction);
    });
  }

  handleEvent(taskId: string, expectedVersion: number, event: StoreEvent): StoredTransitionResult {
    return this.database.transaction(() => this.applyEvent(taskId, expectedVersion, event));
  }

  claimNext(): QueueClaim | null {
    return this.database.transaction(
      (): QueueClaim | null => {
        const entry = this.database
          .select({
            id: queueEntries.id,
            taskId: queueEntries.taskId,
            workType: queueEntries.workType,
            status: queueEntries.status,
            claimId: queueEntries.claimId,
            createdAt: queueEntries.createdAt,
            claimedAt: queueEntries.claimedAt,
            consumedAt: queueEntries.consumedAt,
            taskVersion: tasks.version,
          })
          .from(queueEntries)
          .innerJoin(tasks, eq(tasks.id, queueEntries.taskId))
          .where(eq(queueEntries.status, "queued"))
          .orderBy(asc(queueEntries.createdAt), asc(queueEntries.id))
          .limit(1)
          .get();

        if (!entry) {
          return null;
        }

        const claimId = this.createId();
        const claimedAt = this.readClock();
        this.database
          .update(queueEntries)
          .set({ status: "claimed", claimId, claimedAt })
          .where(and(eq(queueEntries.id, entry.id), eq(queueEntries.status, "queued")))
          .run();

        return {
          ...entry,
          status: "claimed",
          claimId,
          claimedAt,
          taskVersion: entry.taskVersion,
        };
      },
      { behavior: "immediate" },
    );
  }

  releaseClaim(queueEntryId: string, claimId: string): boolean {
    const released = this.database
      .update(queueEntries)
      .set({ status: "queued", claimId: null, claimedAt: null })
      .where(
        and(
          eq(queueEntries.id, queueEntryId),
          eq(queueEntries.claimId, claimId),
          eq(queueEntries.status, "claimed"),
        ),
      )
      .run();

    return released.changes === 1;
  }

  startClaim(
    queueEntryId: string,
    claimId: string,
    attemptId: string,
    expectedVersion: number,
  ): StoredTransitionResult {
    return this.database.transaction(
      (): StoredTransitionResult => {
        const entry = this.database
          .select()
          .from(queueEntries)
          .where(
            and(
              eq(queueEntries.id, queueEntryId),
              eq(queueEntries.claimId, claimId),
              eq(queueEntries.status, "claimed"),
            ),
          )
          .get();

        if (!entry) {
          return { accepted: false, reason: "queue_claim_mismatch" };
        }

        const event: StartEvent =
          entry.workType === "software"
            ? { type: "software.started", queueEntryId, attemptId }
            : { type: "qa.started", queueEntryId, attemptId };

        return this.applyEvent(entry.taskId, expectedVersion, event);
      },
      { behavior: "immediate" },
    );
  }

  getWorkflow(taskId: string): StoredWorkflow | null {
    const task = this.database.select().from(tasks).where(eq(tasks.id, taskId)).get();

    if (!task) {
      return null;
    }

    const queueEntry = this.database
      .select()
      .from(queueEntries)
      .where(
        and(eq(queueEntries.taskId, taskId), inArray(queueEntries.status, ["queued", "claimed"])),
      )
      .get();

    const activeAttempt = this.database
      .select()
      .from(attempts)
      .where(and(eq(attempts.taskId, taskId), eq(attempts.status, "running")))
      .get();

    return {
      workflow: {
        taskId: task.id,
        complexity: task.complexity,
        state: task.state,
        queueEntry: queueEntry ? { id: queueEntry.id, workType: queueEntry.workType } : null,
        activeAttempt: activeAttempt
          ? {
              id: activeAttempt.id,
              workType: activeAttempt.workType,
              queueEntryId: activeAttempt.queueEntryId,
            }
          : null,
      },
      version: task.version,
    };
  }

  getTaskHistory(taskId: string): readonly TransitionRecord[] {
    return this.database
      .select()
      .from(transitions)
      .where(eq(transitions.taskId, taskId))
      .orderBy(asc(transitions.taskVersion))
      .all();
  }

  getQueuedEntries(): readonly QueueEntryRecord[] {
    return this.database
      .select()
      .from(queueEntries)
      .where(eq(queueEntries.status, "queued"))
      .orderBy(asc(queueEntries.createdAt), asc(queueEntries.id))
      .all();
  }

  getTaskQueueEntries(taskId: string): readonly QueueEntryRecord[] {
    return this.database
      .select()
      .from(queueEntries)
      .where(eq(queueEntries.taskId, taskId))
      .orderBy(asc(queueEntries.createdAt), asc(queueEntries.id))
      .all();
  }

  getAttempts(taskId: string): readonly AttemptRecord[] {
    return this.database
      .select()
      .from(attempts)
      .where(eq(attempts.taskId, taskId))
      .orderBy(asc(attempts.startedAt), asc(attempts.id))
      .all();
  }

  private applyEvent(
    taskId: string,
    expectedVersion: number,
    event: PersistedEvent,
  ): StoredTransitionResult {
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

    this.recordEventSideEffects(taskId, event);
    const version = stored.version + 1;
    this.updateTask(taskId, transitioned.workflow.state, version);
    this.insertTransition(
      taskId,
      version,
      event.type,
      stored.workflow.state,
      transitioned.workflow.state,
      queueEntryIdFor(event, stored.workflow),
      event.attemptId,
    );

    return {
      accepted: true,
      stored: this.settleNextAction(
        taskId,
        version,
        transitioned.workflow,
        transitioned.nextAction,
      ),
    };
  }

  private settleNextAction(
    taskId: string,
    version: number,
    workflow: Workflow,
    nextAction: NextAction,
  ): StoredWorkflow {
    if (nextAction.type !== "enqueue") {
      return { workflow, version };
    }

    const queueEntryId = this.createId();
    const now = this.readClock();
    this.database
      .insert(queueEntries)
      .values({
        id: queueEntryId,
        taskId,
        workType: nextAction.workType,
        status: "queued",
        createdAt: now,
      })
      .run();

    const queuedEvent: WorkflowEvent =
      nextAction.workType === "software"
        ? { type: "software.queued", queueEntryId }
        : { type: "qa.queued", queueEntryId };

    const queued = transitionWorkflow(workflow, queuedEvent);

    if (!queued.accepted) {
      throw new Error(`Automatic queue transition was rejected: ${queued.reason}`);
    }

    const queuedVersion = version + 1;
    this.updateTask(taskId, queued.workflow.state, queuedVersion);
    this.insertTransition(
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

  private recordEventSideEffects(taskId: string, event: PersistedEvent): void {
    const now = this.readClock();

    if (event.type === "software.started" || event.type === "qa.started") {
      this.database
        .update(queueEntries)
        .set({ status: "consumed", consumedAt: now })
        .where(
          and(
            eq(queueEntries.id, event.queueEntryId),
            eq(queueEntries.taskId, taskId),
            eq(queueEntries.status, "claimed"),
          ),
        )
        .run();
      this.database
        .insert(attempts)
        .values({
          id: event.attemptId,
          taskId,
          queueEntryId: event.queueEntryId,
          workType: event.type === "software.started" ? "software" : "qa",
          status: "running",
          startedAt: now,
        })
        .run();

      return;
    }

    const attemptStatus = completedAttemptStatus(event);

    this.database
      .update(attempts)
      .set({ status: attemptStatus, finishedAt: now })
      .where(
        and(
          eq(attempts.id, event.attemptId),
          eq(attempts.taskId, taskId),
          eq(attempts.status, "running"),
        ),
      )
      .run();
  }

  private updateTask(taskId: string, state: TaskState, version: number): void {
    this.database
      .update(tasks)
      .set({ state, version, updatedAt: this.readClock() })
      .where(eq(tasks.id, taskId))
      .run();
  }

  private insertTransition(
    taskId: string,
    taskVersion: number,
    eventType: string,
    fromState: TaskState | null,
    toState: TaskState,
    queueEntryId: string | null,
    attemptId: string | null,
  ): void {
    this.database
      .insert(transitions)
      .values({
        taskId,
        taskVersion,
        eventType,
        fromState,
        toState,
        queueEntryId,
        attemptId,
        createdAt: this.readClock(),
      })
      .run();
  }
}

function queueEntryIdFor(event: PersistedEvent, workflow: Workflow): string | null {
  if (event.type === "software.started" || event.type === "qa.started") {
    return event.queueEntryId;
  }

  return workflow.activeAttempt?.queueEntryId ?? null;
}

function completedAttemptStatus(event: StoreEvent): Exclude<AttemptStatus, "running"> {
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
