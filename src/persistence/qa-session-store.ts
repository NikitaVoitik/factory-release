import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import { verifyAttemptCredential } from "../attempt-credential.ts";
import { CONVERSATION_TEXT_BYTES } from "../payload-limits.ts";
import { parseAgentConfigSnapshot, requireAgentInvocation } from "../worker/agent-config.ts";
import { ConversationStore } from "./conversation-store.ts";
import type { FactoryDatabase } from "./database.ts";
import {
  attempts,
  qaSessionBindings,
  qaSessionLeases,
  reusableWorkers,
  slackThreads,
} from "./schema.ts";
import type { QaSessionResult } from "../worker/qa-session-work.ts";

export type QaSessionLease = typeof qaSessionLeases.$inferSelect;

export type QaSessionBinding = typeof qaSessionBindings.$inferSelect;

export type WarmQaSlot = typeof reusableWorkers.$inferSelect;

export interface QaSessionReservation {
  readonly id: string;
  readonly conversationId: string;
  readonly sourceRef: string;
  readonly configSnapshot: string;
  readonly credentialDigest: string;
  readonly kind: "conversation" | "structured-qa";
  readonly message: string | null;
  readonly taskAttemptId: string | null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

export const WORKER_BLOCKED_REPLY = "The worker reported a failed invocation and exited.";

const QUARANTINE_RELEASE_REPLY =
  "Factory released a stopped quarantined worker; the held invocation did not resume.";

/** SQLite is the sole admission gate, including legacy task-attempt reservations. */
export class QaSessionStore {
  readonly conversations: ConversationStore;
  private readonly database: FactoryDatabase;

  constructor(database: FactoryDatabase) {
    this.database = database;
    this.conversations = new ConversationStore(database);
  }

  transaction<T>(operation: () => T): T {
    return this.database.$client.transaction(operation).immediate();
  }

  slot(workerId: string): WarmQaSlot | null {
    return (
      this.database
        .select()
        .from(reusableWorkers)
        .where(eq(reusableWorkers.workerId, workerId))
        .get() ?? null
    );
  }

  get(id: string): QaSessionLease | null {
    return (
      this.database.select().from(qaSessionLeases).where(eq(qaSessionLeases.id, id)).get() ?? null
    );
  }

  binding(id: string): QaSessionBinding | null {
    return (
      this.database
        .select()
        .from(qaSessionBindings)
        .where(eq(qaSessionBindings.conversationId, id))
        .get() ?? null
    );
  }

  bindingForSource(sourceRef: string): QaSessionBinding | null {
    return (
      this.database
        .select()
        .from(qaSessionBindings)
        .where(eq(qaSessionBindings.sourceRef, sourceRef))
        .get() ?? null
    );
  }

  /** The conversation's most recent invocation, of either kind. */
  latestLease(conversationId: string): QaSessionLease | null {
    return (
      this.database
        .select()
        .from(qaSessionLeases)
        .where(eq(qaSessionLeases.conversationId, conversationId))
        .orderBy(desc(qaSessionLeases.createdAt), desc(qaSessionLeases.generation))
        .limit(1)
        .get() ?? null
    );
  }

  heldConversation(id: string): QaSessionLease | null {
    return (
      this.database
        .select({ lease: qaSessionLeases })
        .from(qaSessionLeases)
        .innerJoin(reusableWorkers, eq(reusableWorkers.qaSessionLeaseId, qaSessionLeases.id))
        .where(eq(qaSessionLeases.conversationId, id))
        .get()?.lease ?? null
    );
  }

  ownedSource(sourceRef: string, conversationId: string | null): boolean {
    const source = this.database
      .select()
      .from(slackThreads)
      .where(eq(slackThreads.id, sourceRef))
      .get();

    return !!source && source.agentName === "qa" && source.sessionRef === conversationId;
  }

  sourceMatches(sourceRef: string, conversationId: string | null): boolean {
    const source = this.database
      .select()
      .from(slackThreads)
      .where(eq(slackThreads.id, sourceRef))
      .get();

    // The runner can record a structured result before Slack saves its first
    // transport binding. The durable QA source binding already owns that UUID.
    return (
      !source ||
      (source.agentName === "qa" &&
        (source.sessionRef === conversationId ||
          (source.sessionRef === null &&
            conversationId !== null &&
            this.binding(conversationId)?.sourceRef === sourceRef)))
    );
  }

