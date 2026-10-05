import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { parseArgs } from "node:util";
import { setTimeout } from "node:timers/promises";
import { DescribeInstancesCommand, EC2Client, StopInstancesCommand } from "@aws-sdk/client-ec2";
import { GetCommandInvocationCommand, SendCommandCommand, SSMClient } from "@aws-sdk/client-ssm";
import * as v from "valibot";
import { WorkerBootstrapMailbox } from "../worker/ssm-bootstrap.ts";
import {
  RECOVERY_IDENTITY,
  recoverFailedQa,
  type RecoveryIdentity,
  type RecoveryProof,
  type NativeCleanupProof,
} from "./failed-qa.ts";

const commandIdentifier = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;

const inspectionSchema = v.strictObject({
  credentialDigest: v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/u)),
  alreadyRecovered: v.boolean(),
  clearedVersion: v.nullable(v.pipe(v.number(), v.safeInteger(), v.minValue(1))),
});

const finalizedSchema = v.strictObject({
  alreadyRecovered: v.boolean(),
  mailboxClearedVersion: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
});

const fenceSchema = v.strictObject({
  fenceHeld: v.literal(true),
  coordinatorOffline: v.literal(true),
  admissionPaused: v.literal(true),
  backupVerified: v.literal(true),
});

interface OfflineRecoveryInput {
  readonly identity: RecoveryIdentity;
  readonly clearedVersion?: number;
  readonly proof?: RecoveryProof;
}

function encode(value: RecoveryIdentity | OfflineRecoveryInput) {
  return Buffer.from(JSON.stringify(value) + "\n").toString("base64");
}

function coordinatorCommand(
  identity: RecoveryIdentity,
  action: string,
  input: OfflineRecoveryInput,
  fingerprint: string,
) {
  const files = ["failed-qa.ts", "offline-finalizer.ts", "offline-cli.ts", "coordinator-host.sh"];

  const writes = files
    .map(
      (name) =>
        `printf '%s' '${gzipSync(readFileSync(new URL(name, import.meta.url))).toString("base64")}' | base64 -d | gzip -d > "$d/${name}"`,
    )
    .join("\n");

  return `set -eu\numask 077\nexec 2>/dev/null\nd=$(mktemp -d /etc/factory/deployment/recovery-source-XXXXXXXX)\n${writes}\nprintf '%s' '${encode(identity)}' | base64 -d > "$d/identity.json"\nprintf '%s' '${encode(input)}' | base64 -d > "$d/input.json"\nprintf '%s' '${fingerprint}' > "$d/migration-fingerprint"\nbash "$d/coordinator-host.sh" '${action}' '${identity.image}' "$d" '${identity.leaseId}'`;
}

