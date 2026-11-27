import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as v from "valibot";
import { createAttemptCredential, digestAttemptCredential } from "../attempt-credential.ts";
import { DEFAULT_QA_WORKER_IDLE_TIMEOUT_MS } from "../config-values.ts";
import type { S3SessionStore } from "../conversation/s3-session-store.ts";
import type { Ec2WorkerControlPlane } from "../dispatcher/ec2-worker-control-plane.ts";
import type { Dispatcher, DispatchResult, LaunchRequest } from "../dispatcher/local-dispatcher.ts";
import { qaRuntimeSelection } from "../dispatcher/local-qa-process-launcher.ts";
import { imageMimeType } from "../image-types.ts";
import {
  CLOUD_TURN_IMAGE_COUNT,
  CONVERSATION_TEXT_BYTES,
  QA_TURN_IMAGES_BYTES,
} from "../payload-limits.ts";
import type { FactoryDatabase } from "../persistence/database.ts";
import {
  QaSessionStore,
  WORKER_BLOCKED_REPLY,
  type QaSessionLease,
  type WarmQaSlot,
} from "../persistence/qa-session-store.ts";
import type { TaskStore } from "../persistence/task-store.ts";
import {
  loadAgentConfig,
  parseAgentConfigSnapshot,
  requireAgentInvocation,
} from "../worker/agent-config.ts";
import {
  QA_SESSION_RESULT_SCHEMA,
  QA_SESSION_SNAPSHOT_SCHEMA,
  QA_SESSION_WORK_SCHEMA,
  type QaSessionResult,
  type QaSessionWork,
} from "../worker/qa-session-work.ts";
import { TurnDeferredError, type TurnImage } from "../worker/agent-turn-runner.ts";
import type { WorkerBootstrapMailbox } from "../worker/ssm-bootstrap.ts";

export type { QaSessionWork, QaSessionResult } from "../worker/qa-session-work.ts";

export { QA_SESSION_WORK_SCHEMA, QA_SESSION_RESULT_SCHEMA } from "../worker/qa-session-work.ts";

export interface WarmQaCoordinatorOptions {
  readonly database: FactoryDatabase;
  readonly store: TaskStore;
  readonly objects: S3SessionStore;
  readonly bucket: string;
  readonly region: string;
  readonly workerId: string;
  readonly instanceId: string;
  readonly keyArn: string;
  readonly origin: string;
  readonly control: Ec2WorkerControlPlane;
  readonly mailbox: WorkerBootstrapMailbox;
  readonly stateChanged?: () => void;
  readonly agentConfigRoot?: string;
  readonly idleTimeoutMs?: number;
  /**
   * Conversation turns waiting for this slot (Slack), oldest first. They share one
   * first-come line with queued QA work: whichever has waited longest goes next.
   */
  readonly turns?: {
    line(): readonly { readonly sourceRef: string; readonly since: string }[];
    /** The oldest waiting turn may now take the free slot. */
    ready(): void;
  };
}

const SLOT_FAULT = "Warm QA slot is quarantined or its physical state is unverified";

const SLOT_BUSY = "QA is running another task; this turn starts when the QA slot is free";

interface LiveInvocation {
  readonly work: QaSessionWork;
  readonly settled: Promise<void>;
  readonly settle: () => void;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

const ID = v.pipe(v.string(), v.nonEmpty(), v.maxLength(128));

// Skill-driven test design must not resume pre-policy task instructions.
// Bump deliberately when structured QA policy requires fresh task context;
// keep explicit agent/Slack conversations and all prior checkpoints intact.
const STRUCTURED_QA_POLICY_CONTEXT_REVISION = "simple-checks-v1";

// Covers EC2 boot, the service's 180-second credential sync and its boot callback.
const BOOT_ACK_TIMEOUT_MS = 300_000;

const CLEANUP = v.strictObject({ workerId: ID, bootId: ID });

const BOOT = v.strictObject({
  workerId: ID,
  bootId: ID,
  bootstrapVersion: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
});

/** One pinned host, one durable invocation at a time, one native thread across modes. */
export class WarmQaCoordinator implements Dispatcher {
  readonly imageLimit = { count: CLOUD_TURN_IMAGE_COUNT, bytes: QA_TURN_IMAGES_BYTES };
  private readonly options: WarmQaCoordinatorOptions;
  private readonly sessions: QaSessionStore;
  private readonly live = new Map<string, LiveInvocation>();
  private readonly idleStopWaiters = new Set<() => void>();
  private readonly quarantineStops = new Set<string>();
  private stoppedQuarantine: string | null = null;
  private readonly origin: string;
  private readonly idleTimeoutMs: number;