  localSource(conversationId: string): string | null {
    const source = this.database
      .select({ id: slackThreads.id })
      .from(slackThreads)
      .where(and(eq(slackThreads.sessionRef, conversationId), eq(slackThreads.agentName, "qa")))
      .get();

    return source?.id ?? null;
  }

  reserve(observed: WarmQaSlot, input: QaSessionReservation): QaSessionLease {
    if (
      !UUID.test(input.id) ||
      !UUID.test(input.conversationId) ||
      !input.sourceRef.trim() ||
      input.sourceRef.length > 512 ||
      !/^[a-f0-9]{64}$/u.test(input.credentialDigest) ||
      (input.kind === "conversation"
        ? input.taskAttemptId !== null ||
          !input.message?.trim() ||
          Buffer.byteLength(input.message) > CONVERSATION_TEXT_BYTES
        : input.message !== null || !input.taskAttemptId || !UUID.test(input.taskAttemptId))
    ) {
      throw new Error("Invalid QA invocation reservation");
    }

    const config = parseAgentConfigSnapshot("qa", input.configSnapshot);

    if (config.workspace !== "product-qa") {
      throw new Error("QA invocation requires the QA workspace");
    }

    requireAgentInvocation(config, input.kind);

    return this.transaction(() => {
      const current = this.slot(observed.workerId);

      if (
        !current ||
        current.instanceId !== observed.instanceId ||
        current.generation !== observed.generation ||
        current.state !== observed.state ||
        !["stopped", "idle"].includes(current.state)
      ) {
        throw new Error("QA worker slot is not available");
      }

      const saved = this.conversations.get(input.conversationId);
      const binding = this.binding(input.conversationId);

      if (
        !this.sourceMatches(input.sourceRef, binding || saved ? input.conversationId : null) ||
        (binding &&
          (binding.sourceRef !== input.sourceRef ||
            binding.configSnapshot !== input.configSnapshot)) ||
        (saved &&
          (saved.agentName !== "qa" ||
            saved.configSnapshot !== input.configSnapshot ||
            saved.status !== "idle")) ||
        this.heldConversation(input.conversationId)
      ) {
        throw new Error("QA conversation identity or checkpoint does not match");
      }

      if (!binding) {
        this.database
          .insert(qaSessionBindings)
          .values({
            conversationId: input.conversationId,
            sourceRef: input.sourceRef,
            configSnapshot: input.configSnapshot,
            agentName: "qa",
          })
          .run();
      }

      if (saved) {
        this.conversations.claimForWorker(saved.id, input.id, input.credentialDigest);
      }

      // Admission ends a resumed Slack turn's place in the slot's line, so work it
      // requests (such as a QA run) is not held behind the turn itself.
      this.database.$client
        .prepare(
          "UPDATE slack_threads SET waiting_since = NULL WHERE id = ? AND state = 'executing'",
        )
        .run(input.sourceRef);

      const lease = this.database
        .insert(qaSessionLeases)
        .values({
          ...input,
          workerId: current.workerId,
          generation: current.generation + 1,
          expectedVersion: saved?.version ?? 0,
          expectedThreadId: saved?.threadId ?? null,
          expectedSnapshotJson: saved ? JSON.stringify(saved.snapshot) : null,
          status: "reserved",
          fetched: false,
          warmBoot: current.state === "idle",
          createdAt: new Date().toISOString(),
        })
        .returning()
        .get();

      this.database
        .update(reusableWorkers)
        .set({
          state: "starting",
          generation: lease.generation,
          qaSessionLeaseId: lease.id,
          bootstrapVersion: null,
          bootId: null,
          updatedAt: new Date().toISOString(),
        })
        .where(
          and(
            eq(reusableWorkers.workerId, current.workerId),
            eq(reusableWorkers.generation, current.generation),
            eq(reusableWorkers.state, current.state),
          ),
        )
        .run();

      return lease;
    });
  }

  authenticate(id: string, token: string): QaSessionLease | null {
    const lease = this.get(id);
    const slot = lease && this.slot(lease.workerId);

    return lease &&
      slot?.qaSessionLeaseId === id &&
      slot.generation === lease.generation &&
      slot.state !== "quarantined" &&
      lease.status !== "blocked" &&
      verifyAttemptCredential(token, lease.credentialDigest)
      ? lease
      : null;
  }

