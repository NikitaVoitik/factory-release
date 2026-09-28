import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import { expect, test } from "@playwright/test";
import * as v from "valibot";

const execute = promisify(execFile);

async function aws(...args: string[]): Promise<string> {
  const { stdout } = await execute("aws", [...args, "--region", "us-east-2"], {
    timeout: 120_000,
  });

  return stdout.trim();
}

test("an SSM-only coordinator retains synthetic SQLite state on EBS across container replacement", async ({
  request: _request,
}, testInfo) => {
  test.skip(
    process.env.FACTORY_COORDINATOR_HOST_SMOKE !== "1",
    "Requires an explicitly opted-in, provisioned AWS coordinator host",
  );
  test.setTimeout(6 * 60_000);

  const instanceId = process.env.FACTORY_COORDINATOR_INSTANCE_ID;
  const image = process.env.FACTORY_COORDINATOR_IMAGE;
  const volumeId = process.env.FACTORY_COORDINATOR_VOLUME_ID;

  if (!instanceId || !/^i-[0-9a-f]{8,17}$/u.test(instanceId)) {
    throw new Error("Set FACTORY_COORDINATOR_INSTANCE_ID to the provisioned instance");
  }

  if (!volumeId || !/^vol-[0-9a-f]{8,17}$/u.test(volumeId)) {
    throw new Error("Set FACTORY_COORDINATOR_VOLUME_ID to the coordinator's EBS volume");
  }

  if (
    !image ||
    !/^\d+\.dkr\.ecr\.us-east-2\.amazonaws\.com\/factory-coordinator@sha256:[0-9a-f]{64}$/u.test(
      image,
    )
  ) {
    throw new Error("Set FACTORY_COORDINATOR_IMAGE to the published ECR digest reference");
  }

  const id = randomUUID();
  let commandId: string | undefined;

  try {
    const instance = v
      .parse(
        v.object({
          Reservations: v.array(
            v.object({
              Instances: v.array(
                v.object({
                  InstanceId: v.string(),
                  InstanceType: v.string(),
                  MetadataOptions: v.object({ HttpTokens: v.string() }),
                  SecurityGroups: v.array(v.object({ GroupId: v.string() })),
                }),
              ),
            }),
          ),
        }),
        JSON.parse(
          await aws("ec2", "describe-instances", "--instance-ids", instanceId, "--output", "json"),
        ),
      )
      .Reservations.flatMap((reservation) => reservation.Instances)[0];

    expect(instance?.InstanceId).toBe(instanceId);
    expect(instance?.InstanceType).toBe("t3.small");
    expect(instance?.MetadataOptions.HttpTokens).toBe("required");
    expect(instance?.SecurityGroups).toHaveLength(1);

    const securityGroup = v.parse(
      v.object({ SecurityGroups: v.array(v.object({ IpPermissions: v.array(v.unknown()) })) }),
      JSON.parse(
        await aws(
          "ec2",
          "describe-security-groups",
          "--group-ids",
          instance.SecurityGroups[0].GroupId,
          "--output",
          "json",
        ),
      ),
    ).SecurityGroups[0];

    expect(securityGroup?.IpPermissions).toHaveLength(0);

    const volume = v.parse(
      v.object({
        Volumes: v.array(
          v.object({
            VolumeId: v.string(),
            Encrypted: v.boolean(),
            VolumeType: v.string(),
            Attachments: v.array(v.object({ InstanceId: v.string() })),
          }),
        ),
      }),
      JSON.parse(
        await aws("ec2", "describe-volumes", "--volume-ids", volumeId, "--output", "json"),
      ),
    ).Volumes[0];

    expect(volume).toMatchObject({
      VolumeId: volumeId,
      Encrypted: true,
      VolumeType: "gp3",
      Attachments: [{ InstanceId: instanceId }],
    });

    const source = await readFile(
      new URL("./fixtures/coordinator-host-proof.sh", import.meta.url),
      "utf8",
    );

    const script = source
      .replaceAll("__IMAGE__", image)
      .replaceAll("__PROOF_ID__", id)
      .replaceAll("__VOLUME_SERIAL__", volumeId.replace("-", ""));

    const command = v.parse(
      v.object({ Command: v.object({ CommandId: v.string() }) }),
      JSON.parse(
        await aws(
          "ssm",
          "send-command",
          "--instance-ids",
          instanceId,
          "--document-name",
          "AWS-RunShellScript",
          "--parameters",
          JSON.stringify({
            commands: script.split("\n").filter((line) => line.length > 0),
            executionTimeout: ["180"],
          }),
          "--output",
          "json",
        ),
      ),
    );

    commandId = command.Command.CommandId;

    await aws(
      "ssm",
      "wait",
      "command-executed",
      "--instance-id",
      instanceId,
      "--command-id",
      commandId,
    );

    const invocation = v.parse(
      v.object({ Status: v.string(), StandardOutputContent: v.string() }),
      JSON.parse(
        await aws(
          "ssm",
          "get-command-invocation",
          "--instance-id",
          instanceId,
          "--command-id",
          commandId,
          "--output",
          "json",
        ),
      ),
    );

    expect(invocation.Status).toBe("Success");

    const match = /^FACTORY_HOST_PROOF=(\{.*\})$/mu.exec(invocation.StandardOutputContent);

    if (!match) {
      throw new Error("SSM did not return a completed synthetic host proof");
    }

    const receipt = v.parse(
      v.object({
        image: v.literal(image),
        taskId: v.pipe(v.string(), v.uuid()),
        dataMount: v.string(),
        retainedAfterReplacement: v.literal(true),
        cleanedUp: v.literal(true),
      }),
      JSON.parse(match[1]),
    );

    await testInfo.attach("coordinator-ec2-host-receipt", {
      body: JSON.stringify({ ...receipt, instanceId, volumeId, commandId, noInboundRules: true }),
      contentType: "application/json",
    });
  } catch (error) {
    await testInfo.attach("coordinator-ec2-host-recovery", {
      body: JSON.stringify({ instanceId, volumeId, commandId, proofId: id, cause: String(error) }),
      contentType: "application/json",
    });
    throw error;
  }
});