  constructor(options: WarmQaCoordinatorOptions) {
    this.options = options;
    const origin = new URL(options.origin);
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_QA_WORKER_IDLE_TIMEOUT_MS;

    if (!Number.isSafeInteger(this.idleTimeoutMs) || this.idleTimeoutMs < 0) {
      throw new Error("QA worker idle timeout must be a nonnegative safe integer");
    }

    if (
      origin.protocol !== "https:" ||
      origin.username ||
      origin.password ||
      origin.pathname !== "/" ||
      origin.search ||
      origin.hash ||
      !options.bucket ||
      !options.region
    ) {
      throw new Error("Warm QA requires a private HTTPS origin, bucket and region");
    }

    this.origin = origin.origin;
    this.sessions = new QaSessionStore(options.database);
    options.store.registerReusableWorker(options.workerId, options.instanceId);
    const slot = this.sessions.slot(options.workerId);

    if (!slot || slot.instanceId !== options.instanceId) {
      throw new Error("Warm QA instance does not match the durable worker slot");
    }

    // Plaintext credentials and side-effect ownership never survive restart.
    // Even a completed checkpoint may have an uncertain mailbox clear in flight.
    if (slot.qaSessionLeaseId) {
      this.quarantine(slot, false);
    } else if (slot.attemptId && ["starting", "running", "stopping"].includes(slot.state)) {
      options.store.quarantineReusableWorker(slot.workerId, slot.attemptId, slot.generation);
    }
  }

  activeWorkerCount(): number {
    const slot = this.sessions.slot(this.options.workerId);

    if (!slot || slot.state === "stopped" || slot.state === "idle") {
      return 0;
    }

    // A quarantined slot whose host was observed stopped runs nothing; it waits
    // for release without holding deployments.
    return slot.state === "quarantined" && this.stoppedQuarantine === quarantineKey(slot) ? 0 : 1;
  }

  async reconcile(): Promise<void> {
    const slot = this.sessions.slot(this.options.workerId);
    const lease = slot?.qaSessionLeaseId ? this.sessions.get(slot.qaSessionLeaseId) : null;

    if (slot?.state === "quarantined") {
      await this.reconcileQuarantine(slot);
    } else if (
      slot?.qaSessionLeaseId &&
      (!this.live.has(slot.qaSessionLeaseId) ||
        (slot.state === "starting" &&
          lease &&
          Date.now() - Date.parse(lease.createdAt) >= BOOT_ACK_TIMEOUT_MS))
    ) {
      // EC2 running is not supervisor liveness. A missing boot ACK must not
      // leave a caller hanging forever or cause an uncertain invocation replay.
      this.quarantine(slot);
    } else if (slot?.state === "stopping" && !slot.qaSessionLeaseId && !slot.attemptId) {
      // Recovery observes the persisted shutdown claim; never replays StopInstances.
      await this.observeIdleStop(slot);
    } else if (
      slot?.state === "idle" &&
      Date.now() - Date.parse(slot.updatedAt) >= this.idleTimeoutMs
    ) {
      await this.stopIdleWorker(slot);
    }
  }

