import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { afterEach, expect, it, vi } from "vitest";
import * as v from "valibot";
import { runRecoveryCli } from "./operator-cli.ts";
import { digestAttemptCredential } from "../attempt-credential.ts";

const roots: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();

  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

const identity = {
  coordinatorInstanceId: "i-0123456789abcdef0",
  workerInstanceId: "i-0aaaaaaaaaaaaaaaa",
  workerId: "slot-1",
  generation: 27,
  leaseId: "c41264ad-f561-4f7f-bb0b-c29fccdf7e40",
  attemptId: "45d90000-0000-4000-8000-000000000001",
  taskId: "task-1",
  taskVersion: 8,
  bootstrapVersion: 53,
  bootId: "native-boot-1",
  expectedOsBootId: "70a26324-d299-4138-8081-f924ff662df3",
  conversationId: "75d20000-0000-4000-8000-000000000001",
  conversationVersion: 4,
  threadId: "01a10700-0000-0000-0000-000000000001",
  image: `example/factory@sha256:${"a".repeat(64)}`,
  region: "us-east-1",
  agentRunRoot: "/var/lib/product-factory/agent-runs",
};

function file(value: typeof identity) {
  const root = mkdtempSync(join(tmpdir(), "recovery-cli-"));
  roots.push(root);
  const path = join(root, "identity.json");
  writeFileSync(path, JSON.stringify(value), { mode: 0o600 });

  return path;
}

it("plans without credentials or submissions, and refuses malformed or ambiguous host pins", async () => {
  const output: string[] = [];
  await runRecoveryCli(["--identity", file(identity), "--plan"], (line) => output.push(line));
  expect(JSON.parse(output[0])).toMatchObject({
    plan: true,
    workerId: "slot-1",
    maintenanceRequired: true,
  });
  expect(JSON.parse(output[0])).not.toHaveProperty("maintenanceHeld");
  expect(output.join("")).not.toMatch(/credentialDigest|bearerToken/u);

  for (const changed of [
    { ...identity, generation: 0 },
    { ...identity, workerInstanceId: identity.coordinatorInstanceId },
    { ...identity, agentRunRoot: "/var/lib/../private" },
  ]) {
    // eslint-disable-next-line no-await-in-loop -- independent rejected CLI inputs
    await expect(runRecoveryCli(["--identity", file(changed), "--plan"], () => {})).rejects.toThrow(
      "preflight",
    );
  }
});

