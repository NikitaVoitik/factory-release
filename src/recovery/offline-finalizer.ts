import { and, eq, inArray, isNotNull, isNull, ne, or } from "drizzle-orm";
import * as v from "valibot";
import { WORKER_LAUNCH_REQUEST_SCHEMA } from "../dispatcher/local-software-process-launcher.ts";
import type { FactoryDatabase } from "../persistence/database.ts";
import { QaSessionStore } from "../persistence/qa-session-store.ts";
import {
  attempts,
  conversationSessions,
  qaSessionLeases,
  queueEntries,
  reusableWorkers,
  slackThreads,
  tasks,
  workOrders,
} from "../persistence/schema.ts";
import type { RecoveryIdentity, RecoveryProof } from "./failed-qa.ts";

const REPLY =
  "Operator retired failed fetched QA lease after verified native cleanup, stopped EC2 and inactive mailbox; no replay.";

const commandId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;

function guarded(database: FactoryDatabase, identity: RecoveryIdentity) {
  const sessions = new QaSessionStore(database);
  const slot = sessions.slot(identity.workerId);
  const lease = sessions.get(identity.leaseId);
  const attempt = database.select().from(attempts).where(eq(attempts.id, identity.attemptId)).get();
  const task = database.select().from(tasks).where(eq(tasks.id, identity.taskId)).get();

  const order = database
    .select()
    .from(workOrders)
    .where(eq(workOrders.attemptId, identity.attemptId))
    .get();

  const saved = sessions.conversations.get(identity.conversationId);
  const binding = sessions.binding(identity.conversationId);
  const terminal = lease?.status === "completed" && lease.reply === REPLY;

  if (
    !slot ||
    !lease ||
    !attempt ||
    !task ||
    !order ||
    !saved ||
    !binding ||
    slot.instanceId !== identity.workerInstanceId ||
    slot.generation !== identity.generation ||
    slot.attemptId !== null ||
    lease.workerId !== identity.workerId ||
    lease.generation !== identity.generation ||
    lease.kind !== "structured-qa" ||
    lease.taskAttemptId !== identity.attemptId ||
    !lease.fetched ||
    lease.conversationId !== identity.conversationId ||
    lease.expectedVersion !== identity.conversationVersion ||
    lease.expectedThreadId !== identity.threadId ||
    attempt.taskId !== identity.taskId ||
    attempt.workType !== "qa" ||
    !["blocked", "failed"].includes(attempt.status) ||
    attempt.finishedAt === null ||
    task.state !== "blocked" ||
    task.version !== identity.taskVersion ||
    order.taskId !== identity.taskId ||
    order.status !== "quarantined" ||
    saved.agentName !== "qa" ||
    saved.version !== identity.conversationVersion ||
    saved.threadId !== identity.threadId ||
    saved.configSnapshot !== lease.configSnapshot ||
    JSON.stringify(saved.snapshot) !== lease.expectedSnapshotJson ||
    binding.agentName !== "qa" ||
    binding.sourceRef !== lease.sourceRef ||
    binding.configSnapshot !== lease.configSnapshot ||
    (terminal
      ? slot.state !== "stopped" ||
        slot.qaSessionLeaseId !== null ||
        slot.bootId !== null ||
        slot.bootstrapVersion !== null ||
        slot.lastBootId !== identity.bootId ||
        slot.clearedVersion === null ||
        slot.clearedVersion <= identity.bootstrapVersion ||
        saved.status !== "idle" ||
        saved.claimId !== null
      : slot.state !== "quarantined" ||
        slot.qaSessionLeaseId !== identity.leaseId ||
        slot.bootId !== identity.bootId ||
        slot.bootstrapVersion !== identity.bootstrapVersion ||
        (slot.clearedVersion !== null && slot.clearedVersion >= identity.bootstrapVersion) ||
        lease.status !== "blocked" ||
        lease.reply !== null ||
        saved.status !== "blocked" ||
        saved.claimId !== identity.leaseId)
  ) {
    throw new Error("Recovery ownership guards failed");
  }

  // The immutable launch snapshot was captured before startClaim advanced the
  // task. Bind it to the consumed reservation, not to today's terminal version.
  const queue = database
    .select()
    .from(queueEntries)
    .where(eq(queueEntries.id, attempt.queueEntryId))
    .get();

  let reservation;

  try {
    reservation = v.parse(WORKER_LAUNCH_REQUEST_SCHEMA, JSON.parse(order.snapshotJson));
  } catch {
    throw new Error("Recovery reservation guards failed");
  }

  if (
    !queue ||
    queue.taskId !== identity.taskId ||
    queue.workType !== attempt.workType ||
    queue.status !== "consumed" ||
    queue.claimId === null ||
    queue.claimedAt === null ||
    queue.consumedAt === null ||
    reservation.attemptId !== attempt.id ||
    reservation.task.id !== identity.taskId ||
    reservation.claim.taskId !== identity.taskId ||
    reservation.claim.workType !== attempt.workType ||
    reservation.claim.id !== attempt.queueEntryId ||
    reservation.claim.claimId !== queue.claimId ||
    reservation.claim.createdAt !== queue.createdAt ||
    reservation.claim.claimedAt !== queue.claimedAt ||
    reservation.claim.consumedAt !== null ||
    (reservation.claim.notionTriggerStatus ?? null) !== queue.notionTriggerStatus ||
    reservation.task.state !== "qa_queued" ||
    reservation.task.version !== reservation.claim.taskVersion ||
    reservation.task.queueEntry?.id !== queue.id ||
    reservation.task.queueEntry.workType !== queue.workType ||
    reservation.task.activeAttempt !== null
  ) {
    throw new Error("Recovery reservation guards failed");
  }

  // Admission is held offline. Do not hide unrelated live reservations in the DB.
  if (
    database
      .select({ id: tasks.id })
      .from(tasks)
      .where(inArray(tasks.state, ["implementing", "in_qa"]))
      .get() ||
    database
      .select({ id: conversationSessions.id })
      .from(conversationSessions)
      .where(
        and(
          ne(conversationSessions.id, identity.conversationId),
          or(ne(conversationSessions.status, "idle"), isNotNull(conversationSessions.claimId)),
        ),
      )
      .get() ||
    database
      .select({ id: attempts.id })
      .from(attempts)
      .where(eq(attempts.status, "running"))
      .get() ||
    database
      .select({ id: queueEntries.id })
      .from(queueEntries)
      .where(or(eq(queueEntries.status, "queued"), eq(queueEntries.status, "claimed")))
      .get() ||
    database
      .select({ id: qaSessionLeases.id })
      .from(qaSessionLeases)
      .where(or(eq(qaSessionLeases.status, "reserved"), eq(qaSessionLeases.status, "running")))
      .get() ||
    database
      .select({ id: slackThreads.id })
      .from(slackThreads)
      .where(inArray(slackThreads.state, ["selecting", "executing", "posting"]))
      .get() ||
    database
      .select({ id: reusableWorkers.workerId })
      .from(reusableWorkers)
      .where(
        and(ne(reusableWorkers.workerId, identity.workerId), ne(reusableWorkers.state, "stopped")),
      )
      .get()
  ) {
    throw new Error("Recovery requires no live work");
  }

  return { sessions, slot, lease, terminal };
}