  /**
   * A failed invocation leaves its slot quarantined: the worker reports it and
   * exits. Stop that host once no attempt can still deliver a result, then
   * release the slot when the host is confirmed stopped and its mailbox holds
   * nothing but this lease's credential. Anything unexpected stays held for an
   * operator.
   */
  private async reconcileQuarantine(slot: WarmQaSlot): Promise<void> {
    // Legacy task-attempt workers keep their own recovery.
    if (slot.attemptId !== null) {
      return;
    }

    const lease = slot.qaSessionLeaseId ? this.sessions.get(slot.qaSessionLeaseId) : null;

    if (slot.qaSessionLeaseId && lease?.status !== "blocked") {
      return;
    }

    const attempt = lease?.taskAttemptId ? this.sessions.attemptStatus(lease.taskAttemptId) : null;
    const key = quarantineKey(slot);

    try {
      const observed = await this.options.control.describeInstance(slot.instanceId);

      if (!this.isCurrentSlot(slot) || observed?.instanceId !== slot.instanceId) {
        return;
      }

      if (observed.state !== "stopped") {
        this.stoppedQuarantine = null;

        // A running attempt may still deliver its result unless its worker
        // already reported the failure and exited; otherwise wait for it.
        if (
          observed.state === "running" &&
          (attempt?.status !== "running" || lease?.reply === WORKER_BLOCKED_REPLY) &&
          !this.quarantineStops.has(key)
        ) {
          this.quarantineStops.add(key);
          const accepted = await this.options.control.stopInstance(slot.instanceId);

          if (accepted?.instanceId !== slot.instanceId) {
            throw new Error("QA quarantine Stop did not identify the pinned host");
          }
        }

        return;
      }

      this.stoppedQuarantine = key;
      const mailbox = await this.options.mailbox.observeWarm(slot.workerId);

      if (!this.isCurrentSlot(slot)) {
        return;
      }

      let clearedVersion: number;

      if ("inactive" in mailbox) {
        if (
          mailbox.version < Math.max(slot.clearedVersion ?? 0, (slot.bootstrapVersion ?? 0) + 1)
        ) {
          return;
        }

        clearedVersion = mailbox.version;
      } else {
        if (
          !lease ||
          mailbox.leaseId !== lease.id ||
          (slot.bootstrapVersion !== null && mailbox.version !== slot.bootstrapVersion) ||
          digestAttemptCredential(mailbox.bearerToken) !== lease.credentialDigest
        ) {
          return;
        }

        // Exactly one clear of this lease's credential, verified before any release.
        clearedVersion = await this.options.mailbox.clear(slot.workerId, this.options.keyArn);
        const readback = await this.options.mailbox.observeWarm(slot.workerId);

        if (!("inactive" in readback) || readback.version !== clearedVersion) {
          return;
        }
      }

      const confirmed = await this.options.control.describeInstance(slot.instanceId);

      if (
        !this.isCurrentSlot(slot) ||
        confirmed?.instanceId !== slot.instanceId ||
        confirmed.state !== "stopped"
      ) {
        return;
      }

      const released = this.sessions.transaction(() => {
        const current = lease?.taskAttemptId
          ? this.sessions.attemptStatus(lease.taskAttemptId)
          : null;

        // The stopped host can no longer finish this attempt.
        if (lease?.taskAttemptId && current?.status === "running") {
          if (!this.options.store.failAttempt(current.taskId, lease.taskAttemptId, "qa").accepted) {
            throw new Error("QA quarantine release could not block its attempt");
          }
        }

        if (!this.sessions.releaseQuarantine(slot, clearedVersion)) {
          throw new Error("QA quarantine release guards failed");
        }

        return true;
      });

      if (released) {
        this.stoppedQuarantine = null;
        this.quarantineStops.delete(key);
        this.changed();
      }
    } catch {
      // Unverified reads or writes keep the slot held; the next reconciliation retries.
    }
  }

  private isCurrentSlot(slot: WarmQaSlot): boolean {
    const current = this.sessions.slot(slot.workerId);

    return (
      current?.instanceId === slot.instanceId &&
      current.state === slot.state &&
      current.generation === slot.generation &&
      current.updatedAt === slot.updatedAt &&
      current.clearedVersion === slot.clearedVersion
    );
  }

  private async stopIdleWorker(slot: WarmQaSlot): Promise<void> {
    let stopping: WarmQaSlot | null = null;

    try {
      const mailbox = await this.options.mailbox.observeWarm(slot.workerId);

      if (!this.isCurrentSlot(slot)) {
        return;
      }

      if (!("inactive" in mailbox) || mailbox.version !== slot.clearedVersion) {
        throw new Error("QA idle shutdown requires the acknowledged inactive mailbox");
      }

      stopping = this.sessions.reserveIdleStop(slot, this.idleTimeoutMs);

      if (!stopping) {
        return;
      }

      this.changed();
      const accepted = await this.options.control.stopInstance(stopping.instanceId);

      if (
        accepted?.instanceId !== stopping.instanceId ||
        (accepted.state !== "stopping" && accepted.state !== "stopped")
      ) {
        throw new Error("QA idle Stop did not identify the pinned host");
      }

      await this.observeIdleStop(stopping);
    } catch {
      const owned = stopping ?? slot;

      if (this.isCurrentSlot(owned)) {
        this.quarantine(owned);
      }
    }
  }

  private async observeIdleStop(slot: WarmQaSlot): Promise<void> {
    try {
      const observed = await this.options.control.describeInstance(slot.instanceId);

      if (!this.isCurrentSlot(slot)) {
        return;
      }

      if (observed && observed.instanceId !== slot.instanceId) {
        this.quarantine(slot);

        return;
      }

      if (observed?.state !== "stopped") {
        return;
      }

      const mailbox = await this.options.mailbox.observeWarm(slot.workerId);

      if (!this.isCurrentSlot(slot)) {
        return;
      }

      if (!("inactive" in mailbox) || mailbox.version !== slot.clearedVersion) {
        this.quarantine(slot);

        return;
      }

      if (this.sessions.confirmIdleStopped(slot)) {
        this.changed();
      }
    } catch {
      // Failed reads are not proof of stopped. Keep admission fenced for another observation.
    }
  }