  private owned(lease: QaSessionLease): WarmQaSlot {
    const slot = this.slot(lease.workerId);
    const binding = this.binding(lease.conversationId);

    if (
      !slot ||
      slot.qaSessionLeaseId !== lease.id ||
      slot.generation !== lease.generation ||
      slot.state === "quarantined" ||
      !binding ||
      binding.sourceRef !== lease.sourceRef ||
      binding.configSnapshot !== lease.configSnapshot ||
      binding.agentName !== "qa"
    ) {
      throw new Error("QA invocation does not own its worker generation");
    }

    return slot;
  }

  published(lease: QaSessionLease, version: number): void {
    this.transaction(() => {
      const slot = this.owned(lease);

      if (
        slot.state !== "starting" ||
        slot.bootstrapVersion !== null ||
        !Number.isSafeInteger(version) ||
        version <= (slot.clearedVersion ?? 0)
      ) {
        throw new Error("QA mailbox publication does not match reservation");
      }

      this.database
        .update(reusableWorkers)
        .set({ bootstrapVersion: version })
        .where(eq(reusableWorkers.workerId, lease.workerId))
        .run();
    });
  }

  boot(lease: QaSessionLease, workerId: string, bootId: string, version: number): void {
    this.transaction(() => {
      const slot = this.owned(lease);

      if (
        workerId !== lease.workerId ||
        slot.state !== "starting" ||
        lease.status !== "reserved" ||
        !bootId ||
        bootId.length > 128 ||
        slot.bootstrapVersion !== version ||
        (lease.warmBoot ? bootId !== slot.lastBootId : bootId === slot.lastBootId)
      ) {
        throw new Error("QA boot identity or mailbox version does not match");
      }

      this.database
        .update(reusableWorkers)
        .set({ state: "running", bootId, lastBootId: bootId })
        .where(eq(reusableWorkers.workerId, workerId))
        .run();
      this.database
        .update(qaSessionLeases)
        .set({ status: "running" })
        .where(eq(qaSessionLeases.id, lease.id))
        .run();
    });
  }

  fetchOnce(lease: QaSessionLease): void {
    this.transaction(() => {
      if (this.owned(lease).state !== "running" || lease.status !== "running") {
        throw new Error("QA invocation has not booted");
      }

      const result = this.database
        .update(qaSessionLeases)
        .set({ fetched: true })
        .where(
          and(
            eq(qaSessionLeases.id, lease.id),
            eq(qaSessionLeases.fetched, false),
            eq(qaSessionLeases.status, "running"),
          ),
        )
        .run();

      if (result.changes !== 1) {
        throw new Error("QA invocation work was already delivered");
      }
    });
  }

  /** Caller independently restores the S3 object before committing this checkpoint. */
  complete(lease: QaSessionLease, result: QaSessionResult): void {
    this.transaction(() => {
      const current = this.get(lease.id);

      if (
        this.owned(lease).state !== "running" ||
        current?.status !== "running" ||
        !current.fetched ||
        (lease.expectedThreadId !== null && result.threadId !== lease.expectedThreadId)
      ) {
        throw new Error("QA result does not match a running invocation");
      }

      if (lease.expectedVersion === 0) {
        this.conversations.create(
          lease.conversationId,
          "qa",
          result.threadId,
          lease.configSnapshot,
          result.snapshot,
        );
      } else {
        const saved = this.conversations.get(lease.conversationId);

        if (
          !saved ||
          saved.version !== lease.expectedVersion ||
          saved.threadId !== lease.expectedThreadId ||
          saved.configSnapshot !== lease.configSnapshot ||
          JSON.stringify(saved.snapshot) !== lease.expectedSnapshotJson
        ) {
          throw new Error("QA checkpoint changed while invocation was running");
        }

        this.conversations.complete(lease.conversationId, lease.id, result.snapshot);
      }

      this.database
        .update(qaSessionLeases)
        .set({ status: "completed", reply: result.reply })
        .where(eq(qaSessionLeases.id, lease.id))
        .run();
    });
  }