export function inspectFailedQa(database: FactoryDatabase, identity: RecoveryIdentity) {
  return database.$client
    .transaction(() => {
      const current = guarded(database, identity);

      return {
        credentialDigest: current.lease.credentialDigest,
        alreadyRecovered: current.terminal,
        clearedVersion: current.slot.clearedVersion,
      };
    })
    .immediate();
}

/** Caller holds deployment lock, persistent maintenance, stopped supervisor and verified backup. */
export function finalizeFailedQa(
  database: FactoryDatabase,
  identity: RecoveryIdentity,
  clearedVersion: number,
  proof: RecoveryProof,
) {
  if (
    !commandId.test(proof.nativeCommandId) ||
    !commandId.test(proof.fenceCommandId) ||
    !Number.isSafeInteger(clearedVersion) ||
    clearedVersion <= identity.bootstrapVersion
  ) {
    throw new Error("Invalid recovery proof");
  }

  return database.$client
    .transaction(() => {
      const current = guarded(database, identity);

      if (current.terminal) {
        if (current.slot.clearedVersion !== clearedVersion) {
          throw new Error("Recovery replay version mismatch");
        }

        return { alreadyRecovered: true, mailboxClearedVersion: clearedVersion };
      }

      current.sessions.conversations.recover(
        identity.conversationId,
        identity.conversationVersion,
        identity.leaseId,
      );

      const retired = database
        .update(qaSessionLeases)
        .set({ status: "completed", reply: REPLY })
        .where(
          and(
            eq(qaSessionLeases.id, identity.leaseId),
            eq(qaSessionLeases.workerId, identity.workerId),
            eq(qaSessionLeases.generation, identity.generation),
            eq(qaSessionLeases.status, "blocked"),
            eq(qaSessionLeases.fetched, true),
            eq(qaSessionLeases.taskAttemptId, identity.attemptId),
            isNull(qaSessionLeases.reply),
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
          lastBootId: identity.bootId,
          bootstrapVersion: null,
          clearedVersion,
          updatedAt: new Date().toISOString(),
        })
        .where(
          and(
            eq(reusableWorkers.workerId, identity.workerId),
            eq(reusableWorkers.instanceId, identity.workerInstanceId),
            eq(reusableWorkers.generation, identity.generation),
            eq(reusableWorkers.state, "quarantined"),
            eq(reusableWorkers.qaSessionLeaseId, identity.leaseId),
            eq(reusableWorkers.bootId, identity.bootId),
            eq(reusableWorkers.bootstrapVersion, identity.bootstrapVersion),
            isNull(reusableWorkers.attemptId),
            eq(reusableWorkers.updatedAt, current.slot.updatedAt),
          ),
        )
        .run();

      if (retired.changes !== 1 || stopped.changes !== 1) {
        throw new Error("Recovery CAS failed");
      }

      return { alreadyRecovered: false, mailboxClearedVersion: clearedVersion };
    })
    .immediate();
}
