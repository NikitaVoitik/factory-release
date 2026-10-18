import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { setTimeout } from "node:timers/promises";
import { GetCommandInvocationCommand, SendCommandCommand, SSMClient } from "@aws-sdk/client-ssm";

const immutable = /^[a-z0-9][a-z0-9.:/-]*@sha256:[a-f0-9]{64}$/u;

const commandIdentifier = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;

/** Standard SDK credential/endpoint chain; command submission is deliberately never retried. */
export async function runDeployCli(
  args: readonly string[],
  write: (output: string) => void,
): Promise<void> {
  const [action, ...options] = args;

  const { values } = parseArgs({
    args: options,
    options: {
      "instance-id": { type: "string" },
      region: { type: "string" },
      image: { type: "string" },
      "first-install": { type: "boolean" },
      "restore-host": { type: "boolean" },
      replace: { type: "boolean" },
      "qa-idle-stop-migration": { type: "boolean" },
      plan: { type: "boolean" },
      "command-id": { type: "string" },
      "wait-seconds": { type: "string" },
    },
    strict: true,
  });

  const instanceId = values["instance-id"];
  const region = values.region;

  if (
    !instanceId ||
    !/^i-[a-f0-9]{8}(?:[a-f0-9]{9})?$/u.test(instanceId) ||
    !region ||
    !/^[a-z]{2}(?:-gov)?-[a-z]+-[0-9]+$/u.test(region)
  ) {
    throw new Error("deploy requires a pinned --instance-id and --region");
  }

  const seconds = Number(values["wait-seconds"] ?? "1200");

  if (!Number.isInteger(seconds) || seconds < 1 || seconds > 1800) {
    throw new Error("Invalid --wait-seconds (1..1800)");
  }

  const mode = values["first-install"]
    ? "first-install"
    : values["restore-host"]
      ? "restore-host"
      : values["qa-idle-stop-migration"]
        ? "qa-idle-stop-migration"
        : "replace";

  if (action === "coordinator") {
    if (!values.image || !immutable.test(values.image)) {
      throw new Error("deploy requires immutable repository@sha256 image");
    }

    if (
      [values["first-install"], values["restore-host"], values.replace].filter(Boolean).length !==
        1 ||
      values["command-id"]
    ) {
      throw new Error("Choose exactly one of --first-install, --restore-host or --replace");
    }

    if (values["qa-idle-stop-migration"] && !values.replace) {
      throw new Error("--qa-idle-stop-migration requires --replace");
    }
  } else if (
    action !== "status" ||
    !values["command-id"] ||
    !commandIdentifier.test(values["command-id"]) ||
    values.image ||
    values.replace ||
    values["qa-idle-stop-migration"] ||
    values["first-install"] ||
    values["restore-host"] ||
    values.plan
  ) {
    throw new Error(
      "Usage: factory deploy coordinator --instance-id <id> --region <region> --image <repository@sha256> (--first-install|--restore-host|--replace) [--plan]; factory deploy status --instance-id <id> --region <region> --command-id <id>",
    );
  }

  const base =
    action === "coordinator"
      ? { instanceId, region, image: values.image, mode }
      : { instanceId, region };

  if (values.plan) {
    write(
      JSON.stringify({
        ...base,
        plan: true,
        runtimeConfig: "/etc/factory/runtime.env",
        mounts: "/etc/factory/mounts.conf",
        // Optional: present means the panel and its Caddy TLS front run in lockstep.
        controlPanelConfig: "/etc/factory/control-panel.env",
        service: "factory-coordinator.service",
        data: "/var/lib/factory",
        rollback: values["qa-idle-stop-migration"]
          ? "private offline backup, v29 to reviewed QA idle-stop v30 only, before resume attempt"
          : "same-migrations, before admission only",
      }),
    );

    return;
  }

  const client = new SSMClient({ region, maxAttempts: 1 });
  let commandId = values["command-id"];
  const emit = (status: string) => write(JSON.stringify({ ...base, commandId, status }));

  try {
    if (action === "coordinator") {
      const script = readFileSync(
        new URL("../deployment/deploy-host.sh", import.meta.url),
      ).toString("base64");

      // One multiline shell command; no secret env/config is read or transmitted.
      const command = `set -eu\numask 077\nd=$(mktemp -d /tmp/factory-deploy-XXXXXXXX)\ntrap 'rm -rf "$d"' EXIT\nprintf '%s' '${script}' | base64 -d > "$d/deploy-host.sh"\nbash "$d/deploy-host.sh" deploy '${values.image}' '${mode}' '${region}'`;

      try {
        const result = await client.send(
          new SendCommandCommand({
            InstanceIds: [instanceId],
            DocumentName: "AWS-RunShellScript",
            Parameters: { commands: [command], executionTimeout: ["900"] },
            TimeoutSeconds: 60,
            Comment: "Factory coordinator immutable deployment",
          }),
        );

        const submittedId = result.Command?.CommandId;

        if (!submittedId || !commandIdentifier.test(submittedId)) {
          throw new Error("Missing command ID");
        }

        commandId = submittedId;
      } catch {
        emit("submission-uncertain");
        throw new Error("Submission uncertain: inspect SSM command history before any retry");
      }

      emit("submitted");
    }

    const deadline = Date.now() + seconds * 1000;

    for (;;) {
      let status: string;

      try {
        // eslint-disable-next-line no-await-in-loop -- observe only this invocation before choosing the next poll
        const result = await client.send(
          new GetCommandInvocationCommand({
            CommandId: commandId,
            InstanceId: instanceId,
          }),
        );

        const observed = result.Status;
        status =
          observed &&
          [
            "Pending",
            "InProgress",
            "Delayed",
            "Success",
            "Cancelled",
            "TimedOut",
            "Failed",
            "Cancelling",
          ].includes(observed)
            ? observed
            : "Unknown";
      } catch (error) {
        if (error instanceof Error && error.name === "InvocationDoesNotExist") {
          status = "Pending";
        } else {
          emit("observation-uncertain");
          throw new Error(
            "Observation uncertain: use factory deploy status with the recorded command ID",
            { cause: error },
          );
        }
      }

      if (!["Pending", "InProgress", "Delayed"].includes(status)) {
        emit(status);

        if (status !== "Success") {
          throw new Error("Deployment did not succeed; inspect host state before another command");
        }

        return;
      }

      if (Date.now() >= deadline) {
        emit("wait-expired");
        throw new Error(
          "Wait expired; command may still be running. Observe the same command ID; do not resubmit",
        );
      }

      // eslint-disable-next-line no-await-in-loop -- bound polling of the same command; never retry submission
      await setTimeout(Math.min(1000, deadline - Date.now()));
    }
  } finally {
    client.destroy();
  }
}