  cleanup(lease: QaSessionLease, workerId: string, bootId: string): void {
    this.transaction(() => {
      const slot = this.owned(lease);
      const current = this.get(lease.id);
      const checkpoint = this.conversations.get(lease.conversationId);

      const attempt = lease.taskAttemptId
        ? this.database.select().from(attempts).where(eq(attempts.id, lease.taskAttemptId)).get()
        : null;

      if (
        workerId !== lease.workerId ||
        slot.state !== "running" ||
        slot.bootId !== bootId ||
        slot.bootstrapVersion === null ||
        current?.status !== "completed" ||
        checkpoint?.status !== "idle" ||
        checkpoint.version !== lease.expectedVersion + 1 ||
        (lease.taskAttemptId &&
          (!attempt ||
            attempt.workType !== "qa" ||
            attempt.status === "running" ||
            !attempt.resultDigest ||
            !/^[a-f0-9]{64}$/u.test(attempt.resultDigest)))
      ) {
        throw new Error(
          "QA cleanup requires a completed checkpoint and accepted structured result",
        );
      }

      this.database
        .update(reusableWorkers)
        .set({ state: "releasing" })
        .where(eq(reusableWorkers.workerId, workerId))
        .run();
    });
  }

  release(lease: QaSessionLease, clearedVersion: number): void {
    this.transaction(() => {
      const slot = this.owned(lease);
      const checkpoint = this.conversations.get(lease.conversationId);

      if (
        slot.state !== "releasing" ||
        slot.bootstrapVersion === null ||
        this.get(lease.id)?.status !== "completed" ||
        checkpoint?.status !== "idle" ||
        checkpoint.version !== lease.expectedVersion + 1 ||
        checkpoint.configSnapshot !== lease.configSnapshot ||
        !Number.isSafeInteger(clearedVersion) ||
        clearedVersion <= slot.bootstrapVersion
      ) {
        throw new Error("QA inactive mailbox version does not advance the lease");
      }

      this.database
        .update(reusableWorkers)
        .set({
          state: "idle",
          qaSessionLeaseId: null,
          bootId: null,
          bootstrapVersion: null,
          clearedVersion,
          updatedAt: new Date().toISOString(),
        })
        .where(eq(reusableWorkers.workerId, lease.workerId))
        .run();
    });
  }

  /** Claim shutdown atomically with admission; queued QA keeps the host available. */
  reserveIdleStop(observed: WarmQaSlot, idleTimeoutMs: number): WarmQaSlot | null {
    return this.transaction(() => {
      const slot = this.slot(observed.workerId);

      if (
        !slot ||
        slot.state !== "idle" ||
        slot.instanceId !== observed.instanceId ||
        slot.generation !== observed.generation ||
        slot.updatedAt !== observed.updatedAt ||
        slot.clearedVersion !== observed.clearedVersion ||
        slot.attemptId !== null ||
        slot.qaSessionLeaseId !== null ||
        slot.bootId !== null ||
        slot.bootstrapVersion !== null ||
        slot.lastBootId === null ||
        slot.clearedVersion === null ||
        !Number.isFinite(Date.parse(slot.updatedAt)) ||
        Date.now() - Date.parse(slot.updatedAt) < idleTimeoutMs
      ) {
        return null;
      }

      const pending = this.database.$client
        .prepare(
          `
          SELECT 1 FROM queue_entries WHERE work_type = 'qa' AND status = 'queued'
          UNION ALL
          SELECT 1 FROM slack_threads t
          WHERE (t.agent_name = 'qa' OR t.agent_name IS NULL)
            AND t.state <> 'blocked'
            AND (t.state IN ('selecting', 'executing', 'posting')
              OR EXISTS (SELECT 1 FROM slack_messages m
                WHERE m.thread_id = t.id AND m.incorporated = 0))
          LIMIT 1
        `,
        )
        .get();

      if (pending) {
        return null;
      }

      this.database
        .update(reusableWorkers)
        .set({ state: "stopping", updatedAt: new Date().toISOString() })
        .where(eq(reusableWorkers.workerId, slot.workerId))
        .run();

      return this.slot(slot.workerId);
    });
  }