  async start(
    name: string,
    message: string,
    sourceRef?: string,
    images: readonly TurnImage[] = [],
  ): Promise<{ conversationId: string; reply: string }> {
    this.requireConversation(name, message, sourceRef);
    const encoded = encodeImages(images);

    if (sourceRef && !this.sessions.sourceMatches(sourceRef, null)) {
      throw new Error("QA source actor or existing conversation does not match");
    }

    const configSnapshot = JSON.stringify(
      await loadAgentConfig("qa", this.options.agentConfigRoot),
    );

    this.requireConfig(configSnapshot, "conversation");
    const conversationId = randomUUID();
    const source = sourceRef ?? `conversation:${conversationId}`;

    if (this.sessions.bindingForSource(source)) {
      throw new Error("QA source already owns a conversation; continue its raw UUID");
    }

    return this.conversation(conversationId, message, source, configSnapshot, encoded);
  }

  async continue(
    id: string,
    message: string,
    expectedAgentName = "qa",
    sourceRef?: string,
    images: readonly TurnImage[] = [],
  ): Promise<{ conversationId: string; reply: string }> {
    this.requireConversation(expectedAgentName, message, sourceRef);
    const encoded = encodeImages(images);

    if (!UUID.test(id)) {
      throw new Error("Warm QA requires the raw conversation UUID");
    }

    const binding = this.sessions.binding(id);
    const saved = this.sessions.conversations.get(id);

    if (
      (!binding && !saved) ||
      (saved && saved.agentName !== "qa") ||
      (binding && sourceRef !== undefined && binding.sourceRef !== sourceRef) ||
      (sourceRef !== undefined && !this.sessions.sourceMatches(sourceRef, id)) ||
      (!binding && (!sourceRef || !this.sessions.ownedSource(sourceRef, id)))
    ) {
      throw new Error("QA conversation actor or source does not match");
    }

    const configSnapshot = binding?.configSnapshot ?? saved?.configSnapshot;
    const source = binding?.sourceRef ?? sourceRef;

    if (!configSnapshot || !source) {
      throw new Error("QA conversation requires a saved config and owned source");
    }

    this.requireConfig(configSnapshot, "conversation");
    // A structured report is accepted before its worker publishes a checkpoint.
    // Wait for that exact saved lease; never take an earlier S3 snapshot here.
    await this.waitHeld(id);

    return this.conversation(id, message, source, configSnapshot, encoded);
  }

  async dispatchNext(canAdmit: () => boolean = () => true): Promise<DispatchResult> {
    if (!canAdmit()) {
      return { type: "paused" };
    }

    const configured = JSON.stringify(await loadAgentConfig("qa", this.options.agentConfigRoot));
    this.requireConfig(configured, "structured-qa");
    const observed = await this.preflight();

    if (!observed || !canAdmit()) {
      return { type: "paused" };
    }

    const id = randomUUID();
    const bearerToken = createAttemptCredential();
    const attemptId = randomUUID();
    const attemptToken = createAttemptCredential();

    let yielded = false;

    const reserved = this.sessions.transaction(() => {
      // Recheck the shared slot BEFORE touching a task queue. This transaction
      // includes the task attempt, conversation claim and physical slot lease.
      const slot = this.sessions.slot(observed.workerId);

      if (slot?.state !== observed.state || slot.generation !== observed.generation) {
        return null;
      }

      // A conversation turn that has waited longer than the queued work goes first.
      if (this.nextWaitingTurn() !== null) {
        yielded = true;

        return null;
      }

      const request = this.options.store.reserveNextWorkOrder(
        attemptId,
        digestAttemptCredential(attemptToken),
        "qa",
      );

      if (!request) {
        return null;
      }

      const identity = this.taskConversation(request, configured);

      const lease = this.sessions.reserve(observed, {
        id,
        ...identity,
        credentialDigest: digestAttemptCredential(bearerToken),
        kind: "structured-qa",
        message: null,
        taskAttemptId: attemptId,
      });

      return { lease, request };
    });

    if (yielded) {
      this.options.turns?.ready();

      return { type: "paused" };
    }

    if (!reserved) {
      return this.activeWorkerCount() ? { type: "paused" } : { type: "queue_empty" };
    }

    const { lease, request } = reserved;
    const resultBase = `${this.origin}/tasks/${encodeURIComponent(request.task.id)}/qa-attempts/${attemptId}`;

    const work = v.parse(QA_SESSION_WORK_SCHEMA, {
      ...this.common(lease),
      kind: "structured-qa",
      input: {
        request,
        authorization: { bearerToken: attemptToken },
        runtimeSelection: qaRuntimeSelection(request, { client: "staging", backend: "staging" }),
        resultUrls: {
          passed: `${resultBase}/passed`,
          failed: `${resultBase}/failed`,
          blocked: `${resultBase}/blocked`,
        },
      },
    });

    await this.launch(lease, work, bearerToken);
    const task = this.options.store.getTask(request.task.id);

    if (!task) {
      throw new Error("Reserved QA task disappeared");
    }

    return { type: "started", attemptId, claim: request.claim, task };
  }

