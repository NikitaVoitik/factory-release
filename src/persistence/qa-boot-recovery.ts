import { and, eq, isNull } from "drizzle-orm";
import { digestAttemptCredential } from "../attempt-credential.ts";
import type { Ec2WorkerControlPlane } from "../dispatcher/ec2-worker-control-plane.ts";
import type { WorkerBootstrapMailbox } from "../worker/ssm-bootstrap.ts";
import type { FactoryDatabase } from "./database.ts";
import { QaSessionStore } from "./qa-session-store.ts";
import {
  attempts,
  qaReports,
  qaSessionLeases,
  reusableWorkers,
  tasks,
  workOrders,
} from "./schema.ts";
import { TaskStore } from "./task-store.ts";

export interface QaBootRecoveryOptions {
  readonly database: FactoryDatabase;
  readonly control: Pick<Ec2WorkerControlPlane, "describeInstance">;
  readonly mailbox: Pick<WorkerBootstrapMailbox, "observeWarm" | "clear">;
  readonly keyArn: string;
  readonly workerId: string;
  readonly instanceId: string;
  readonly generation: number;
  readonly leaseId: string;
  readonly attemptId: string;
  readonly bootstrapVersion: number;
  readonly taskVersion: number;
}

export interface QaBootRecoveryResult {
  readonly workerId: string;
  readonly instanceId: string;
  readonly generation: number;
  readonly leaseId: string;
  readonly attemptId: string;
  readonly taskId: string;
  readonly conversationId: string;
  readonly taskVersion: number;
  readonly mailboxClearedVersion: number;
  readonly checkpointPreserved: true;
  readonly alreadyRecovered: boolean;
}

const RECOVERY_REPLY = "Operator recovered an unacknowledged cold boot; no invocation executed.";

/**
 * Offline operator recovery, never a QA result or admission restart.
 * Caller must hold the deployment lock, pause admission, exclusively stop the
 * coordinator supervisor, physically stop the worker, and back up the offline DB.
 * Run from an immutable image against that mounted DB. Task version is the
 * current expected version, including for a read-only terminal replay.
 */
export async function recoverUnacknowledgedQaBoot(
  options: QaBootRecoveryOptions,
): Promise<QaBootRecoveryResult> {
  // Do not propagate provider, database, or configuration exception bodies.
  try {
    return await recover(options);
  } catch {
    throw new Error("Unacknowledged QA boot recovery refused or uncertain; keep admission paused");
  }
}