  /** Only a provider observation of stopped can reopen this exact shutdown claim. */
  confirmIdleStopped(observed: WarmQaSlot): boolean {
    return this.transaction(() => {
      const slot = this.slot(observed.workerId);

      if (
        !slot ||
        slot.state !== "stopping" ||
        slot.instanceId !== observed.instanceId ||
        slot.generation !== observed.generation ||
        slot.updatedAt !== observed.updatedAt ||
        slot.clearedVersion !== observed.clearedVersion ||
        slot.attemptId !== null ||
        slot.qaSessionLeaseId !== null ||
        slot.bootId !== null ||
        slot.bootstrapVersion !== null
      ) {
        return false;
      }

      this.database
        .update(reusableWorkers)
        .set({ state: "stopped", updatedAt: new Date().toISOString() })
        .where(eq(reusableWorkers.workerId, slot.workerId))
        .run();

      return true;
    });
  }

  /** The worker exits after reporting a failed invocation; it will never deliver this lease. */
  markWorkerBlocked(lease: QaSessionLease): void {
    this.database
      .update(qaSessionLeases)
      .set({ reply: WORKER_BLOCKED_REPLY })
      .where(
        and(
          eq(qaSessionLeases.id, lease.id),
          inArray(qaSessionLeases.status, ["reserved", "running", "blocked"]),
          isNull(qaSessionLeases.reply),
        ),
      )
      .run();
  }

  attemptStatus(attemptId: string): { taskId: string; status: string } | null {
    return (
      this.database
        .select({ taskId: attempts.taskId, status: attempts.status })
        .from(attempts)
        .where(eq(attempts.id, attemptId))
        .get() ?? null
    );
  }

  /**
   * Return a quarantined slot to stopped once the caller has confirmed its host
   * stopped and its mailbox holds no live credential. The held invocation never
   * resumes: its lease retires and its conversation keeps its starting checkpoint.
   */
  releaseQuarantine(observed: WarmQaSlot, clearedVersion: number): boolean {
    return this.transaction(() => {
      const slot = this.slot(observed.workerId);

      if (
        slot?.state !== "quarantined" ||
        slot.instanceId !== observed.instanceId ||
        slot.generation !== observed.generation ||
        slot.qaSessionLeaseId !== observed.qaSessionLeaseId ||
        slot.attemptId !== null
      ) {
        return false;
      }

      if (slot.qaSessionLeaseId) {
        const lease = this.get(slot.qaSessionLeaseId);

        if (lease?.status !== "blocked") {
          return false;
        }

        const saved = this.conversations.get(lease.conversationId);

        if (saved?.claimId === lease.id) {
          if (saved.version !== lease.expectedVersion) {
            return false;
          }

          this.conversations.recover(lease.conversationId, saved.version, lease.id);
        }

        this.database
          .update(qaSessionLeases)
          .set({ status: "completed", reply: QUARANTINE_RELEASE_REPLY })
          .where(and(eq(qaSessionLeases.id, lease.id), eq(qaSessionLeases.status, "blocked")))
          .run();
      }

      this.database
        .update(reusableWorkers)
        .set({
          state: "stopped",
          qaSessionLeaseId: null,
          attemptId: null,
          bootId: null,
          bootstrapVersion: null,
          clearedVersion,
          updatedAt: new Date().toISOString(),
        })
        .where(
          and(
            eq(reusableWorkers.workerId, slot.workerId),
            eq(reusableWorkers.generation, slot.generation),
            eq(reusableWorkers.state, "quarantined"),
          ),
        )
        .run();

      return true;
    });
  }

  quarantine(workerId: string, generation: number): void {
    this.transaction(() => {
      const slot = this.slot(workerId);

      if (!slot || slot.generation !== generation) {
        return;
      }

      if (slot.qaSessionLeaseId) {
        const lease = this.get(slot.qaSessionLeaseId);

        if (lease) {
          const saved = this.conversations.get(lease.conversationId);

          if (saved?.status === "running" && saved.claimId === lease.id) {
            this.conversations.block(saved.id, lease.id);
          }

          this.database
            .update(qaSessionLeases)
            .set({ status: "blocked" })
            .where(
              and(
                eq(qaSessionLeases.id, lease.id),
                inArray(qaSessionLeases.status, ["reserved", "running"]),
              ),
            )
            .run();
        }
      }

      this.database
        .update(reusableWorkers)
        .set({ state: "quarantined" })
        .where(
          and(eq(reusableWorkers.workerId, workerId), eq(reusableWorkers.generation, generation)),
        )
        .run();
    });
  }
}