  private taskConversation(request: LaunchRequest, configured: string) {
    const { task } = request;

    if (
      (task.source === "agent" || task.source === "slack") &&
      task.sourceId &&
      UUID.test(task.sourceId)
    ) {
      const binding = this.sessions.binding(task.sourceId);
      const saved = this.sessions.conversations.get(task.sourceId);

      if (binding || saved) {
        if (saved && saved.agentName !== "qa") {
          throw new Error("Structured QA source belongs to another agent");
        }

        const configSnapshot = binding?.configSnapshot ?? saved?.configSnapshot;

        if (!configSnapshot) {
          throw new Error("Structured QA conversation has no saved config");
        }

        this.requireConfig(configSnapshot, "structured-qa");

        return {
          conversationId: task.sourceId,
          sourceRef:
            binding?.sourceRef ??
            this.sessions.localSource(task.sourceId) ??
            `conversation:${task.sourceId}`,
          configSnapshot,
        };
      }
    }

    const sourceRef = `task:${task.id}:structured-qa-policy:${STRUCTURED_QA_POLICY_CONTEXT_REVISION}`;
    const binding = this.sessions.bindingForSource(sourceRef);

    return {
      conversationId: binding?.conversationId ?? randomUUID(),
      sourceRef,
      configSnapshot: binding?.configSnapshot ?? configured,
    };
  }

  private async conversation(
    conversationId: string,
    message: string,
    sourceRef: string,
    configSnapshot: string,
    images: readonly EncodedImage[] = [],
  ): Promise<{ conversationId: string; reply: string }> {
    const observed = await this.preflight(true);

    if (!observed) {
      // A slot another invocation holds is busy: the turn waits. A quarantined
      // slot, or one whose physical state failed verification, needs an operator.
      const current = this.sessions.slot(this.options.workerId);

      if (!current || current.state === "quarantined") {
        throw new Error(SLOT_FAULT);
      }

      throw new TurnDeferredError(SLOT_BUSY);
    }

    if (!this.takesFreeSlot(sourceRef, conversationId)) {
      throw new TurnDeferredError(SLOT_BUSY);
    }

    const id = randomUUID();
    const bearerToken = createAttemptCredential();

    let lease: QaSessionLease;

    try {
      lease = this.sessions.reserve(observed, {
        id,
        conversationId,
        sourceRef,
        configSnapshot,
        credentialDigest: digestAttemptCredential(bearerToken),
        kind: "conversation",
        message,
        taskAttemptId: null,
      });
    } catch (error) {
      const current = this.sessions.slot(observed.workerId);

      if (
        observed.state === "idle" &&
        current?.generation === observed.generation &&
        (current.state === "stopping" || current.state === "stopped")
      ) {
        // Shutdown won the atomic reservation after preflight. No invocation
        // was created, so wait for its handoff rather than block this message.
        return this.conversation(conversationId, message, sourceRef, configSnapshot, images);
      }

      if (
        current &&
        current.state !== "quarantined" &&
        (current.generation !== observed.generation || current.state !== observed.state)
      ) {
        // Other work took the slot first; the rolled-back reservation ran nothing.
        throw new TurnDeferredError(SLOT_BUSY, { cause: error });
      }

      throw error;
    }

    // Images live only in this in-memory work, never in the lease record.
    const work = v.parse(QA_SESSION_WORK_SCHEMA, {
      ...this.common(lease),
      kind: "conversation",
      message,
      images: images.length > 0 ? images : undefined,
    });

    const live = await this.launch(lease, work, bearerToken);
    await live.settled;
    const completed = this.sessions.get(lease.id);

    if (
      this.sessions.slot(lease.workerId)?.qaSessionLeaseId === lease.id ||
      completed?.status !== "completed" ||
      completed.reply === null
    ) {
      throw new Error("QA invocation is blocked and needs operator recovery");
    }

    return { conversationId, reply: completed.reply };
  }