it("submits coordinator fencing only once on an uncertain AWS response and never logs provider body", async () => {
  let calls = 0;

  async function handle(request: IncomingMessage, response: ServerResponse) {
    let body = "";

    for await (const chunk of request) {
      body += chunk;
    }

    const input = v.parse(v.object({ InstanceIds: v.array(v.string()) }), JSON.parse(body));
    expect(input.InstanceIds).toEqual([identity.coordinatorInstanceId]);
    calls += 1;
    response.writeHead(500, { "content-type": "application/x-amz-json-1.1" });
    response.end(JSON.stringify({ __type: "InternalServerError", message: "PRIVATE_TOKEN_BODY" }));
  }

  const server = createServer((request, response) => {
    void handle(request, response);
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = v.parse(v.object({ port: v.number() }), server.address());

  vi.stubEnv("AWS_ENDPOINT_URL_SSM", `http://127.0.0.1:${address.port}`);
  vi.stubEnv("AWS_ACCESS_KEY_ID", "test");
  vi.stubEnv("AWS_SECRET_ACCESS_KEY", "test");
  const output: string[] = [];

  try {
    await expect(
      runRecoveryCli(["--identity", file(identity), "--execute"], (line) => output.push(line)),
    ).rejects.toThrow("fence");
    expect(calls).toBe(1);
    expect(output.join("")).toContain("submission-uncertain");
    expect(JSON.parse(output[0])).toMatchObject({ maintenanceRequired: true });
    expect(JSON.parse(output[0])).not.toHaveProperty("maintenanceHeld");
    expect(output.join("")).not.toContain("PRIVATE_TOKEN_BODY");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it.each(["stopped", "running", "unknown", "mismatched"] as const)(
  "reobserves replayed native proof before mutation: %s",
  async (reobserved) => {
    const nativeId = "12345678-1234-1234-1234-123456789abc";
    let sequence = 0;
    let writes = 0;
    let stops = 0;
    let mailboxReads = 0;
    const commands = new Map<string, { stage: string; instanceId: string }>();
    const describedInstances: (string | null)[] = [];

    async function handle(request: IncomingMessage, response: ServerResponse) {
      let body = "";

      for await (const chunk of request) {
        body += chunk;
      }

      if (!request.headers["x-amz-target"]) {
        const query = new URLSearchParams(body);
        response.writeHead(200, { "content-type": "text/xml" });

        if (query.get("Action") === "StopInstances") {
          stops += 1;
          response.end(
            '<StopInstancesResponse xmlns="http://ec2.amazonaws.com/doc/2016-11-15/"><requestId>test</requestId></StopInstancesResponse>',
          );

          return;
        }

        describedInstances.push(new URLSearchParams(body).get("InstanceId.1"));
        const state = describedInstances.length === 2 ? reobserved : "stopped";

        const instanceId =
          state === "mismatched" ? identity.coordinatorInstanceId : identity.workerInstanceId;

        response.end(
          `<DescribeInstancesResponse xmlns="http://ec2.amazonaws.com/doc/2016-11-15/"><requestId>test</requestId><reservationSet><item><instancesSet><item><instanceId>${instanceId}</instanceId><instanceState><code>80</code><name>${state}</name></instanceState></item></instancesSet></item></reservationSet></DescribeInstancesResponse>`,
        );

        return;
      }

      const operation = String(request.headers["x-amz-target"]).split(".").at(-1);

      const input = v.parse(
        v.object({
          InstanceIds: v.optional(v.array(v.string())),
          Comment: v.optional(v.string()),
          CommandId: v.optional(v.string()),
        }),
        JSON.parse(body),
      );

      let result: string;

      if (operation === "SendCommand") {
        const stage = input.Comment?.split(" ")[4];
        const instanceId = input.InstanceIds?.[0];

        if (!stage || !instanceId) {
          throw new Error("Invalid SSM submission");
        }

        const id = `00000000-0000-0000-0000-${String(++sequence).padStart(12, "0")}`;
        commands.set(id, { stage, instanceId });
        result = JSON.stringify({ Command: { CommandId: id } });
      } else if (operation === "GetCommandInvocation") {
        if (!input.CommandId) {
          throw new Error("Missing command ID");
        }

        const recorded =
          input.CommandId === nativeId
            ? { stage: "native", instanceId: identity.workerInstanceId }
            : commands.get(input.CommandId);

        if (!recorded) {
          throw new Error("Unknown command ID");
        }

        const receipts = {
          fence: {
            fenceHeld: true,
            coordinatorOffline: true,
            admissionPaused: true,
            backupVerified: true,
          },
          inspect: {
            credentialDigest: digestAttemptCredential("test_token"),
            alreadyRecovered: false,
            clearedVersion: 52,
          },
          native: {
            workerId: identity.workerId,
            bootId: identity.expectedOsBootId,
            conversationId: identity.conversationId,
            agentRunRoot: identity.agentRunRoot,
            hostIdle: true,
            unitDisabled: true,
            cacheQuarantined: true,
            attemptedFencePreserved: true,
            backupPath: `/var/lib/product-factory-qa/recovery/${identity.conversationId}/${identity.expectedOsBootId}/cache`,
          },
        };

        const output =
          recorded.stage === "fence"
            ? receipts.fence
            : recorded.stage === "inspect"
              ? receipts.inspect
              : recorded.stage === "native"
                ? receipts.native
                : recorded.stage === "stop-intent"
                  ? { intentRecorded: true }
                  : { private: "PRIVATE_TOKEN_BODY" };

        result = JSON.stringify({
          CommandId: input.CommandId,
          InstanceId: recorded.instanceId,
          ResponseCode: recorded.stage === "clear-intent" ? 1 : 0,
          Status: recorded.stage === "clear-intent" ? "Failed" : "Success",
          StandardOutputContent: JSON.stringify(output),
        });
      } else if (operation === "GetParameter") {
        mailboxReads += 1;
        result = JSON.stringify({
          Parameter: {
            Name: "/product/factory/workers/slot-1/bootstrap",
            Type: "SecureString",
            Version: 53,
            Value: JSON.stringify({
              kind: "qa-session",
              leaseId: identity.leaseId,
              bearerToken: "test_token",
            }),
          },
        });
      } else {
        writes += 1;
        result = "{}";
      }

      response.writeHead(200, { "content-type": "application/x-amz-json-1.1" });
      response.end(result);
    }

    const server = createServer((request, response) => {
      void handle(request, response);
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = v.parse(v.object({ port: v.number() }), server.address());

    vi.stubEnv("AWS_ENDPOINT_URL_SSM", `http://127.0.0.1:${address.port}`);
    vi.stubEnv("AWS_ENDPOINT_URL_EC2", `http://127.0.0.1:${address.port}`);
    vi.stubEnv("AWS_ACCESS_KEY_ID", "test");
    vi.stubEnv("AWS_SECRET_ACCESS_KEY", "test");
    const output: string[] = [];

    try {
      const recovery = runRecoveryCli(
        [
          "--identity",
          file(identity),
          "--execute",
          "--native-command-id",
          nativeId,
          "--key-arn",
          "arn:aws:kms:us-east-1:123456789012:key/test",
        ],
        (line) => output.push(line),
      );

      await expect(recovery).rejects.toThrow("Recovery");
      expect(stops).toBe(0);
      await expect(recovery).rejects.toThrow(reobserved === "stopped" ? "mailbox" : "stop");
      expect([...commands.values()].map(({ stage }) => stage)).toEqual([
        "fence",
        "inspect",
        ...(reobserved === "stopped" ? ["clear-intent"] : []),
      ]);
      expect(mailboxReads).toBe(reobserved === "stopped" ? 1 : 0);
      expect(writes).toBe(0);
      expect(describedInstances).toEqual([identity.workerInstanceId, identity.workerInstanceId]);
      expect(output.join("").includes("00000000-0000-0000-0000-000000000003")).toBe(
        reobserved === "stopped",
      );
      expect(output.join("")).not.toContain("PRIVATE_TOKEN_BODY");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  },
);
