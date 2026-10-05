import { digestAttemptCredential } from "../attempt-credential.ts";
import { setTimeout } from "node:timers/promises";
import type { WarmBootstrapObservation } from "../worker/ssm-bootstrap.ts";
import * as v from "valibot";

const pin = v.pipe(v.string(), v.regex(/^[a-zA-Z0-9_-]{1,128}$/u));

const instance = v.pipe(v.string(), v.regex(/^i-[a-f0-9]{17}$/u));

const positive = v.pipe(v.number(), v.safeInteger(), v.minValue(1));

export const RECOVERY_IDENTITY = v.strictObject({
  coordinatorInstanceId: instance,
  workerInstanceId: instance,
  workerId: v.pipe(v.string(), v.regex(/^slot-[1-9][0-9]*$/u)),
  generation: positive,
  leaseId: pin,
  attemptId: pin,
  taskId: pin,
  taskVersion: positive,
  bootstrapVersion: positive,
  bootId: pin,
  expectedOsBootId: v.pipe(v.string(), v.regex(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u)),
  conversationId: pin,
  conversationVersion: positive,
  threadId: pin,
  image: v.pipe(v.string(), v.regex(/^[a-z0-9][a-z0-9.:/-]*@sha256:[a-f0-9]{64}$/u)),
  region: v.pipe(v.string(), v.regex(/^[a-z]{2}(?:-gov)?-[a-z]+-[0-9]+$/u)),
  agentRunRoot: v.pipe(v.string(), v.regex(/^\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+$/u)),
});

export type RecoveryIdentity = v.InferOutput<typeof RECOVERY_IDENTITY>;

export interface RecoveryProof {
  readonly nativeCommandId: string;
  readonly fenceCommandId: string;
}

export interface RecoveryInspection {
  readonly credentialDigest: string;
  readonly alreadyRecovered: boolean;
  readonly clearedVersion: number | null;
}

export interface FinalizedRecovery {
  readonly alreadyRecovered: boolean;
  readonly mailboxClearedVersion: number;
}

/** Only proof obtained in this invocation can authorize stopping a running host. */
export interface NativeCleanupProof {
  readonly commandId: string;
  readonly source: "fresh" | "replayed";
}

/** Production adapters own SSM host operations and offline SQLite finalization. */
export interface RecoveryPorts {
  fence(): Promise<{ commandId: string }>;
  inspect(): Promise<RecoveryInspection>;
  nativeCleanup(): Promise<NativeCleanupProof>;
  describeWorker(): Promise<{ instanceId: string; state: string } | null>;
  stopWorker(): Promise<void>;
  observeMailbox(): Promise<WarmBootstrapObservation>;
  clearMailbox(): Promise<number>;
  finalize(version: number, proof: RecoveryProof): Promise<FinalizedRecovery>;
}

/** No restart/replay on either success or failure. All uncertainty is fail-closed. */
export async function recoverFailedQa(identity: RecoveryIdentity, ports: RecoveryPorts) {
  let stage = "preflight";
  const proof = { fenceCommandId: "", nativeCommandId: "" };

  try {
    v.parse(RECOVERY_IDENTITY, identity);

    if (identity.coordinatorInstanceId === identity.workerInstanceId) {
      throw new Error();
    }

    stage = "fence";
    proof.fenceCommandId = (await ports.fence()).commandId;
    stage = "inspect";
    const inspection = await ports.inspect();
    stage = "native";
    const native = await ports.nativeCleanup();
    proof.nativeCommandId = native.commandId;
    stage = "stop";
    let observed = await ports.describeWorker();

    if (
      observed?.instanceId !== identity.workerInstanceId ||
      (native.source !== "fresh" && observed.state !== "stopped")
    ) {
      // Replayed proof may continue an already-stopped recovery, never stop a restarted host.
      throw new Error();
    }

    if (observed.state === "running") {
      // Never retry a Stop submission. A later invocation first observes Describe.
      await ports.stopWorker();
      observed = await ports.describeWorker();
    }

    const stopDeadline = Date.now() + 180_000;

    while (observed?.instanceId === identity.workerInstanceId && observed.state === "stopping") {
      if (Date.now() >= stopDeadline) {
        throw new Error();
      }

      // eslint-disable-next-line no-await-in-loop -- synchronize exact EC2 state; never repeat Stop
      await setTimeout(1000);
      // eslint-disable-next-line no-await-in-loop -- independent stopped proof from Describe, not Stop response
      observed = await ports.describeWorker();
    }

    if (observed?.instanceId !== identity.workerInstanceId || observed.state !== "stopped") {
      throw new Error();
    }

    stage = "mailbox";
    const mailbox = await ports.observeMailbox();
    let clearedVersion: number;

    if ("inactive" in mailbox) {
      clearedVersion = mailbox.version;

      if (inspection.alreadyRecovered && clearedVersion !== inspection.clearedVersion) {
        throw new Error();
      }
    } else {
      if (
        inspection.alreadyRecovered ||
        mailbox.version !== identity.bootstrapVersion ||
        mailbox.leaseId !== identity.leaseId ||
        digestAttemptCredential(mailbox.bearerToken) !== inspection.credentialDigest
      ) {
        throw new Error();
      }

      clearedVersion = await ports.clearMailbox();
      const readback = await ports.observeMailbox();

      if (!("inactive" in readback) || readback.version !== clearedVersion) {
        throw new Error();
      }
    }

    if (!Number.isSafeInteger(clearedVersion) || clearedVersion <= identity.bootstrapVersion) {
      throw new Error();
    }

    const stopped = await ports.describeWorker();

    if (stopped?.instanceId !== identity.workerInstanceId || stopped.state !== "stopped") {
      throw new Error();
    }

    stage = "finalize";
    const finalized = await ports.finalize(clearedVersion, proof);

    return {
      ...identity,
      stage: "complete" as const,
      ...proof,
      ...finalized,
      nativeBackupPath: `/var/lib/product-factory-qa/recovery/${identity.conversationId}/${identity.expectedOsBootId}/cache`,
      coordinatorBackupPath: `/etc/factory/deployment/qa-recovery-${identity.leaseId}/factory.sqlite`,
      maintenanceHeld: true,
      next: "Review receipt; reverify stopped EC2/inactive mailbox/native preparation before explicit coordinator fence release and deployment. No automatic restart.",
    };
  } catch {
    // Do not attach a cause: SDK/SQLite/host errors may contain private bodies.
    throw new Error(`Recovery ${stage} refused or uncertain; keep quarantine and maintenance held`);
  }
}