  /** Whether a waiting conversation turn would take the slot if it resumed now. */
  admitsWaitingTurn(sourceRef: string): boolean {
    const slot = this.sessions.slot(this.options.workerId);

    return (
      (slot?.state === "stopped" || slot?.state === "idle") && this.nextWaitingTurn() === sourceRef
    );
  }

  /** The waiting turn that goes before any queued QA work, if one does. */
  private nextWaitingTurn(): string | null {
    const head = this.options.turns?.line()[0];

    if (!head) {
      return null;
    }

    const queued = this.options.store.getQueuedEntries().find((entry) => entry.workType === "qa");

    return !queued || head.since <= queued.createdAt ? head.sourceRef : null;
  }

  /** First come, first served for a free slot, except a run's own result recording. */
  private takesFreeSlot(sourceRef: string, conversationId: string): boolean {
    // Recording a requested run's result follows that run. It cannot wait: the
    // turn that requested the run is not retry-safe once QA has run.
    if (this.sessions.latestLease(conversationId)?.kind === "structured-qa") {
      return true;
    }

    const line = this.options.turns?.line() ?? [];

    if (line.some((turn) => turn.sourceRef === sourceRef)) {
      return this.nextWaitingTurn() === sourceRef;
    }

    return (
      line.length === 0 &&
      !this.options.store.getQueuedEntries().some((entry) => entry.workType === "qa")
    );
  }

  private common(lease: QaSessionLease) {
    return {
      leaseId: lease.id,
      conversationId: lease.conversationId,
      configSnapshot: lease.configSnapshot,
      threadId: lease.expectedThreadId,
      version: lease.expectedVersion,
      snapshot: lease.expectedSnapshotJson
        ? v.parse(QA_SESSION_SNAPSHOT_SCHEMA, JSON.parse(lease.expectedSnapshotJson))
        : null,
      bucket: this.options.bucket,
      region: this.options.region,
    };
  }

  private async waitHeld(conversationId: string): Promise<void> {
    const held = this.sessions.heldConversation(conversationId);

    if (!held) {
      return;
    }

    const live = this.live.get(held.id);

    if (
      !live ||
      held.status === "blocked" ||
      this.sessions.slot(held.workerId)?.state === "quarantined"
    ) {
      throw new Error("QA conversation is held for operator recovery");
    }

    await live.settled;

    if (this.sessions.heldConversation(conversationId)) {
      throw new Error("QA conversation did not finish its exact pending invocation");
    }
  }

  private async preflight(waitForIdleStop = false): Promise<WarmQaSlot | null> {
    const slot = this.sessions.slot(this.options.workerId);

    if (
      waitForIdleStop &&
      slot?.state === "stopping" &&
      slot.qaSessionLeaseId === null &&
      slot.attemptId === null
    ) {
      // A message arriving after the shutdown claim waits for provider-confirmed stopped.
      // Reconciliation, not a sleep or a repeated Stop, completes this handoff.
      await new Promise<void>((resolve) => this.idleStopWaiters.add(resolve));

      return this.preflight(true);
    }

    if (!slot || (slot.state !== "stopped" && slot.state !== "idle")) {
      return null;
    }

    const changedDuringPreflight = () => {
      const current = this.sessions.slot(slot.workerId);

      return waitForIdleStop &&
        current?.generation === slot.generation &&
        (current.state === "stopping" || current.state === "stopped")
        ? this.preflight(true)
        : null;
    };

    try {
      const observed = await this.options.control.describeInstance(this.options.instanceId);

      if (!this.isCurrentSlot(slot)) {
        return changedDuringPreflight();
      }

      if (
        !observed ||
        observed.instanceId !== slot.instanceId ||
        observed.state !== (slot.state === "idle" ? "running" : "stopped")
      ) {
        throw new Error("QA physical host state does not match its slot");
      }

      if (slot.state === "idle") {
        const mailbox = await this.options.mailbox.observeWarm(slot.workerId);

        if (!this.isCurrentSlot(slot)) {
          return changedDuringPreflight();
        }

        if (!("inactive" in mailbox) || mailbox.version !== slot.clearedVersion) {
          throw new Error("QA idle mailbox is not the acknowledged inactive version");
        }
      }

      return slot;
    } catch {
      if (this.isCurrentSlot(slot)) {
        this.quarantine(slot);
      }

      return null;
    }
  }