/** Standalone approved-source command; SDK standard credential/endpoint chain. */
export async function runRecoveryCli(args: readonly string[], write: (line: string) => void) {
  let identity: RecoveryIdentity;
  let nativeId: string | undefined;
  let fenceId: string | undefined;
  let keyArn: string;
  let plan: boolean;
  let fingerprint: string;

  try {
    const { values } = parseArgs({
      args: [...args],
      strict: true,
      options: {
        identity: { type: "string" },
        plan: { type: "boolean" },
        execute: { type: "boolean" },
        "key-arn": { type: "string" },
        "native-command-id": { type: "string" },
        "fence-command-id": { type: "string" },
      },
    });

    if (!values.identity || Boolean(values.plan) === Boolean(values.execute)) {
      throw new Error();
    }

    identity = v.parse(RECOVERY_IDENTITY, JSON.parse(readFileSync(values.identity, "utf8")));

    if (identity.coordinatorInstanceId === identity.workerInstanceId) {
      throw new Error();
    }

    nativeId = values["native-command-id"];
    fenceId = values["fence-command-id"];

    if (
      (nativeId && !commandIdentifier.test(nativeId)) ||
      (fenceId && !commandIdentifier.test(fenceId))
    ) {
      throw new Error();
    }

    keyArn = values["key-arn"] ?? "";
    plan = Boolean(values.plan);

    if (
      keyArn &&
      !/^arn:aws(?:-us-gov|-cn)?:kms:[a-z0-9-]+:[0-9]{12}:key\/[a-zA-Z0-9-]+$/u.test(keyArn)
    ) {
      throw new Error();
    }

    fingerprint = values.plan
      ? ""
      : execFileSync(
          process.execPath,
          [fileURLToPath(new URL("../deployment/image-check.ts", import.meta.url)), "fingerprint"],
          { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
        ).trim();

    if (!values.plan && !/^[a-f0-9]{64}$/u.test(fingerprint)) {
      throw new Error();
    }
  } catch {
    throw new Error(
      "Recovery preflight refused; use --identity <public-pins.json> (--plan|--execute)",
    );
  }

  if (plan) {
    write(
      JSON.stringify({
        ...identity,
        plan: true,
        maintenanceRequired: true,
        steps: [
          "fence-and-backup",
          "exact-native-idle-proof-and-cache-quarantine",
          "exact-ec2-stop-and-describe",
          "inactive-mailbox-readback",
          "offline-cas",
        ],
        automaticRestart: false,
      }),
    );

    return;
  }

  const ssm = new SSMClient({ region: identity.region, maxAttempts: 1 });
  const ec2 = new EC2Client({ region: identity.region, maxAttempts: 1 });
  const mailbox = new WorkerBootstrapMailbox({ region: identity.region });
  const proofRefs = { nativeCommandId: "", fenceCommandId: "" };

  const base = {
    workerId: identity.workerId,
    generation: identity.generation,
    leaseId: identity.leaseId,
  };

  const emit = (stage: string, status: string, commandId?: string) =>
    write(
      JSON.stringify({
        ...base,
        stage,
        status,
        commandId,
        maintenanceRequired: true,
        maintenanceHeld: proofRefs.fenceCommandId ? true : undefined,
      }),
    );

  const observeCommand = async (instanceId: string, commandId: string, stage: string) => {
    const deadline = Date.now() + 180_000;

    for (;;) {
      let result;

      try {
        // eslint-disable-next-line no-await-in-loop -- observe same durable command, never resubmit
        result = await ssm.send(
          new GetCommandInvocationCommand({ InstanceId: instanceId, CommandId: commandId }),
          { abortSignal: AbortSignal.timeout(30_000) },
        );
      } catch (error) {
        if (!(error instanceof Error) || error.name !== "InvocationDoesNotExist")
        // eslint-disable-next-line preserve-caught-error -- provider causes may contain private payloads
        {
          throw new Error("Observation uncertain", { cause: error });
        }
      }

      if (result?.Status === "Success") {
        if (
          result.InstanceId !== instanceId ||
          result.CommandId !== commandId ||
          result.ResponseCode !== 0
        ) {
          throw new Error();
        }

        emit(stage, "verified", commandId);

        const output: unknown = JSON.parse(result.StandardOutputContent ?? "");

        return output;
      }

      if (result?.Status && !["Pending", "InProgress", "Delayed"].includes(result.Status)) {
        emit(stage, "refused-or-uncertain", commandId);
        throw new Error();
      }

      if (Date.now() >= deadline) {
        emit(stage, "wait-expired-observe-same-command", commandId);
        throw new Error();
      }

      // eslint-disable-next-line no-await-in-loop -- synchronize SSM completion, not a test delay
      await setTimeout(1000);
    }
  };

  const command = async (
    instanceId: string,
    stage: string,
    script: string,
    previousId?: string,
  ) => {
    let commandId = previousId;

    if (!commandId) {
      try {
        const submitted = await ssm.send(
          new SendCommandCommand({
            InstanceIds: [instanceId],
            DocumentName: "AWS-RunShellScript",
            Parameters: { commands: [script], executionTimeout: ["150"] },
            TimeoutSeconds: 60,
            Comment: `Factory failed QA recovery ${stage} ${identity.leaseId}`,
          }),
          { abortSignal: AbortSignal.timeout(30_000) },
        );

        commandId = submitted.Command?.CommandId;

        if (!commandId || !commandIdentifier.test(commandId)) {
          throw new Error();
        }
      } catch {
        emit(stage, "submission-uncertain-inspect-ssm-history");
        throw new Error();
      }

      // Receipt precedes polling; lost completion can be observed without resubmission.
      emit(stage, "submitted", commandId);
    }

    return { commandId, output: await observeCommand(instanceId, commandId, stage) };
  };

  const describe = async () => {
    const result = await ec2.send(
      new DescribeInstancesCommand({ InstanceIds: [identity.workerInstanceId] }),
      { abortSignal: AbortSignal.timeout(30_000) },
    );

    const instances =
      result.Reservations?.flatMap((reservation) => reservation.Instances ?? []) ?? [];

    if (
      instances.length !== 1 ||
      instances[0]?.InstanceId !== identity.workerInstanceId ||
      !instances[0].State?.Name
    ) {
      return null;
    }

    return { instanceId: instances[0].InstanceId, state: instances[0].State.Name };
  };

  try {
    const receipt = await recoverFailedQa(identity, {
      fence: async () => {
        const result = await command(
          identity.coordinatorInstanceId,
          "fence",
          coordinatorCommand(identity, "fence", { identity }, fingerprint),
          fenceId,
        );

        v.parse(fenceSchema, result.output);
        proofRefs.fenceCommandId = result.commandId;

        emit("fence", "maintenance-held", result.commandId);

        return { commandId: result.commandId };
      },
      inspect: async () => {
        const result = await command(
          identity.coordinatorInstanceId,
          "inspect",
          coordinatorCommand(identity, "inspect", { identity }, fingerprint),
        );

        return v.parse(inspectionSchema, result.output);
      },
      nativeCleanup: async (): Promise<NativeCleanupProof> => {
        // A past proof cannot authorize stopping a running host that may have new jobs.
        if (nativeId && (await describe())?.state !== "stopped") {
          throw new Error();
        }

        const source = nativeId
          ? ""
          : readFileSync(new URL("native-host.py", import.meta.url)).toString("base64");

        const script = `set -eu\numask 077\nexec 2>/dev/null\nd=$(mktemp -d /run/factory-qa-recovery-XXXXXXXX)\nprintf '%s' '${source}' | base64 -d > "$d/native-host.py"\npython3 -I "$d/native-host.py" --worker-id '${identity.workerId}' --boot-id '${identity.expectedOsBootId}' --conversation-id '${identity.conversationId}' --agent-run-root '${identity.agentRunRoot}'`;
        const result = await command(identity.workerInstanceId, "native", script, nativeId);

        const native = v.parse(
          v.object({
            workerId: v.literal(identity.workerId),
            bootId: v.literal(identity.expectedOsBootId),
            conversationId: v.literal(identity.conversationId),
            agentRunRoot: v.literal(identity.agentRunRoot),
            hostIdle: v.literal(true),
            unitDisabled: v.literal(true),
            cacheQuarantined: v.literal(true),
            attemptedFencePreserved: v.literal(true),
            backupPath: v.literal(
              `/var/lib/product-factory-qa/recovery/${identity.conversationId}/${identity.expectedOsBootId}/cache`,
            ),
          }),
          result.output,
        );

        if (!native.hostIdle) {
          throw new Error();
        }

        proofRefs.nativeCommandId = result.commandId;

        return { commandId: result.commandId, source: nativeId ? "replayed" : "fresh" };
      },
      describeWorker: describe,
      stopWorker: async () => {
        const intent = await command(
          identity.coordinatorInstanceId,
          "stop-intent",
          coordinatorCommand(identity, "stop-intent", { identity, proof: proofRefs }, fingerprint),
        );

        v.parse(v.strictObject({ intentRecorded: v.literal(true) }), intent.output);
        emit("stop", "submitting-once");
        await ec2.send(new StopInstancesCommand({ InstanceIds: [identity.workerInstanceId] }), {
          abortSignal: AbortSignal.timeout(30_000),
        });
        emit("stop", "submitted-require-describe");
      },
      observeMailbox: () => mailbox.observeWarm(identity.workerId),
      clearMailbox: async () => {
        if (!keyArn) {
          throw new Error("Clear requires pinned KMS key ARN");
        }

        const intent = await command(
          identity.coordinatorInstanceId,
          "clear-intent",
          coordinatorCommand(identity, "clear-intent", { identity, proof: proofRefs }, fingerprint),
        );

        v.parse(v.strictObject({ intentRecorded: v.literal(true) }), intent.output);
        emit("mailbox", "clear-submitting-once");

        return mailbox.clear(identity.workerId, keyArn);
      },
      finalize: async (clearedVersion: number, proof: RecoveryProof) => {
        const result = await command(
          identity.coordinatorInstanceId,
          "finalize",
          coordinatorCommand(
            identity,
            "finalize",
            { identity, clearedVersion, proof },
            fingerprint,
          ),
        );

        return v.parse(finalizedSchema, result.output);
      },
    });

    write(JSON.stringify(receipt));
  } finally {
    ssm.destroy();
    ec2.destroy();
    mailbox.destroy();
  }
}
