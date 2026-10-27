import { and, asc, desc, eq, exists, inArray, isNull, ne, notInArray, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { createHash, randomUUID } from "node:crypto";
import { verifyAttemptCredential } from "../attempt-credential.ts";
import type { LaunchRequest } from "../dispatcher/local-dispatcher.ts";
import {
  softwareTarget,
  softwareRepositoryTarget,
  type SoftwareTarget,
} from "../worker/software-target.ts";
import { pullRequestUrlMatchesRepository } from "../tasks/repositories.ts";
import { WORKER_LAUNCH_REQUEST_SCHEMA } from "../dispatcher/local-software-process-launcher.ts";
import * as v from "valibot";
import {
  initializeTask,
  transitionTask,
  type NextAction,
  type Task,
  type TaskEvent,
  type TaskState,
  type TransitionRejection,
  type WorkType,
} from "../task.ts";
import type {
  NotionQaTriggerStatus,
  NotionTaskStatus,
  NotionTriggerStatus,
} from "../notion/notion-task-source.ts";
import { isQaOnlyTaskSource, type TaskInput, type TaskSource } from "../tasks/task-input.ts";
import { requireReusableWorkerId } from "../reusable-worker-id.ts";
import type { QaReport } from "../worker/qa-report.ts";
import type { FactoryDatabase } from "./database.ts";
import {
  attempts,
  codexCloudAttempts,
  notionPollState,
  notionQaEvidenceComments,
  notionStatusUpdates,
  notionTriggerEvents,
  pullRequests,
  qaReports,
  qaSessionLeases,
  queueEntries,
  reusableWorkers,
  tasks,
  transitions,
  workOrders,
} from "./schema.ts";
import type { AttemptStatus, QueueEntryStatus } from "./types.ts";

export type { AttemptStatus, QueueEntryStatus } from "./types.ts";

export interface CreateTaskResult {
  readonly created: boolean;
  readonly task: Task;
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
  readonly notionTriggerStatus?: NotionQaTriggerStatus | null;
}

export interface QueueClaim extends QueueEntryRecord {
  readonly status: "claimed";
  readonly claimId: string;
  readonly claimedAt: string;
  readonly taskVersion: number;
}

export interface WorkOrderStatus {
  readonly attemptId: string;
  readonly status: "reserved" | "quarantined" | "completed";
  readonly quarantineReason?: string;
}

export type ReusableWorker = Omit<typeof reusableWorkers.$inferSelect, "qaSessionLeaseId">;

export interface ReservedReusableWorkOrder {
  readonly workOrder: LaunchRequest;
  readonly lease: ReusableWorker;
}

export type CodexCloudAttempt = typeof codexCloudAttempts.$inferSelect;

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

export interface NotionStatusUpdateRecord {
  readonly id: number;
  readonly taskId: string;
  readonly pageId: string;
  readonly status: NotionTaskStatus;
  readonly createdAt: string;
  readonly deliveredAt: string | null;
}

export interface NotionTriggerEventRecord {
  readonly id: number;
  readonly pageId: string;
  readonly status: NotionTriggerStatus;
  readonly editedAt: string;
  readonly taskId: string | null;
  readonly outcome: "accepted" | "rejected_active" | "baseline" | "rejected_snapshot";
  readonly createdAt: string;
}

export type NotionTriggerResult =
  | { readonly outcome: "accepted"; readonly task: Task }
  | { readonly outcome: "duplicate" }
  | { readonly outcome: "rejected_manual_qa" }
  | { readonly outcome: "rejected_active"; readonly task: Task };

export interface QaReportRecord {
  readonly attemptId: string;
  readonly taskId: string;
  readonly report: QaReport;
  readonly createdAt: string;
}

export type StoreRejection =
  | TransitionRejection
  | "attempt_quarantined"
  | "queue_claim_mismatch"
  | "task_not_found"
  | "version_mismatch";

export type TaskUpdateResult =
  | {
      readonly accepted: true;
      readonly task: Task;
      readonly replayed?: true;
    }
  | {
      readonly accepted: false;
      readonly reason: StoreRejection;
    };

export type StoreEvent = Exclude<
  TaskEvent,
  { readonly type: "software.queued" | "software.started" | "qa.queued" | "qa.started" }
>;

export type SoftwareAttemptResult =
  | {
      readonly outcome: "prepped";
      readonly publications: readonly {
        readonly repository: (typeof pullRequests.$inferInsert)["repository"];
        readonly branch: string;
        readonly url: string;
      }[];
    }
  | {
      readonly outcome: "failed";
    };

export type QaAttemptResult = QaReport;

type StartEvent = Extract<TaskEvent, { readonly type: "software.started" | "qa.started" }> & {
  readonly credentialDigest: string;
};

type QueueEvent = Extract<TaskEvent, { readonly type: "software.queued" | "qa.queued" }>;

type PersistedEvent = StoreEvent | StartEvent | QueueEvent;

type CreateId = () => string;

type ReadClock = () => string;

// Publication visibility tolerance, not a coding-task timeout or resubmission policy.
// One bounded scan every 30s for at most 10m after the first verified ready/absence.
const CLOUD_PUBLICATION_WINDOW_MS = 10 * 60 * 1000;

const CLOUD_PUBLICATION_CADENCE_MS = 30 * 1000;

export class TaskStore {
  private readonly database: FactoryDatabase;
  private readonly createId: CreateId;
  private readonly readClock: ReadClock;

  constructor(
    database: FactoryDatabase,
    createId: CreateId = randomUUID,
    readClock: ReadClock = () => new Date().toISOString(),
  ) {
    this.database = database;
    this.createId = createId;
    this.readClock = readClock;
  }

  createTask(taskId: string, input: TaskInput): CreateTaskResult {
    return this.database.transaction(
      () => {
        if (input.sourceId !== undefined) {
          const existing = this.database
            .select({ id: tasks.id })
            .from(tasks)
            .where(and(eq(tasks.source, input.source), eq(tasks.sourceId, input.sourceId)))
            .get();

          if (existing) {
            const task = this.getTask(existing.id);

            if (!task) {
              throw new Error(`Task ${existing.id} disappeared during creation`);
            }

            return { created: false, task };
          }
        }

        const now = this.readClock();
        const initialized = initializeTask(taskId, input, now);

        // Conversational intake requests QA only, never software implementation.
        const created = isQaOnlyTaskSource(input.source)
          ? {
              ...initialized,
              task: { ...initialized.task, state: "prepped" as const },
              nextAction: { type: "enqueue" as const, workType: "qa" as const },
            }
          : initialized;

        this.database
          .insert(tasks)
          .values({
            id: taskId,
            source: created.task.source,
            sourceId: created.task.sourceId,
            externalId: created.task.externalId,
            title: created.task.title,
            summary: created.task.summary,
            description: created.task.description,
            complexity: created.task.complexity,
            taskTypes: created.task.taskTypes,
            state: created.task.state,
            version: created.task.version,
            createdAt: created.task.createdAt,
            updatedAt: created.task.updatedAt,
          })
          .run();

        for (const pullRequest of created.task.pullRequests) {
          this.database
            .insert(pullRequests)
            .values({
              taskId,
              attemptId: null,
              kind: "reference",
              repository: pullRequest.repository,
              branch: pullRequest.branch,
              url: pullRequest.url,
              createdAt: now,
            })
            .run();
        }

        this.insertTransition(
          taskId,
          created.task.version,
          "task.created",
          null,
          created.task.state,
          null,
          null,
        );

        return {
          created: true,
          task: this.settleNextAction(created.task, created.nextAction),
        };
      },
      { behavior: "immediate" },
    );
  }

  /** Admit an already normalized agent request into the regular QA queue.
   * Conversation binding belongs to the caller; sessionRef is a task ID.
   * Only terminal QA tasks can be refreshed, never a running snapshot. */
  admitAgentQa(sessionRef: string | null, input: TaskInput): Task {
    if (!isQaOnlyTaskSource(input.source)) {
      throw new Error("Agent QA admission requires an agent or legacy Slack task input");
    }

    return this.database.transaction(
      () => {
        if (sessionRef === null) {
          const created = this.createTask(this.createId(), input);

          if (!created.created) {
            throw new Error("Agent QA task already exists; use its session reference");
          }

          return created.task;
        }

        const before = this.getTask(sessionRef);

        if (
          !before ||
          before.source !== input.source ||
          before.sourceId !== (input.sourceId ?? null)
        ) {
          throw new Error("Session does not refer to this agent QA task");
        }

        if (
          before.queueEntry ||
          before.activeAttempt ||
          !["qa_passed", "qa_failed", "blocked"].includes(before.state)
        ) {
          throw new Error("Agent QA task is active; wait for the current attempt");
        }

        const now = this.readClock();
        this.database
          .update(tasks)
          .set({
            title: input.title,
            summary: input.summary ?? null,
            description: input.description,
            complexity: input.complexity,
            taskTypes: input.taskTypes,
            updatedAt: now,
          })
          .where(eq(tasks.id, sessionRef))
          .run();
        this.database
          .delete(pullRequests)
          .where(and(eq(pullRequests.taskId, sessionRef), eq(pullRequests.kind, "reference")))
          .run();

        for (const reference of input.pullRequests ?? []) {
          this.database
            .insert(pullRequests)
            .values({
              taskId: sessionRef,
              attemptId: null,
              kind: "reference",
              repository: reference.repository,
              branch: reference.branch,
              url: reference.url,
              createdAt: now,
            })
            .run();
        }

        const version = before.version + 1;
        this.updateTask(sessionRef, "prepped", version);
        this.insertTransition(
          sessionRef,
          version,
          input.source === "slack" ? "slack.qa_requested" : "agent.qa_requested",
          before.state,
          "prepped",
          null,
          null,
        );

        return this.settleNextAction(this.requireTask(sessionRef), {
          type: "enqueue",
          workType: "qa",
        });
      },
      { behavior: "immediate" },
    );
  }

  acceptNotionTrigger(
    input: TaskInput,
    status: NotionTriggerStatus,
    editedAt: string,
  ): NotionTriggerResult {
    if (input.source !== "notion" || !input.sourceId) {
      throw new Error("A Notion trigger requires a Notion task with a source ID");
    }

    // Gate fresh snapshots at the shared admission boundary, not just polling.
    // Do not persist an observation: unchecking must permit normal admission.
    if (status === "In QA" && input.manualQa === true) {
      return { outcome: "rejected_manual_qa" };
    }

    const pageId = input.sourceId;

    return this.database.transaction(
      (): NotionTriggerResult => {
        const prior = this.database
          .select({ id: notionTriggerEvents.id })
          .from(notionTriggerEvents)
          .where(
            and(
              eq(notionTriggerEvents.pageId, pageId),
              eq(notionTriggerEvents.status, status),
              eq(notionTriggerEvents.editedAt, editedAt),
            ),
          )
          .get();

        if (prior) {
          return { outcome: "duplicate" };
        }

        const existingRow = this.database
          .select({ id: tasks.id })
          .from(tasks)
          .where(and(eq(tasks.source, "notion"), eq(tasks.sourceId, pageId)))
          .get();

        const taskId = existingRow?.id ?? this.createId();

        const existing = existingRow ? this.requireTask(taskId) : null;

        const awaitingQaTrigger =
          (status === "Prepped" || status === "In QA") &&
          existing?.state === "prepped" &&
          existing.queueEntry === null &&
          existing.activeAttempt === null;

        const active =
          existing !== null &&
          !awaitingQaTrigger &&
          (existing.queueEntry !== null ||
            existing.activeAttempt !== null ||
            !["qa_passed", "qa_failed", "blocked"].includes(existing.state));

        const now = this.readClock();

        if (active && existing) {
          this.database
            .insert(notionTriggerEvents)
            .values({
              pageId,
              status,
              editedAt,
              taskId,
              outcome: "rejected_active",
              createdAt: now,
            })
            .run();

          return { outcome: "rejected_active", task: existing };
        }

        if (!existing) {
          this.database
            .insert(tasks)
            .values({
              id: taskId,
              source: "notion",
              sourceId: pageId,
              externalId: input.externalId ?? null,
              title: input.title,
              summary: input.summary ?? null,
              description: input.description,
              complexity: input.complexity,
              taskTypes: input.taskTypes,
              state: "received",
              version: 1,
              createdAt: now,
              updatedAt: now,
            })
            .run();
          this.insertTransition(taskId, 1, "task.created", null, "received", null, null);
        } else {
          this.database
            .update(tasks)
            .set({
              title: input.title,
              externalId: input.externalId ?? null,
              summary: input.summary ?? null,
              description: input.description,
              complexity: input.complexity,
              taskTypes: input.taskTypes,
              updatedAt: now,
            })
            .where(eq(tasks.id, taskId))
            .run();
          this.database
            .delete(pullRequests)
            .where(and(eq(pullRequests.taskId, taskId), eq(pullRequests.kind, "reference")))
            .run();
        }

        for (const reference of input.pullRequests ?? []) {
          this.database
            .insert(pullRequests)
            .values({
              taskId,
              attemptId: null,
              kind: "reference",
              repository: reference.repository,
              branch: reference.branch,
              url: reference.url,
              createdAt: now,
            })
            .run();
        }

        const before = this.requireTask(taskId);
        const softwareRepair = status === "QA Failed";

        if (softwareRepair && ["L", "XL"].includes(before.complexity)) {
          if (before.state !== "qa_failed") {
            const version = before.version + 1;
            this.updateTask(taskId, "qa_failed", version);
            this.insertTransition(
              taskId,
              version,
              "notion.qa_failed",
              before.state,
              "qa_failed",
              null,
              null,
            );
          }

          this.database
            .insert(notionTriggerEvents)
            .values({
              pageId,
              status,
              editedAt,
              taskId,
              outcome: "accepted",
              createdAt: now,
            })
            .run();

          return { outcome: "accepted", task: this.requireTask(taskId) };
        }

        const queueEntryId = this.createId();
        const version = before.version + 1;
        const workType = softwareRepair ? "software" : "qa";
        const nextState = softwareRepair ? "software_queued" : "qa_queued";
        this.database
          .insert(queueEntries)
          .values({
            id: queueEntryId,
            taskId,
            workType,
            status: "queued",
            createdAt: now,
            notionTriggerStatus: softwareRepair ? null : status,
          })
          .run();
        this.updateTask(taskId, nextState, version);
        this.insertTransition(
          taskId,
          version,
          softwareRepair
            ? "notion.qa_failed"
            : status === "In QA"
              ? "notion.in_qa"
              : "notion.prepped",
          before.state,
          nextState,
          queueEntryId,
          null,
        );
        this.database
          .insert(notionTriggerEvents)
          .values({
            pageId,
            status,
            editedAt,
            taskId,
            outcome: "accepted",
            createdAt: now,
          })
          .run();

        return { outcome: "accepted", task: this.requireTask(taskId) };
      },
      { behavior: "immediate" },
    );
  }

  getNotionPollWatermark(): string | undefined {
    return this.database
      .select({ watermarkAt: notionPollState.watermarkAt })
      .from(notionPollState)
      .get()?.watermarkAt;
  }

  hasNotionObservation(pageId: string, status: NotionTriggerStatus, editedAt: string): boolean {
    return (
      this.database
        .select({ id: notionTriggerEvents.id })
        .from(notionTriggerEvents)
        .where(
          and(
            eq(notionTriggerEvents.pageId, pageId),
            eq(notionTriggerEvents.status, status),
            eq(notionTriggerEvents.editedAt, editedAt),
          ),
        )
        .get() !== undefined
    );
  }

  initializeNotionPolling(watermarkAt: string): boolean {
    return this.database.transaction(
      () => {
        if (this.getNotionPollWatermark()) {
          return false;
        }

        this.database.insert(notionPollState).values({ singleton: 1, watermarkAt }).run();

        return true;
      },
      { behavior: "immediate" },
    );
  }

  advanceNotionPollWatermark(expected: string, watermarkAt: string): boolean {
    return (
      this.database
        .update(notionPollState)
        .set({ watermarkAt })
        .where(and(eq(notionPollState.singleton, 1), eq(notionPollState.watermarkAt, expected)))
        .run().changes === 1
    );
  }

  rejectNotionSnapshot(pageId: string, status: NotionTriggerStatus, editedAt: string): void {
    this.insertNotionObservation(pageId, status, editedAt, "rejected_snapshot", this.readClock());
  }

  private insertNotionObservation(
    pageId: string,
    status: NotionTriggerStatus,
    editedAt: string,
    outcome: "baseline" | "rejected_snapshot",
    createdAt: string,
  ): void {
    this.database
      .insert(notionTriggerEvents)
      .values({
        pageId,
        status,
        editedAt,
        taskId: null,
        outcome,
        createdAt,
      })
      .onConflictDoNothing()
      .run();
  }

  handleEvent(taskId: string, expectedVersion: number, event: StoreEvent): TaskUpdateResult {
    return this.database.transaction(() => this.applyEvent(taskId, expectedVersion, event));
  }

  retrySoftware(taskId: string): TaskUpdateResult {
    return this.database.transaction(
      () => {
        const task = this.getTask(taskId);

        if (!task) {
          return { accepted: false, reason: "task_not_found" };
        }

        if (isQaOnlyTaskSource(task.source) || task.state !== "blocked") {
          return { accepted: false, reason: "invalid_transition" };
        }

        const queueEntryId = this.createId();
        this.database
          .insert(queueEntries)
          .values({
            id: queueEntryId,
            taskId,
            workType: "software",
            status: "queued",
            createdAt: this.readClock(),
          })
          .run();

        const retried = this.applyEvent(taskId, task.version, {
          type: "software.queued",
          queueEntryId,
        });

        if (!retried.accepted) {
          throw new Error(`Software retry transition was rejected: ${retried.reason}`);
        }

        return retried;
      },
      { behavior: "immediate" },
    );
  }

  canRetryQa(taskId: string): boolean {
    return this.qaRetryTrigger(taskId) !== null;
  }

  /** Replay the last attempt's admission, including its local/staging selection.
   * Do not synthesize a Notion edit or refresh task inputs from a different trigger. */
  retryQa(taskId: string, expectedVersion: number): TaskUpdateResult {
    return this.database.transaction(
      (): TaskUpdateResult => {
        const task = this.getTask(taskId);

        if (!task) {
          return { accepted: false, reason: "task_not_found" };
        }

        if (task.version !== expectedVersion) {
          return { accepted: false, reason: "version_mismatch" };
        }

        const trigger = this.qaRetryTrigger(taskId);

        if (!trigger) {
          return { accepted: false, reason: "invalid_transition" };
        }

        const queueEntryId = this.createId();
        this.database
          .insert(queueEntries)
          .values({
            id: queueEntryId,
            taskId,
            workType: "qa",
            status: "queued",
            createdAt: this.readClock(),
            notionTriggerStatus: trigger.notionTriggerStatus,
          })
          .run();
        const version = task.version + 1;
        this.updateTask(taskId, "qa_queued", version);
        this.insertTransition(
          taskId,
          version,
          "qa.retried",
          task.state,
          "qa_queued",
          queueEntryId,
          null,
        );

        return { accepted: true, task: this.requireTask(taskId) };
      },
      { behavior: "immediate" },
    );
  }

  private qaRetryTrigger(
    taskId: string,
  ): { notionTriggerStatus: NotionQaTriggerStatus | null } | null {
    const task = this.getTask(taskId);

    if (
      !task ||
      task.activeAttempt ||
      task.queueEntry ||
      !["blocked", "qa_failed", "qa_passed"].includes(task.state)
    ) {
      return null;
    }

    const latest = this.database
      .select({
        id: attempts.id,
        workType: attempts.workType,
        notionTriggerStatus: queueEntries.notionTriggerStatus,
      })
      .from(attempts)
      .innerJoin(queueEntries, eq(queueEntries.id, attempts.queueEntryId))
      .where(eq(attempts.taskId, taskId))
      .orderBy(desc(attempts.startedAt), desc(sql`${attempts}.rowid`))
      .get();

    if (
      !latest ||
      latest.workType !== "qa" ||
      (task.source === "notion" && latest.notionTriggerStatus === null)
    ) {
      return null;
    }

    const held = this.database
      .select({ id: qaSessionLeases.id })
      .from(qaSessionLeases)
      .innerJoin(attempts, eq(attempts.id, qaSessionLeases.taskAttemptId))
      .where(
        and(
          eq(attempts.taskId, taskId),
          inArray(qaSessionLeases.status, ["reserved", "running", "blocked"]),
        ),
      )
      .get();

    const quarantined = this.database
      .select({ id: workOrders.attemptId })
      .from(workOrders)
      .innerJoin(attempts, eq(attempts.id, workOrders.attemptId))
      .where(and(eq(attempts.taskId, taskId), eq(workOrders.status, "quarantined")))
      .get();

    return held || quarantined ? null : { notionTriggerStatus: latest.notionTriggerStatus };
  }

  finishSoftwareAttempt(
    taskId: string,
    attemptId: string,
    result: SoftwareAttemptResult,
  ): TaskUpdateResult {
    return this.database.transaction(
      () => {
        const task = this.getTask(taskId);

        if (!task) {
          return { accepted: false, reason: "task_not_found" };
        }

        if (this.isQuarantinedWorkOrder(attemptId)) {
          return { accepted: false, reason: "attempt_quarantined" };
        }

        const digest = digestAttemptResult(result);

        const event: StoreEvent =
          result.outcome === "prepped"
            ? { type: "software.prepped", attemptId }
            : { type: "software.failed", attemptId };

        const transition = this.applyEvent(taskId, task.version, event);

        if (!transition.accepted) {
          return this.replayAttemptResult(task, attemptId, "software", digest) ?? transition;
        }

        this.database
          .update(attempts)
          .set({ resultDigest: digest })
          .where(and(eq(attempts.id, attemptId), eq(attempts.taskId, taskId)))
          .run();

        if (result.outcome === "failed") {
          return transition;
        }

        if (result.publications.length === 0) {
          throw new Error("A prepped software attempt requires at least one publication");
        }

        for (const publication of result.publications) {
          this.saveSoftwarePublication(taskId, attemptId, publication);
        }

        const updatedTask = this.getTask(taskId);

        if (!updatedTask) {
          throw new Error(`Task ${taskId} disappeared while recording its pull request`);
        }

        this.enqueueNotionStatus(updatedTask, "Prepped");

        return { accepted: true, task: updatedTask };
      },
      { behavior: "immediate" },
    );
  }

  recordSoftwarePublication(
    taskId: string,
    attemptId: string,
    publication: {
      readonly repository: (typeof pullRequests.$inferInsert)["repository"];
      readonly branch: string;
      readonly url: string;
    },
  ): boolean {
    return this.database.transaction(() => {
      if (this.isQuarantinedWorkOrder(attemptId)) {
        return false;
      }

      const attempt = this.database
        .select({ id: attempts.id })
        .from(attempts)
        .where(
          and(
            eq(attempts.id, attemptId),
            eq(attempts.taskId, taskId),
            eq(attempts.workType, "software"),
            eq(attempts.status, "running"),
          ),
        )
        .get();

      if (!attempt) {
        return false;
      }

      this.saveSoftwarePublication(taskId, attemptId, publication);

      return true;
    });
  }

  finishQaAttempt(taskId: string, attemptId: string, result: QaAttemptResult): TaskUpdateResult {
    return this.database.transaction(
      () => {
        const task = this.getTask(taskId);

        if (!task) {
          return { accepted: false, reason: "task_not_found" };
        }

        if (this.isQuarantinedWorkOrder(attemptId)) {
          return { accepted: false, reason: "attempt_quarantined" };
        }

        const digest = digestAttemptResult(result);

        const event: StoreEvent =
          result.outcome === "passed"
            ? { type: "qa.passed", attemptId }
            : result.outcome === "failed"
              ? { type: "qa.failed", attemptId }
              : { type: "qa.blocked", attemptId };

        const transition = this.applyEvent(taskId, task.version, event);

        if (!transition.accepted) {
          return this.replayAttemptResult(task, attemptId, "qa", digest) ?? transition;
        }

        this.database
          .update(attempts)
          .set({ resultDigest: digest })
          .where(and(eq(attempts.id, attemptId), eq(attempts.taskId, taskId)))
          .run();
        this.database
          .insert(qaReports)
          .values({
            attemptId,
            taskId,
            report: result,
            createdAt: this.readClock(),
          })
          .run();

        if (result.outcome !== "blocked") {
          const trigger = this.database
            .select({ status: queueEntries.notionTriggerStatus })
            .from(attempts)
            .innerJoin(queueEntries, eq(attempts.queueEntryId, queueEntries.id))
            .where(
              and(
                eq(attempts.id, attemptId),
                eq(attempts.taskId, taskId),
                eq(attempts.workType, "qa"),
              ),
            )
            .get();

          if (!trigger) {
            throw new Error(`QA attempt ${attemptId} has no queue entry`);
          }

          this.enqueueNotionStatus(
            transition.task,
            result.outcome === "failed"
              ? "QA Failed"
              : trigger.status === "In QA"
                ? "QA Passed"
                : "In review",
          );
        }

        return transition;
      },
      { behavior: "immediate" },
    );
  }

  private replayAttemptResult(
    task: Task,
    attemptId: string,
    workType: WorkType,
    digest: string,
  ): TaskUpdateResult | null {
    const attempt = this.database
      .select({ id: attempts.id })
      .from(attempts)
      .where(
        and(
          eq(attempts.id, attemptId),
          eq(attempts.taskId, task.id),
          eq(attempts.workType, workType),
          ne(attempts.status, "running"),
          eq(attempts.resultDigest, digest),
        ),
      )
      .get();

    return attempt ? { accepted: true, task, replayed: true } : null;
  }

  failAttempt(taskId: string, attemptId: string, workType: WorkType): TaskUpdateResult {
    return this.database.transaction(() =>
      this.failAttemptInTransaction(taskId, attemptId, workType),
    );
  }

  /** Quarantine fences execution; a cold boot that never fetched work also blocks its task. */
  blockUnacknowledgedQaAttempt(workerId: string, generation: number, leaseId: string): boolean {
    return this.database.transaction(
      () => {
        const attempt = this.database
          .select({ id: attempts.id, taskId: attempts.taskId })
          .from(attempts)
          .innerJoin(qaSessionLeases, eq(qaSessionLeases.taskAttemptId, attempts.id))
          .innerJoin(reusableWorkers, eq(reusableWorkers.qaSessionLeaseId, qaSessionLeases.id))
          .innerJoin(workOrders, eq(workOrders.attemptId, attempts.id))
          .where(
            and(
              eq(reusableWorkers.workerId, workerId),
              eq(reusableWorkers.generation, generation),
              eq(reusableWorkers.state, "quarantined"),
              isNull(reusableWorkers.bootId),
              isNull(reusableWorkers.attemptId),
              eq(qaSessionLeases.id, leaseId),
              eq(qaSessionLeases.workerId, workerId),
              eq(qaSessionLeases.generation, generation),
              eq(qaSessionLeases.kind, "structured-qa"),
              eq(qaSessionLeases.status, "blocked"),
              eq(qaSessionLeases.fetched, false),
              eq(qaSessionLeases.warmBoot, false),
              eq(workOrders.status, "quarantined"),
              eq(attempts.workType, "qa"),
              eq(attempts.status, "running"),
            ),
          )
          .get();

        if (!attempt) {
          return false;
        }

        return this.failAttemptInTransaction(attempt.taskId, attempt.id, "qa").accepted;
      },
      { behavior: "immediate" },
    );
  }

  retirePreAuthAttempts(): void {
    this.database.transaction(
      () => {
        // Migration 014 assigns this unusable digest to attempts launched before authentication.
        const legacy = this.database
          .select({ id: attempts.id, taskId: attempts.taskId, workType: attempts.workType })
          .from(attempts)
          .where(and(eq(attempts.status, "running"), eq(attempts.credentialDigest, "0".repeat(64))))
          .orderBy(asc(attempts.taskId), asc(attempts.id))
          .all();

        for (const attempt of legacy) {
          const result = this.failAttemptInTransaction(
            attempt.taskId,
            attempt.id,
            attempt.workType,
          );

          if (!result.accepted) {
            throw new Error(`Could not retire pre-auth attempt ${attempt.id}: ${result.reason}`);
          }
        }
      },
      { behavior: "immediate" },
    );
  }

  private failAttemptInTransaction(
    taskId: string,
    attemptId: string,
    workType: WorkType,
  ): TaskUpdateResult {
    const task = this.getTask(taskId);

    if (!task) {
      return { accepted: false, reason: "task_not_found" };
    }

    const event: StoreEvent =
      workType === "software"
        ? { type: "software.failed", attemptId }
        : { type: "qa.blocked", attemptId };

    return this.applyEvent(taskId, task.version, event);
  }

  claimNext(workType?: WorkType): QueueClaim | null {
    return this.database.transaction(() => this.claimNextInTransaction(workType), {
      behavior: "immediate",
    });
  }

  private claimNextInTransaction(workType?: WorkType): QueueClaim | null {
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
        notionTriggerStatus: queueEntries.notionTriggerStatus,
        taskVersion: tasks.version,
      })
      .from(queueEntries)
      .innerJoin(tasks, eq(tasks.id, queueEntries.taskId))
      .where(
        workType
          ? and(eq(queueEntries.status, "queued"), eq(queueEntries.workType, workType))
          : eq(queueEntries.status, "queued"),
      )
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
  }

  reserveNextWorkOrder(
    attemptId: string,
    credentialDigest: string,
    workType?: WorkType,
  ): LaunchRequest | null {
    return this.database.transaction(
      () => this.reserveNextWorkOrderInTransaction(attemptId, credentialDigest, workType),
      { behavior: "immediate" },
    );
  }

  private reserveNextWorkOrderInTransaction(
    attemptId: string,
    credentialDigest: string,
    workType?: WorkType,
    targetMetadata?: Pick<LaunchRequest, "softwareBranch" | "softwareBranchHeads">,
  ): LaunchRequest | null {
    const claim = this.claimNextInTransaction(workType);

    if (!claim) {
      return null;
    }

    const task = this.getTask(claim.taskId);

    if (!task) {
      throw new Error("Claimed task disappeared during work-order reservation");
    }

    const snapshot: LaunchRequest = {
      claim,
      attemptId,
      task,
      qaReport:
        claim.workType === "software" ? (this.getLatestQaReport(task.id)?.report ?? null) : null,
      qaEvidence: this.getLatestQaEvidenceLink(task.id),
      ...targetMetadata,
    };

    const started = this.startClaimInTransaction(
      claim.id,
      claim.claimId,
      attemptId,
      claim.taskVersion,
      credentialDigest,
    );

    if (!started.accepted) {
      throw new Error(`Work-order reservation rejected: ${started.reason}`);
    }

    this.database
      .insert(workOrders)
      .values({
        attemptId,
        taskId: task.id,
        snapshotJson: JSON.stringify(snapshot),
        status: "reserved",
        reservedAt: this.readClock(),
      })
      .run();

    return snapshot;
  }

  reserveNextCloudWorkOrder(
    attemptId: string,
    credentialDigest: string,
    environmentId: string,
    prepared?: {
      readonly queueEntryId: string;
      readonly taskVersion: number;
      readonly target: SoftwareTarget;
      readonly softwareBranchHeads?: LaunchRequest["softwareBranchHeads"];
      readonly backend?: CodexCloudAttempt["backend"];
    },
  ): LaunchRequest | null {
    if (!environmentId.trim()) {
      throw new Error("Codex Cloud environment ID is required");
    }

    return this.database.transaction(
      () => {
        // Software runs in Codex Cloud, independent of the QA worker slot, so it
        // takes the oldest queued software entry rather than waiting behind QA.
        const next = this.getQueuedEntries().find((entry) => entry.workType === "software");

        if (
          prepared &&
          (next?.id !== prepared.queueEntryId ||
            this.getTask(next.taskId)?.version !== prepared.taskVersion)
        ) {
          return null;
        }

        if (!next) {
          return null;
        }

        const task = this.getTask(next.taskId);

        if (!task) {
          throw new Error("Cloud queue task disappeared");
        }

        const target = softwareTarget({
          task,
        });

        const snapshot = this.reserveNextWorkOrderInTransaction(
          attemptId,
          credentialDigest,
          "software",
          { softwareBranch: target.branch, softwareBranchHeads: prepared?.softwareBranchHeads },
        );

        if (!snapshot) {
          return null;
        }

        const reservedTarget = softwareTarget(snapshot);

        if (JSON.stringify(target) !== JSON.stringify(reservedTarget)) {
          throw new Error("Cloud queue target changed during reservation");
        }

        if (
          prepared &&
          (snapshot.task.version !== prepared.taskVersion ||
            JSON.stringify(target) !== JSON.stringify(prepared.target))
        ) {
          throw new Error("Cloud target changed during preflight");
        }

        const heads = prepared?.softwareBranchHeads;

        if (
          !heads ||
          heads.some(
            (head, index) =>
              head.branch !== softwareRepositoryTarget(target, head.repository).branch ||
              !pullRequestUrlMatchesRepository(head.repository, head.url) ||
              !/^[0-9a-f]{40}$/u.test(head.headSha) ||
              heads.findIndex((other) => other.repository === head.repository) !== index,
          )
        ) {
          throw new Error("Cloud stable branch requires independently observed prior PR heads");
        }

        const snapshotJson = this.database
          .select({ snapshotJson: workOrders.snapshotJson })
          .from(workOrders)
          .where(eq(workOrders.attemptId, attemptId))
          .get()?.snapshotJson;

        if (!snapshotJson) {
          throw new Error("Reserved cloud work order has no snapshot");
        }

        this.database
          .insert(codexCloudAttempts)
          .values({
            attemptId,
            taskId: snapshot.task.id,
            environmentId,
            backend: prepared?.backend ?? "legacy",
            // This UNIQUE column remains an attempt discriminator. Actual targets
            // live in immutable snapshot metadata, including stable new-task branches.
            branch: `factory/codex-${attemptId}`,
            snapshotDigest: createHash("sha256").update(snapshotJson).digest("hex"),
            status: "submitting",
            createdAt: this.readClock(),
          })
          .run();

        return snapshot;
      },
      { behavior: "immediate" },
    );
  }

  getCloudAttempt(attemptId: string): CodexCloudAttempt | null {
    return (
      this.database
        .select()
        .from(codexCloudAttempts)
        .where(eq(codexCloudAttempts.attemptId, attemptId))
        .get() ?? null
    );
  }

  getPendingCloudAttempts(): readonly CodexCloudAttempt[] {
    return this.database
      .select({
        attemptId: codexCloudAttempts.attemptId,
        taskId: codexCloudAttempts.taskId,
        environmentId: codexCloudAttempts.environmentId,
        branch: codexCloudAttempts.branch,
        snapshotDigest: codexCloudAttempts.snapshotDigest,
        status: codexCloudAttempts.status,
        cloudTaskId: codexCloudAttempts.cloudTaskId,
        cloudTaskUrl: codexCloudAttempts.cloudTaskUrl,
        backend: codexCloudAttempts.backend,
        cloudTurnId: codexCloudAttempts.cloudTurnId,
        authActor: codexCloudAttempts.authActor,
        environmentCorroborated: codexCloudAttempts.environmentCorroborated,
        createdAt: codexCloudAttempts.createdAt,
        submittedAt: codexCloudAttempts.submittedAt,
        publicationDeadlineAt: codexCloudAttempts.publicationDeadlineAt,
        publicationNextReadAt: codexCloudAttempts.publicationNextReadAt,
        quarantineReason: codexCloudAttempts.quarantineReason,
      })
      .from(codexCloudAttempts)
      .innerJoin(attempts, eq(attempts.id, codexCloudAttempts.attemptId))
      .where(
        and(
          inArray(codexCloudAttempts.status, ["submitting", "submitted"]),
          eq(attempts.status, "running"),
        ),
      )
      .orderBy(asc(codexCloudAttempts.createdAt), asc(codexCloudAttempts.attemptId))
      .all();
  }

  getCloudSnapshot(attemptId: string): LaunchRequest | null {
    const row = this.database
      .select({
        snapshot: workOrders.snapshotJson,
        branch: codexCloudAttempts.branch,
        digest: codexCloudAttempts.snapshotDigest,
        orderStatus: workOrders.status,
      })
      .from(codexCloudAttempts)
      .innerJoin(workOrders, eq(workOrders.attemptId, codexCloudAttempts.attemptId))
      .where(eq(codexCloudAttempts.attemptId, attemptId))
      .get();

    if (
      !row ||
      row.orderStatus !== "reserved" ||
      createHash("sha256").update(row.snapshot).digest("hex") !== row.digest
    ) {
      return null;
    }

    const snapshot = v.parse(WORKER_LAUNCH_REQUEST_SCHEMA, JSON.parse(row.snapshot));

    if (
      snapshot.qaRepairHeads !== undefined ||
      (snapshot.softwareBranch
        ? !snapshot.softwareBranchHeads
        : row.branch !== `factory/codex-${attemptId}` || snapshot.softwareBranchHeads !== undefined)
    ) {
      // Never retarget a reserved original-PR repair attempt. It requires explicit
      // recovery, as do unshipped stable snapshots without observed heads.
      // Shipped UUID snapshots retain their originally reserved branch.
      return null;
    }

    return snapshot;
  }

  recordCloudSubmission(
    attemptId: string,
    cloudTaskId: string,
    cloudTaskUrl: string,
    modern?: { readonly turnId: string; readonly authActor?: string },
  ): boolean {
    return (
      this.database
        .update(codexCloudAttempts)
        .set({
          status: "submitted",
          cloudTaskId,
          cloudTaskUrl,
          cloudTurnId: modern?.turnId ?? null,
          authActor: modern?.authActor ?? null,
          submittedAt: this.readClock(),
        })
        .where(
          and(
            eq(codexCloudAttempts.attemptId, attemptId),
            eq(codexCloudAttempts.status, "submitting"),
            eq(codexCloudAttempts.backend, modern ? "codex-new-cloud" : "legacy"),
            sql`EXISTS (SELECT 1 FROM work_orders WHERE work_orders.attempt_id = ${attemptId} AND work_orders.status = 'reserved')`,
          ),
        )
        .run().changes === 1
    );
  }

  recordCloudEnvironmentCorroboration(attemptId: string): boolean {
    return (
      this.database
        .update(codexCloudAttempts)
        .set({ environmentCorroborated: true })
        .where(
          and(
            eq(codexCloudAttempts.attemptId, attemptId),
            eq(codexCloudAttempts.backend, "codex-new-cloud"),
            eq(codexCloudAttempts.status, "submitted"),
            sql`EXISTS (SELECT 1 FROM work_orders WHERE work_orders.attempt_id = ${attemptId} AND work_orders.status = 'reserved')`,
          ),
        )
        .run().changes === 1
    );
  }

  cloudPublicationObservationDue(attemptId: string): boolean {
    return this.database.transaction(
      () => {
        const cloud = this.getCloudAttempt(attemptId);
        const now = Date.parse(this.readClock());

        if (cloud?.status !== "submitted" || this.expireCloudPublicationObservation(cloud, now)) {
          return false;
        }

        if (!cloud.publicationDeadlineAt) {
          return true;
        }

        if (cloud.publicationNextReadAt && now < Date.parse(cloud.publicationNextReadAt)) {
          return false;
        }

        // Persist the next read before releasing SQLite ownership, so another
        // coordinator/restart cannot turn the one-second runner into GH bursts.
        this.database
          .update(codexCloudAttempts)
          .set({
            publicationNextReadAt: new Date(now + CLOUD_PUBLICATION_CADENCE_MS).toISOString(),
          })
          .where(eq(codexCloudAttempts.attemptId, attemptId))
          .run();

        return true;
      },
      { behavior: "immediate" },
    );
  }

  recordCloudPublicationAbsence(attemptId: string): void {
    const now = Date.parse(this.readClock());

    // Only a successful external read of zero publications starts grace.
    // Repeated absence cannot slide the persisted deadline forward.
    this.database
      .update(codexCloudAttempts)
      .set({
        publicationDeadlineAt: new Date(now + CLOUD_PUBLICATION_WINDOW_MS).toISOString(),
        publicationNextReadAt: new Date(now + CLOUD_PUBLICATION_CADENCE_MS).toISOString(),
      })
      .where(
        and(
          eq(codexCloudAttempts.attemptId, attemptId),
          eq(codexCloudAttempts.status, "submitted"),
          isNull(codexCloudAttempts.publicationDeadlineAt),
          sql`EXISTS (SELECT 1 FROM work_orders WHERE work_orders.attempt_id = ${attemptId} AND work_orders.status = 'reserved')`,
        ),
      )
      .run();
  }

  private expireCloudPublicationObservation(cloud: CodexCloudAttempt, now: number): boolean {
    if (!cloud.publicationDeadlineAt || now < Date.parse(cloud.publicationDeadlineAt)) {
      return false;
    }

    this.quarantineCloudAttempt(cloud.attemptId, "publication_observation_expired");

    return true;
  }

  quarantineCloudAttempt(attemptId: string, reason = "external_outcome_ambiguous"): boolean {
    return this.database.transaction(
      () => {
        const updated = this.database
          .update(codexCloudAttempts)
          .set({ status: "quarantined", quarantineReason: reason })
          .where(
            and(
              eq(codexCloudAttempts.attemptId, attemptId),
              inArray(codexCloudAttempts.status, ["submitting", "submitted"]),
            ),
          )
          .run();

        if (updated.changes === 1) {
          this.quarantineWorkOrder(attemptId);
        }

        return updated.changes === 1;
      },
      { behavior: "immediate" },
    );
  }

  finishVerifiedCloudSoftwareAttempt(
    attemptId: string,
    publications: Extract<SoftwareAttemptResult, { outcome: "prepped" }>["publications"],
  ): TaskUpdateResult {
    return this.database.transaction(
      () => {
        const cloud = this.getCloudAttempt(attemptId);
        const snapshot = this.getCloudSnapshot(attemptId);
        const task = cloud ? this.getTask(cloud.taskId) : null;

        if (
          cloud?.status !== "submitted" ||
          (cloud.backend === "codex-new-cloud" &&
            (!cloud.environmentCorroborated || !cloud.cloudTurnId)) ||
          !snapshot ||
          task?.version !== snapshot.task.version + 1 ||
          task?.activeAttempt?.id !== attemptId ||
          this.expireCloudPublicationObservation(cloud, Date.parse(this.readClock())) ||
          publications.length === 0 ||
          publications.some(
            (publication) =>
              publication.branch !==
              (snapshot.softwareBranch
                ? softwareRepositoryTarget(softwareTarget(snapshot), publication.repository).branch
                : cloud.branch),
          )
        ) {
          return { accepted: false, reason: "attempt_quarantined" };
        }

        return this.finishSoftwareAttempt(cloud.taskId, attemptId, {
          outcome: "prepped",
          publications,
        });
      },
      { behavior: "immediate" },
    );
  }

  registerReusableWorker(workerId: string, instanceId: string): boolean {
    requireReusableWorkerId(workerId);

    if (!instanceId) {
      throw new Error("A reusable worker needs an instance ID");
    }

    const inserted = this.database
      .insert(reusableWorkers)
      .values({
        workerId,
        instanceId,
        state: "stopped",
        generation: 0,
        attemptId: null,
        bootId: null,
        lastBootId: null,
        bootstrapVersion: null,
        clearedVersion: null,
        updatedAt: this.readClock(),
      })
      .onConflictDoNothing()
      .run();

    return inserted.changes === 1;
  }

  getReusableWorker(workerId: string): ReusableWorker | null {
    return (
      this.database
        .select({
          workerId: reusableWorkers.workerId,
          instanceId: reusableWorkers.instanceId,
          state: reusableWorkers.state,
          generation: reusableWorkers.generation,
          attemptId: reusableWorkers.attemptId,
          bootId: reusableWorkers.bootId,
          lastBootId: reusableWorkers.lastBootId,
          bootstrapVersion: reusableWorkers.bootstrapVersion,
          clearedVersion: reusableWorkers.clearedVersion,
          updatedAt: reusableWorkers.updatedAt,
        })
        .from(reusableWorkers)
        .where(eq(reusableWorkers.workerId, workerId))
        .get() ?? null
    );
  }

  reserveNextReusableWorkOrder(
    workerId: string,
    attemptId: string,
    credentialDigest: string,
  ): ReservedReusableWorkOrder | null {
    return this.reserveReusableWorkOrder(workerId, attemptId, credentialDigest);
  }

  reserveNextQaReusableWorkOrder(
    workerId: string,
    attemptId: string,
    credentialDigest: string,
  ): ReservedReusableWorkOrder | null {
    return this.reserveReusableWorkOrder(workerId, attemptId, credentialDigest, "qa");
  }

  private reserveReusableWorkOrder(
    workerId: string,
    attemptId: string,
    credentialDigest: string,
    workType?: WorkType,
  ): ReservedReusableWorkOrder | null {
    return this.database.transaction(
      (): ReservedReusableWorkOrder | null => {
        const worker = this.getReusableWorker(workerId);

        if (worker?.state !== "stopped") {
          return null;
        }

        const workOrder = this.reserveNextWorkOrderInTransaction(
          attemptId,
          credentialDigest,
          workType,
        );

        if (!workOrder) {
          return null;
        }

        const updated = this.database
          .update(reusableWorkers)
          .set({
            state: "starting",
            generation: worker.generation + 1,
            attemptId,
            bootstrapVersion: null,
            updatedAt: this.readClock(),
          })
          .where(and(eq(reusableWorkers.workerId, workerId), eq(reusableWorkers.state, "stopped")))
          .run();

        if (updated.changes !== 1) {
          throw new Error("Stopped worker could not be reserved with its work order");
        }

        const lease = this.getReusableWorker(workerId);

        if (!lease) {
          throw new Error("Reserved worker disappeared");
        }

        return { workOrder, lease };
      },
      { behavior: "immediate" },
    );
  }

  recordReusableWorkerBootstrapVersion(
    workerId: string,
    attemptId: string,
    generation: number,
    version: number,
  ): boolean {
    return this.database.transaction(
      () => {
        const worker = this.getReusableWorker(workerId);

        if (
          worker?.state !== "starting" ||
          worker.attemptId !== attemptId ||
          worker.generation !== generation ||
          worker.bootstrapVersion !== null ||
          !Number.isSafeInteger(version) ||
          version <= (worker.clearedVersion ?? 0)
        ) {
          return false;
        }

        const updated = this.database
          .update(reusableWorkers)
          .set({ bootstrapVersion: version, updatedAt: this.readClock() })
          .where(
            and(
              eq(reusableWorkers.workerId, workerId),
              eq(reusableWorkers.attemptId, attemptId),
              eq(reusableWorkers.generation, generation),
              eq(reusableWorkers.state, "starting"),
              isNull(reusableWorkers.bootstrapVersion),
            ),
          )
          .run();

        return updated.changes === 1;
      },
      { behavior: "immediate" },
    );
  }

  acknowledgeReusableWorkerBoot(
    workerId: string,
    attemptId: string,
    generation: number,
    bootId: string,
    observedBootstrapVersion?: number,
  ): boolean {
    return this.database.transaction(
      () => {
        const worker = this.getReusableWorker(workerId);

        if (
          !bootId ||
          worker?.attemptId !== attemptId ||
          worker.generation !== generation ||
          !["starting", "running", "stopping"].includes(worker.state)
        ) {
          return false;
        }

        if (this.isQuarantinedWorkOrder(attemptId)) {
          this.quarantineReusableWorkerInTransaction(workerId, attemptId, generation);

          return false;
        }

        if (
          worker.bootstrapVersion === null ||
          !Number.isSafeInteger(observedBootstrapVersion) ||
          worker.bootstrapVersion !== observedBootstrapVersion
        ) {
          this.quarantineReusableWorkerInTransaction(workerId, attemptId, generation);

          return false;
        }

        if (worker.bootId === bootId && worker.state !== "starting") {
          return true;
        }

        if (worker.state !== "starting" || worker.lastBootId === bootId) {
          this.quarantineReusableWorkerInTransaction(workerId, attemptId, generation);

          return false;
        }

        const updated = this.database
          .update(reusableWorkers)
          .set({ state: "running", bootId, updatedAt: this.readClock() })
          .where(
            and(
              eq(reusableWorkers.workerId, workerId),
              eq(reusableWorkers.attemptId, attemptId),
              eq(reusableWorkers.generation, generation),
              eq(reusableWorkers.state, "starting"),
            ),
          )
          .run();

        return updated.changes === 1;
      },
      { behavior: "immediate" },
    );
  }

  acknowledgeReusableWorkerCleanup(
    workerId: string,
    attemptId: string,
    generation: number,
    bootId: string,
  ): boolean {
    return this.database.transaction(
      () => {
        const worker = this.getReusableWorker(workerId);

        const attempt = this.database
          .select({ status: attempts.status, resultDigest: attempts.resultDigest })
          .from(attempts)
          .where(eq(attempts.id, attemptId))
          .get();

        if (
          worker?.state !== "running" ||
          worker.attemptId !== attemptId ||
          worker.generation !== generation ||
          !bootId ||
          worker.bootId !== bootId ||
          !attempt ||
          attempt.status === "running" ||
          !attempt.resultDigest
        ) {
          return false;
        }

        if (this.isQuarantinedWorkOrder(attemptId)) {
          this.quarantineReusableWorkerInTransaction(workerId, attemptId, generation);

          return false;
        }

        const updated = this.database
          .update(reusableWorkers)
          .set({ state: "stopping", updatedAt: this.readClock() })
          .where(
            and(
              eq(reusableWorkers.workerId, workerId),
              eq(reusableWorkers.attemptId, attemptId),
              eq(reusableWorkers.generation, generation),
              eq(reusableWorkers.bootId, bootId),
              eq(reusableWorkers.state, "running"),
            ),
          )
          .run();

        return updated.changes === 1;
      },
      { behavior: "immediate" },
    );
  }

  // The caller must independently observe this exact EC2 instance as stopped.
  // With a published mailbox, it must also replace the slot with an inactive
  // marker and pass that newer SSM version. Neither a callback nor timeout
  // proves that the host stopped or the old credential was cleared.
  confirmReusableWorkerStopped(
    workerId: string,
    attemptId: string,
    generation: number,
    observedInstanceId: string,
    clearedVersion?: number,
  ): boolean {
    return this.database.transaction(
      () => {
        const worker = this.getReusableWorker(workerId);

        if (
          worker?.state !== "stopping" ||
          worker.instanceId !== observedInstanceId ||
          worker.attemptId !== attemptId ||
          worker.generation !== generation ||
          !worker.bootId ||
          worker.bootstrapVersion === null ||
          !Number.isSafeInteger(clearedVersion) ||
          clearedVersion === undefined ||
          clearedVersion <= worker.bootstrapVersion
        ) {
          return false;
        }

        const updated = this.database
          .update(reusableWorkers)
          .set({
            state: "stopped",
            attemptId: null,
            bootId: null,
            lastBootId: worker.bootId,
            bootstrapVersion: null,
            clearedVersion: clearedVersion ?? worker.clearedVersion,
            updatedAt: this.readClock(),
          })
          .where(
            and(
              eq(reusableWorkers.workerId, workerId),
              eq(reusableWorkers.attemptId, attemptId),
              eq(reusableWorkers.generation, generation),
              eq(reusableWorkers.state, "stopping"),
            ),
          )
          .run();

        return updated.changes === 1;
      },
      { behavior: "immediate" },
    );
  }

  quarantineReusableWorker(workerId: string, attemptId: string, generation: number): boolean {
    return this.database.transaction(
      () => this.quarantineReusableWorkerInTransaction(workerId, attemptId, generation),
      { behavior: "immediate" },
    );
  }

  private quarantineReusableWorkerInTransaction(
    workerId: string,
    attemptId: string,
    generation: number,
  ): boolean {
    const updated = this.database
      .update(reusableWorkers)
      .set({ state: "quarantined", updatedAt: this.readClock() })
      .where(
        and(
          eq(reusableWorkers.workerId, workerId),
          eq(reusableWorkers.attemptId, attemptId),
          eq(reusableWorkers.generation, generation),
          inArray(reusableWorkers.state, ["starting", "running", "stopping"]),
        ),
      )
      .run();

    if (updated.changes === 1) {
      this.quarantineWorkOrder(attemptId, true);
    }

    return updated.changes === 1;
  }

  getSoftwarePublicationTarget(attemptId: string): SoftwareTarget | null {
    const row = this.database
      .select({ snapshotJson: workOrders.snapshotJson })
      .from(workOrders)
      .where(eq(workOrders.attemptId, attemptId))
      .get();

    return row
      ? softwareTarget(v.parse(WORKER_LAUNCH_REQUEST_SCHEMA, JSON.parse(row.snapshotJson)))
      : null;
  }

  getWorkOrder(attemptId: string, bearerToken: string): LaunchRequest | null {
    const order = this.database
      .select({
        snapshotJson: workOrders.snapshotJson,
        taskId: workOrders.taskId,
        status: workOrders.status,
        attemptStatus: attempts.status,
        workType: attempts.workType,
      })
      .from(workOrders)
      .innerJoin(attempts, eq(attempts.id, workOrders.attemptId))
      .where(eq(workOrders.attemptId, attemptId))
      .get();

    if (
      !order ||
      order.status !== "reserved" ||
      order.attemptStatus !== "running" ||
      !this.authenticateAttempt(order.taskId, attemptId, order.workType, bearerToken)
    ) {
      return null;
    }

    return v.parse(WORKER_LAUNCH_REQUEST_SCHEMA, JSON.parse(order.snapshotJson));
  }

  getWorkOrderStatus(attemptId: string): WorkOrderStatus | null {
    const order = this.database
      .select({
        status: workOrders.status,
        attemptStatus: attempts.status,
        quarantineReason: codexCloudAttempts.quarantineReason,
      })
      .from(workOrders)
      .innerJoin(attempts, eq(attempts.id, workOrders.attemptId))
      .leftJoin(codexCloudAttempts, eq(codexCloudAttempts.attemptId, workOrders.attemptId))
      .where(eq(workOrders.attemptId, attemptId))
      .get();

    if (!order) {
      return null;
    }

    const result: WorkOrderStatus = {
      attemptId,
      status: order.attemptStatus === "running" ? order.status : "completed",
    };

    return result.status === "quarantined" && order.quarantineReason
      ? { ...result, quarantineReason: order.quarantineReason }
      : result;
  }

  quarantineWorkOrder(attemptId: string, includeTerminal = false): boolean {
    const updated = this.database
      .update(workOrders)
      .set({ status: "quarantined", quarantinedAt: this.readClock() })
      .where(
        and(
          eq(workOrders.attemptId, attemptId),
          eq(workOrders.status, "reserved"),
          includeTerminal
            ? undefined
            : sql`EXISTS (SELECT 1 FROM attempts WHERE attempts.id = ${attemptId} AND attempts.status = 'running')`,
        ),
      )
      .run();

    return updated.changes === 1;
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
    credentialDigest: string,
  ): TaskUpdateResult {
    return this.database.transaction(
      () =>
        this.startClaimInTransaction(
          queueEntryId,
          claimId,
          attemptId,
          expectedVersion,
          credentialDigest,
        ),
      { behavior: "immediate" },
    );
  }

  private startClaimInTransaction(
    queueEntryId: string,
    claimId: string,
    attemptId: string,
    expectedVersion: number,
    credentialDigest: string,
  ): TaskUpdateResult {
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
        ? { type: "software.started", queueEntryId, attemptId, credentialDigest }
        : { type: "qa.started", queueEntryId, attemptId, credentialDigest };

    return this.applyEvent(entry.taskId, expectedVersion, event);
  }

  getTaskBySource(source: TaskSource, sourceId: string): Task | null {
    const row = this.database
      .select({ id: tasks.id })
      .from(tasks)
      .where(and(eq(tasks.source, source), eq(tasks.sourceId, sourceId)))
      .get();

    return row ? this.getTask(row.id) : null;
  }

  getTask(taskId: string): Task | null {
    const taskRow = this.database.select().from(tasks).where(eq(tasks.id, taskId)).get();

    if (!taskRow) {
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

    const taskPullRequests = this.database
      .select({
        repository: pullRequests.repository,
        branch: pullRequests.branch,
        url: pullRequests.url,
        published: sql<boolean>`${pullRequests.kind} = 'publication'`.mapWith(Boolean),
      })
      .from(pullRequests)
      .where(eq(pullRequests.taskId, taskId))
      .orderBy(asc(pullRequests.repository), desc(pullRequests.kind), asc(pullRequests.id))
      .all();

    return {
      id: taskRow.id,
      source: taskRow.source,
      sourceId: taskRow.sourceId,
      externalId: taskRow.externalId,
      title: taskRow.title,
      summary: taskRow.summary,
      description: taskRow.description,
      complexity: taskRow.complexity,
      taskTypes: taskRow.taskTypes,
      pullRequests: taskPullRequests,
      state: taskRow.state,
      version: taskRow.version,
      queueEntry: queueEntry ? { id: queueEntry.id, workType: queueEntry.workType } : null,
      activeAttempt: activeAttempt
        ? {
            id: activeAttempt.id,
            workType: activeAttempt.workType,
            queueEntryId: activeAttempt.queueEntryId,
          }
        : null,
      createdAt: taskRow.createdAt,
      updatedAt: taskRow.updatedAt,
    };
  }

  private saveSoftwarePublication(
    taskId: string,
    attemptId: string,
    publication: {
      readonly repository: (typeof pullRequests.$inferInsert)["repository"];
      readonly branch: string;
      readonly url: string;
    },
  ): void {
    const now = this.readClock();

    const existing = this.database
      .select({ id: pullRequests.id })
      .from(pullRequests)
      .where(
        and(
          eq(pullRequests.taskId, taskId),
          eq(pullRequests.repository, publication.repository),
          eq(pullRequests.kind, "publication"),
        ),
      )
      .get();

    if (existing) {
      this.database
        .update(pullRequests)
        .set({
          attemptId,
          branch: publication.branch,
          url: publication.url,
          createdAt: now,
        })
        .where(eq(pullRequests.id, existing.id))
        .run();

      return;
    }

    this.database
      .insert(pullRequests)
      .values({
        taskId,
        attemptId,
        kind: "publication",
        repository: publication.repository,
        branch: publication.branch,
        url: publication.url,
        createdAt: now,
      })
      .run();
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
      .select({
        id: attempts.id,
        taskId: attempts.taskId,
        queueEntryId: attempts.queueEntryId,
        workType: attempts.workType,
        status: attempts.status,
        startedAt: attempts.startedAt,
        finishedAt: attempts.finishedAt,
      })
      .from(attempts)
      .where(eq(attempts.taskId, taskId))
      .orderBy(asc(attempts.startedAt), asc(attempts.id))
      .all();
  }

  authenticateAttempt(
    taskId: string,
    attemptId: string,
    workType: WorkType,
    credential: string,
  ): boolean {
    const attempt = this.database
      .select({ credentialDigest: attempts.credentialDigest })
      .from(attempts)
      .where(
        and(
          eq(attempts.id, attemptId),
          eq(attempts.taskId, taskId),
          eq(attempts.workType, workType),
        ),
      )
      .get();

    return attempt && !this.isQuarantinedWorkOrder(attemptId)
      ? verifyAttemptCredential(credential, attempt.credentialDigest)
      : false;
  }

  private isQuarantinedWorkOrder(attemptId: string): boolean {
    return (
      this.database
        .select({ status: workOrders.status })
        .from(workOrders)
        .where(eq(workOrders.attemptId, attemptId))
        .get()?.status === "quarantined"
    );
  }

  getQaReport(taskId: string, attemptId: string): QaReportRecord | null {
    return (
      this.database
        .select()
        .from(qaReports)
        .where(and(eq(qaReports.taskId, taskId), eq(qaReports.attemptId, attemptId)))
        .get() ?? null
    );
  }

  getLatestQaReport(taskId: string): QaReportRecord | null {
    return (
      this.database
        .select({
          attemptId: qaReports.attemptId,
          taskId: qaReports.taskId,
          report: qaReports.report,
          createdAt: qaReports.createdAt,
        })
        .from(qaReports)
        .innerJoin(
          transitions,
          and(
            eq(transitions.taskId, qaReports.taskId),
            eq(transitions.attemptId, qaReports.attemptId),
            inArray(transitions.eventType, ["qa.passed", "qa.failed", "qa.blocked"]),
          ),
        )
        .where(eq(qaReports.taskId, taskId))
        // Task versions are durable acceptance order. Neither clocks nor UUID
        // sorting establish which report superseded another in the same tick.
        .orderBy(desc(transitions.taskVersion))
        .limit(1)
        .get() ?? null
    );
  }

  getPendingNotionStatusUpdates(): readonly NotionStatusUpdateRecord[] {
    return this.database
      .select()
      .from(notionStatusUpdates)
      .where(isNull(notionStatusUpdates.deliveredAt))
      .orderBy(asc(notionStatusUpdates.id))
      .all();
  }

  getNotionQaEvidenceCandidates() {
    return this.database
      .select({
        taskId: qaReports.taskId,
        attemptId: qaReports.attemptId,
        report: qaReports.report,
        pageId: tasks.sourceId,
      })
      .from(qaReports)
      .innerJoin(tasks, eq(tasks.id, qaReports.taskId))
      .leftJoin(
        notionQaEvidenceComments,
        eq(notionQaEvidenceComments.attemptId, qaReports.attemptId),
      )
      .where(and(eq(tasks.source, "notion"), isNull(notionQaEvidenceComments.deliveredAt)))
      .orderBy(asc(qaReports.createdAt), asc(qaReports.attemptId))
      .all();
  }

  getQaEvidenceComment(taskId: string, attemptId: string) {
    return (
      this.database
        .select()
        .from(notionQaEvidenceComments)
        .where(
          and(
            eq(notionQaEvidenceComments.taskId, taskId),
            eq(notionQaEvidenceComments.attemptId, attemptId),
          ),
        )
        .get() ?? null
    );
  }

  ensureQaEvidenceComment(taskId: string, attemptId: string, pageId: string, url: string) {
    this.database
      .insert(notionQaEvidenceComments)
      .values({ taskId, attemptId, pageId, url })
      .onConflictDoNothing()
      .run();
    const record = this.getQaEvidenceComment(taskId, attemptId);

    if (!record) {
      throw new Error("QA evidence comment does not match accepted attempt");
    }

    return record;
  }

  claimQaEvidenceCommentPost(attemptId: string): string | null {
    const token = randomUUID();

    const claimed =
      this.database
        .update(notionQaEvidenceComments)
        .set({ postIntentToken: token })
        .where(
          and(
            eq(notionQaEvidenceComments.attemptId, attemptId),
            isNull(notionQaEvidenceComments.postIntentToken),
            isNull(notionQaEvidenceComments.deliveredAt),
          ),
        )
        .run().changes === 1;

    return claimed ? token : null;
  }

  releaseQaEvidenceCommentPost(attemptId: string, token: string): boolean {
    return (
      this.database
        .update(notionQaEvidenceComments)
        .set({ postIntentToken: null })
        .where(
          and(
            eq(notionQaEvidenceComments.attemptId, attemptId),
            eq(notionQaEvidenceComments.postIntentToken, token),
            isNull(notionQaEvidenceComments.deliveredAt),
          ),
        )
        .run().changes === 1
    );
  }

  markQaEvidenceCommentDelivered(attemptId: string): void {
    this.database
      .update(notionQaEvidenceComments)
      .set({ deliveredAt: this.readClock() })
      .where(
        and(
          eq(notionQaEvidenceComments.attemptId, attemptId),
          isNull(notionQaEvidenceComments.deliveredAt),
        ),
      )
      .run();
  }

  getLatestQaEvidenceLink(taskId: string) {
    const latest = this.getLatestQaReport(taskId);

    if (!latest) {
      return null;
    }

    const comment = this.getQaEvidenceComment(taskId, latest.attemptId);

    return comment ? { taskId, attemptId: latest.attemptId, url: comment.url } : null;
  }

  getNotionTriggerEvents(pageId?: string): readonly NotionTriggerEventRecord[] {
    const query = this.database.select().from(notionTriggerEvents);

    return pageId
      ? query
          .where(eq(notionTriggerEvents.pageId, pageId))
          .orderBy(asc(notionTriggerEvents.id))
          .all()
      : query.orderBy(asc(notionTriggerEvents.id)).all();
  }

  getNextPendingNotionStatusUpdate(): NotionStatusUpdateRecord | null {
    return this.getEligibleNotionStatusUpdates()[0] ?? null;
  }

  getEligibleNotionStatusUpdates(): readonly NotionStatusUpdateRecord[] {
    // Undelivered rows remain in getPendingNotionStatusUpdates for audit.
    // Successful QA intent is eligible only while settled and still latest.
    // Include delivered newer rows so an old success can never resurrect.
    const newer = alias(notionStatusUpdates, "newer_notion_status");

    const latest = this.database
      .select({ id: sql<number>`max(${newer.id})` })
      .from(newer)
      .where(eq(newer.taskId, notionStatusUpdates.taskId));

    const settled = this.database
      .select({ id: tasks.id })
      .from(tasks)
      .where(and(eq(tasks.id, notionStatusUpdates.taskId), eq(tasks.state, "qa_passed")));

    return this.database
      .select()
      .from(notionStatusUpdates)
      .where(
        and(
          isNull(notionStatusUpdates.deliveredAt),
          or(
            notInArray(notionStatusUpdates.status, ["QA Passed", "In review"]),
            and(exists(settled), eq(notionStatusUpdates.id, latest)),
          ),
        ),
      )
      .orderBy(asc(notionStatusUpdates.id))
      .all();
  }

  markNotionStatusUpdateDelivered(id: number): boolean {
    const delivered = this.database
      .update(notionStatusUpdates)
      .set({ deliveredAt: this.readClock() })
      .where(and(eq(notionStatusUpdates.id, id), isNull(notionStatusUpdates.deliveredAt)))
      .run();

    return delivered.changes === 1;
  }

  private applyEvent(
    taskId: string,
    expectedVersion: number,
    event: PersistedEvent,
  ): TaskUpdateResult {
    const task = this.getTask(taskId);

    if (!task) {
      return { accepted: false, reason: "task_not_found" };
    }

    if (task.version !== expectedVersion) {
      return { accepted: false, reason: "version_mismatch" };
    }

    const transitioned = transitionTask(task, event);

    if (!transitioned.accepted) {
      return transitioned;
    }

    this.recordEventSideEffects(taskId, event);
    this.updateTask(taskId, transitioned.task.state, transitioned.task.version);
    this.insertTransition(
      taskId,
      transitioned.task.version,
      event.type,
      task.state,
      transitioned.task.state,
      queueEntryIdFor(event, task),
      "attemptId" in event ? event.attemptId : null,
    );

    return {
      accepted: true,
      task: this.settleNextAction(transitioned.task, transitioned.nextAction),
    };
  }

  private settleNextAction(task: Task, nextAction: NextAction): Task {
    if (
      nextAction.type !== "enqueue" ||
      (isQaOnlyTaskSource(task.source) && nextAction.workType === "software")
    ) {
      return this.requireTask(task.id);
    }

    const queueEntryId = this.createId();
    const now = this.readClock();
    this.database
      .insert(queueEntries)
      .values({
        id: queueEntryId,
        taskId: task.id,
        workType: nextAction.workType,
        status: "queued",
        createdAt: now,
      })
      .run();

    const queuedEvent: TaskEvent =
      nextAction.workType === "software"
        ? { type: "software.queued", queueEntryId }
        : { type: "qa.queued", queueEntryId };

    const queued = transitionTask(task, queuedEvent);

    if (!queued.accepted) {
      throw new Error(`Automatic queue transition was rejected: ${queued.reason}`);
    }

    this.updateTask(task.id, queued.task.state, queued.task.version);
    this.insertTransition(
      task.id,
      queued.task.version,
      queuedEvent.type,
      task.state,
      queued.task.state,
      queueEntryId,
      null,
    );

    return this.requireTask(task.id);
  }

  private requireTask(taskId: string): Task {
    const task = this.getTask(taskId);

    if (!task) {
      throw new Error(`Task ${taskId} disappeared while being updated`);
    }

    return task;
  }

  private enqueueNotionStatus(task: Task, status: NotionTaskStatus): void {
    if (task.source !== "notion" || !task.sourceId) {
      return;
    }

    this.database
      .insert(notionStatusUpdates)
      .values({
        taskId: task.id,
        pageId: task.sourceId,
        status,
        createdAt: this.readClock(),
      })
      .run();
  }

  private recordEventSideEffects(taskId: string, event: PersistedEvent): void {
    const now = this.readClock();

    if (event.type === "software.queued" || event.type === "qa.queued") {
      return;
    }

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
          credentialDigest: event.credentialDigest,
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

function digestAttemptResult(result: SoftwareAttemptResult | QaAttemptResult): string {
  const serialized =
    "checks" in result
      ? JSON.stringify({
          outcome: result.outcome,
          summary: result.summary,
          blockingReason: result.blockingReason,
          checks: result.checks,
          repositories: result.repositories,
          evidencePackage: result.evidencePackage,
        })
      : result.outcome === "prepped"
        ? JSON.stringify({
            outcome: result.outcome,
            publications: result.publications.map(({ repository, branch, url }) => ({
              repository,
              branch,
              url,
            })),
          })
        : JSON.stringify({ outcome: result.outcome });

  return createHash("sha256").update(serialized).digest("hex");
}

function queueEntryIdFor(event: PersistedEvent, task: Task): string | null {
  if (event.type === "software.started" || event.type === "qa.started") {
    return event.queueEntryId;
  }

  return task.activeAttempt?.queueEntryId ?? null;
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