  private async launch(
    lease: QaSessionLease,
    work: QaSessionWork,
    bearerToken: string,
  ): Promise<LiveInvocation> {
    let settle!: () => void;

    const settled = new Promise<void>((resolve) => {
      settle = resolve;
    });

    const live = { work, settled, settle };
    this.live.set(lease.id, live);

    try {
      const version = await this.options.mailbox.publishWarm(
        lease.workerId,
        { leaseId: lease.id, bearerToken },
        this.options.keyArn,
      );

      this.sessions.published(lease, version);

      if (!lease.warmBoot) {
        const started = await this.options.control.startInstance(this.options.instanceId);

        if (started.instanceId !== this.options.instanceId) {
          throw new Error("QA Start did not identify the pinned host");
        }
      }

      this.changed();
    } catch {
      const slot = this.sessions.slot(lease.workerId);

      if (slot?.qaSessionLeaseId === lease.id && slot.generation === lease.generation) {
        this.quarantine(slot);
      }
    }

    return live;
  }

  private quarantine(slot: WarmQaSlot, notify = true): void {
    this.sessions.quarantine(slot.workerId, slot.generation);
    const lease = slot.qaSessionLeaseId ? this.sessions.get(slot.qaSessionLeaseId) : null;

    if (lease?.taskAttemptId) {
      this.options.store.quarantineWorkOrder(lease.taskAttemptId, true);
      this.options.store.blockUnacknowledgedQaAttempt(slot.workerId, slot.generation, lease.id);
    }

    if (slot.qaSessionLeaseId) {
      this.live.get(slot.qaSessionLeaseId)?.settle();
      this.live.delete(slot.qaSessionLeaseId);
    }

    if (notify && slot.state !== "quarantined") {
      this.changed();
    }
  }

  private changed(): void {
    for (const resolve of this.idleStopWaiters) {
      resolve();
    }

    this.idleStopWaiters.clear();
    this.options.stateChanged?.();
  }

  private requireConfig(snapshot: string, mode: "conversation" | "structured-qa"): void {
    const config = parseAgentConfigSnapshot("qa", snapshot);

    if (config.workspace !== "product-qa") {
      throw new Error("Warm QA requires the QA workspace");
    }

    requireAgentInvocation(config, mode);
  }

  private requireConversation(name: string, message: string, sourceRef?: string): void {
    if (
      name !== "qa" ||
      !message.trim() ||
      Buffer.byteLength(message) > CONVERSATION_TEXT_BYTES ||
      (sourceRef !== undefined && (!sourceRef.trim() || sourceRef.length > 512))
    ) {
      throw new Error("Invalid QA agent, message or source binding");
    }
  }

  /** Private worker HTTPS hook only; never install on the public coordinator server. */
  async handle(
    request: IncomingMessage,
    response: ServerResponse,
    pathname: string,
  ): Promise<boolean> {
    const route = /^\/qa-sessions\/([^/]+)\/(work|boot|complete|cleanup|blocked)$/u.exec(pathname);

    if (!route) {
      return false;
    }

    const [, id, action] = route;
    const bearer = /^Bearer ([^\s]+)$/iu.exec(request.headers.authorization ?? "");
    const lease = UUID.test(id) && bearer ? this.sessions.authenticate(id, bearer[1]) : null;

    if (!lease || lease.workerId !== this.options.workerId) {
      this.respond(response, 401);

      return true;
    }

    try {
      if (action === "work" && request.method === "GET") {
        const live = this.live.get(id);

        if (!live) {
          throw new Error("QA credential/work delivery ownership was lost");
        }

        this.sessions.fetchOnce(lease);
        response.once("close", () => {
          if (!response.writableFinished) {
            const slot = this.sessions.slot(lease.workerId);

            if (slot?.qaSessionLeaseId === id) {
              this.quarantine(slot);
            }
          }
        });
        response.writeHead(200, {
          "content-type": "application/json",
          "cache-control": "no-store",
        });
        response.end(JSON.stringify(live.work));

        return true;
      }

      if (action === "work" || request.method !== "POST") {
        this.respond(response, 405);

        return true;
      }

      const body: unknown = JSON.parse(await readBody(request));

      if (action === "boot") {
        const boot = v.parse(BOOT, body);
        this.sessions.boot(lease, boot.workerId, boot.bootId, boot.bootstrapVersion);
      } else if (action === "complete") {
        const result = v.parse(QA_SESSION_RESULT_SCHEMA, body);
        await this.verifyResult(lease, result);
        this.sessions.complete(lease, result);
      } else if (action === "cleanup") {
        const cleanup = v.parse(CLEANUP, body);
        this.sessions.cleanup(lease, cleanup.workerId, cleanup.bootId);
        // Persist releasing before acknowledging, flush before the single clear.
        response.once("finish", () => {
          void this.clearAndRelease(lease);
        });
      } else {
        v.parse(v.strictObject({}), body);
        this.sessions.markWorkerBlocked(lease);
        const slot = this.sessions.slot(lease.workerId);

        if (slot) {
          this.quarantine(slot, false);
        }
      }

      this.changed();
      this.respond(response, 204);
    } catch {
      const slot = this.sessions.slot(lease.workerId);

      if (slot?.qaSessionLeaseId === id) {
        this.quarantine(slot);
      }

      if (!response.headersSent) {
        this.respond(response, 409);
      }
    }

    return true;
  }