async function recover(options: QaBootRecoveryOptions): Promise<QaBootRecoveryResult> {
  const { database, control, mailbox, workerId, instanceId, generation, leaseId, attemptId } =
    options;

  const sessions = new QaSessionStore(database);
  const clearedVersion = options.bootstrapVersion + 1;

  if (
    !Number.isSafeInteger(generation) ||
    generation < 1 ||
    !Number.isSafeInteger(options.bootstrapVersion) ||
    options.bootstrapVersion < 1 ||
    !Number.isSafeInteger(clearedVersion) ||
    !Number.isSafeInteger(options.taskVersion) ||
    options.taskVersion < 1
  ) {
    throw new Error("Invalid recovery versions");
  }

  const guardedState = () => {
    const slot = sessions.slot(workerId);
    const lease = sessions.get(leaseId);
    const attempt = database.select().from(attempts).where(eq(attempts.id, attemptId)).get();

    const order = database
      .select({
        taskId: workOrders.taskId,
        status: workOrders.status,
      })
      .from(workOrders)
      .where(eq(workOrders.attemptId, attemptId))
      .get();

    const task = attempt && database.select().from(tasks).where(eq(tasks.id, attempt.taskId)).get();

    const report = database
      .select({ attemptId: qaReports.attemptId })
      .from(qaReports)
      .where(eq(qaReports.attemptId, attemptId))
      .get();

    const terminal = lease?.status === "completed" && lease.reply === RECOVERY_REPLY;

    if (
      !slot ||
      !lease ||
      !attempt ||
      !order ||
      !task ||
      slot.instanceId !== instanceId ||
      slot.generation !== generation ||
      slot.bootId !== null ||
      slot.attemptId !== null ||
      lease.workerId !== workerId ||
      lease.generation !== generation ||
      lease.kind !== "structured-qa" ||
      lease.taskAttemptId !== attemptId ||
      lease.fetched ||
      lease.warmBoot ||
      report ||
      attempt.workType !== "qa" ||
      attempt.resultDigest !== null ||
      order.taskId !== task.id ||
      order.status !== "quarantined" ||
      task.version !== options.taskVersion ||
      (attempt.status !== "running" && attempt.status !== "blocked") ||
      task.state !== (attempt.status === "running" ? "in_qa" : "blocked") ||
      (terminal
        ? slot.state !== "stopped" ||
          slot.qaSessionLeaseId !== null ||
          slot.bootstrapVersion !== null ||
          slot.clearedVersion !== clearedVersion ||
          attempt.status !== "blocked"
        : slot.state !== "quarantined" ||
          slot.qaSessionLeaseId !== leaseId ||
          slot.bootstrapVersion !== options.bootstrapVersion ||
          lease.status !== "blocked" ||
          lease.reply !== null ||
          (slot.clearedVersion !== null && slot.clearedVersion >= options.bootstrapVersion))
    ) {
      throw new Error("Recovery ownership or execution guards failed");
    }

    const binding = sessions.binding(lease.conversationId);
    const saved = sessions.conversations.get(lease.conversationId);

    if (
      !binding ||
      binding.agentName !== "qa" ||
      binding.sourceRef !== lease.sourceRef ||
      binding.configSnapshot !== lease.configSnapshot ||
      (lease.expectedVersion === 0
        ? saved !== null || lease.expectedThreadId !== null || lease.expectedSnapshotJson !== null
        : lease.expectedVersion < 1 ||
          !saved ||
          saved.agentName !== "qa" ||
          saved.version !== lease.expectedVersion ||
          saved.threadId !== lease.expectedThreadId ||
          saved.configSnapshot !== lease.configSnapshot ||
          JSON.stringify(saved.snapshot) !== lease.expectedSnapshotJson ||
          saved.status !== (terminal ? "idle" : "blocked") ||
          saved.claimId !== (terminal ? null : leaseId))
    ) {
      throw new Error("Recovery checkpoint guards failed");
    }

    return { lease, attempt, task, terminal };
  };

  const requireStopped = async () => {
    const observation = await control.describeInstance(instanceId);

    if (observation?.instanceId !== instanceId || observation.state !== "stopped") {
      throw new Error("Recovery requires a stopped worker");
    }
  };

  const initial = sessions.transaction(guardedState);
  await requireStopped();
  const observed = await mailbox.observeWarm(workerId);

  if ("inactive" in observed) {
    if (observed.version !== clearedVersion) {
      throw new Error("Recovery inactive mailbox version does not match");
    }
  } else {
    if (
      initial.terminal ||
      observed.leaseId !== leaseId ||
      observed.version !== options.bootstrapVersion ||
      digestAttemptCredential(observed.bearerToken) !== initial.lease.credentialDigest
    ) {
      throw new Error("Recovery active mailbox ownership does not match");
    }

    // Exactly one non-idempotent write; an uncertain response exits before DB mutation.
    const writtenVersion = await mailbox.clear(workerId, options.keyArn);

    if (writtenVersion !== clearedVersion) {
      throw new Error("Recovery mailbox clear version does not match");
    }

    const readback = await mailbox.observeWarm(workerId);

    if (!("inactive" in readback) || readback.version !== clearedVersion) {
      throw new Error("Recovery mailbox clear is not verified");
    }
  }

  await requireStopped();

  return sessions.transaction(() => {
    const current = guardedState();
    let taskVersion = current.task.version;

    if (!current.terminal) {
      if (current.lease.expectedVersion > 0) {
        sessions.conversations.recover(
          current.lease.conversationId,
          current.lease.expectedVersion,
          leaseId,
        );
      }

      if (current.attempt.status === "running") {
        const failed = new TaskStore(database).failAttempt(current.task.id, attemptId, "qa");

        if (!failed.accepted || failed.task.state !== "blocked") {
          throw new Error("Recovery task blocking was not accepted");
        }

        taskVersion = failed.task.version;
      }

      const retired = database
        .update(qaSessionLeases)
        .set({ status: "completed", reply: RECOVERY_REPLY })
        .where(
          and(
            eq(qaSessionLeases.id, leaseId),
            eq(qaSessionLeases.workerId, workerId),
            eq(qaSessionLeases.generation, generation),
            eq(qaSessionLeases.status, "blocked"),
            eq(qaSessionLeases.fetched, false),
            eq(qaSessionLeases.warmBoot, false),
          ),
        )
        .run();

      const stopped = database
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
            eq(reusableWorkers.workerId, workerId),
            eq(reusableWorkers.instanceId, instanceId),
            eq(reusableWorkers.generation, generation),
            eq(reusableWorkers.state, "quarantined"),
            eq(reusableWorkers.qaSessionLeaseId, leaseId),
            eq(reusableWorkers.bootstrapVersion, options.bootstrapVersion),
            isNull(reusableWorkers.bootId),
            isNull(reusableWorkers.attemptId),
          ),
        )
        .run();

      const blocked = database
        .select({ status: attempts.status })
        .from(attempts)
        .where(eq(attempts.id, attemptId))
        .get();

      if (retired.changes !== 1 || stopped.changes !== 1 || blocked?.status !== "blocked") {
        throw new Error("Recovery mutation guards failed");
      }
    }

    return {
      workerId,
      instanceId,
      generation,
      leaseId,
      attemptId,
      taskId: current.task.id,
      conversationId: current.lease.conversationId,
      taskVersion,
      mailboxClearedVersion: clearedVersion,
      checkpointPreserved: true,
      alreadyRecovered: current.terminal,
    };
  });
}