  private async verifyResult(lease: QaSessionLease, result: QaSessionResult): Promise<void> {
    const prefix = `sessions/${lease.conversationId}/v${lease.expectedVersion + 1}/${result.threadId}-`;
    const suffix = result.snapshot.key.slice(prefix.length);

    if (
      !result.snapshot.key.startsWith(prefix) ||
      !suffix.endsWith(".jsonl") ||
      !UUID.test(suffix.slice(0, -6)) ||
      (lease.expectedThreadId !== null && lease.expectedThreadId !== result.threadId)
    ) {
      throw new Error("QA result snapshot identity or version does not match");
    }

    const home = await mkdtemp(join(tmpdir(), "factory-qa-checkpoint-"));

    try {
      await this.options.objects.restore(result.snapshot, result.threadId, home);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }

  private async clearAndRelease(lease: QaSessionLease): Promise<void> {
    try {
      const slot = this.sessions.slot(lease.workerId);
      const mailbox = await this.options.mailbox.observeWarm(lease.workerId);

      if (
        slot?.qaSessionLeaseId !== lease.id ||
        slot.generation !== lease.generation ||
        slot.state !== "releasing" ||
        "inactive" in mailbox ||
        mailbox.leaseId !== lease.id ||
        mailbox.version !== slot.bootstrapVersion ||
        !this.sessions.authenticate(lease.id, mailbox.bearerToken)
      ) {
        throw new Error("QA cleanup mailbox no longer belongs to this exact invocation");
      }

      const clearedVersion = await this.options.mailbox.clear(lease.workerId, this.options.keyArn);
      this.sessions.release(lease, clearedVersion);
      this.live.get(lease.id)?.settle();
      this.live.delete(lease.id);
      this.changed();
    } catch {
      const slot = this.sessions.slot(lease.workerId);

      if (slot?.qaSessionLeaseId === lease.id) {
        this.quarantine(slot);
      }
    }
  }

  private respond(response: ServerResponse, status: number): void {
    response.writeHead(status, { "cache-control": "no-store" });
    response.end();
  }
}

function quarantineKey(slot: WarmQaSlot): string {
  return `${slot.workerId}:${slot.generation}:${slot.qaSessionLeaseId ?? "none"}`;
}

async function readBody(request: IncomingMessage): Promise<string> {
  if (!request.headers["content-type"]?.startsWith("application/json")) {
    throw new Error("QA lifecycle requires JSON");
  }

  const chunks: Uint8Array[] = [];
  let size = 0;

  // SAFETY: IncomingMessage emits Buffer chunks and this handler never calls setEncoding.
  for await (const chunk of request as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;

    if (size > CONVERSATION_TEXT_BYTES + 16_384) {
      throw new Error("QA lifecycle body exceeds its limit");
    }

    chunks.push(chunk);
  }

  return Buffer.concat(chunks).toString("utf8");
}

type EncodedImage = { readonly name: string; readonly data: string };

function encodeImages(images: readonly TurnImage[]): EncodedImage[] {
  let total = 0;

  const encoded = images.map((image) => {
    total += image.bytes.length;

    if (!imageMimeType(image.bytes)) {
      throw new Error("QA conversation image is invalid");
    }

    return { name: image.name.slice(0, 200) || "image", data: image.bytes.toString("base64") };
  });

  if (images.length > CLOUD_TURN_IMAGE_COUNT || total > QA_TURN_IMAGES_BYTES) {
    throw new Error("QA conversation images exceed the operating bound");
  }

  return encoded;
}
