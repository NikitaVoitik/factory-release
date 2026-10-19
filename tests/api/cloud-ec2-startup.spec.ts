import { execFile, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { request as httpsRequest } from "node:https";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import * as v from "valibot";
import { openFactoryDatabase } from "../../src/persistence/database.ts";
import { TaskStore } from "../../src/persistence/task-store.ts";
import { QA_SESSION_WORK_SCHEMA, type QaSessionResult } from "../../src/worker/qa-session-work.ts";

const main = fileURLToPath(new URL("../../src/api/main.ts", import.meta.url));

const execute = promisify(execFile);

const instanceId = "i-0123456789abcdef0";

const workerId = "qa-slot";

const keyArn = "arn:aws:kms:us-east-1:123456789012:key/11111111-2222-3333-4444-555555555555";

// Failure matrix at the real startup/process boundary: implicit remote opt-in;
// missing Cloud environment/base branch, pinned slot/KMS/HTTPS/evidence/session bucket;
// legacy fallback launch; QA consuming software; Stop before successful cleanup;
// stale boot; restart replaying non-idempotent Start/Stop/mailbox clear.
test("main defaults to local and incomplete remote opt-in fails before binding", async ({
  request: _request,
}, testInfo) => {
  const root = await mkdtemp(join(tmpdir(), "factory-startup-config-"));

  try {
    for (const mode of ["unknown", "codex-cloud-ec2"]) {
      // eslint-disable-next-line no-await-in-loop -- each isolated process must exit
      await expect(
        execute(process.execPath, [main], {
          cwd: root,
          env: { PATH: process.env.PATH, HOME: root, FACTORY_EXECUTION_MODE: mode },
          timeout: 5_000,
        }),
      ).rejects.toThrow(/FACTORY_EXECUTION_MODE|Codex Cloud/u);
    }

    for (const { evidence, expected } of [
      {
        evidence: {},
        expected: /QA evidence pages require S3 evidence and the control plane/u,
      },
      {
        // Links open control-panel pages served through the control plane.
        evidence: {
          FACTORY_QA_EVIDENCE_MODE: "s3",
          FACTORY_QA_EVIDENCE_BUCKET: "synthetic-evidence",
          FACTORY_QA_EVIDENCE_REGION: "us-east-1",
        },
        expected: /QA evidence pages require S3 evidence and the control plane/u,
      },
      {
        // Pages also serve Slack: valid settings do not require Notion.
        // The missing HTTPS listener must still prevent S3 QA startup.
        evidence: {
          FACTORY_QA_EVIDENCE_MODE: "s3",
          FACTORY_QA_EVIDENCE_BUCKET: "synthetic-evidence",
          FACTORY_QA_EVIDENCE_REGION: "us-east-1",
          FACTORY_CONTROL_PLANE_TOKEN: "synthetic-management-token-1234567890",
        },
        expected: /Remote QA evidence requires a bucket, region and worker HTTPS listener/u,
      },
    ]) {
      // eslint-disable-next-line no-await-in-loop -- each process owns a distinct loopback port
      const configurationPort = await unusedPort();
      // eslint-disable-next-line no-await-in-loop -- fail before any listener or external request
      await expect(
        execute(process.execPath, [main], {
          cwd: root,
          env: {
            PATH: process.env.PATH,
            HOME: root,
            FACTORY_PORT: String(configurationPort),
            FACTORY_QA_EVIDENCE_PAGE_ORIGIN: "https://factory.example",
            ...evidence,
          },
          timeout: 5_000,
        }),
      ).rejects.toThrow(expected);
    }

    const port = await unusedPort();

    const child = spawn(process.execPath, [main], {
      cwd: root,
      env: { PATH: process.env.PATH, HOME: root, FACTORY_PORT: String(port) },
      stdio: ["ignore", "pipe", "pipe"],
    });

    try {
      await expect
        .poll(
          async () =>
            (await fetch(`http://127.0.0.1:${port}/tasks/missing`).catch(() => null))?.status,
        )
        .toBe(404);
    } finally {
      await stop(child);
    }

    await testInfo.attach("startup-configuration-receipt", {
      body: JSON.stringify({ default: "local", incompleteRemote: "rejected" }),
      contentType: "application/json",
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// Failed warm callbacks quarantine their lease, so negative cases must own
// separate processes rather than continuing the happy path after a rejection.
for (const recovery of [
  "restart",
  "observe-stopped",
  "restart-stopping",
  "premature-cleanup",
  "stale-boot",
] as const) {
  test(`real main uses Cloud software and pinned QA: ${recovery}`, async ({
    request: _request,
  }, testInfo) => {
    const root = await mkdtemp(join(tmpdir(), "factory-main-remote-"));
    const database = openFactoryDatabase(join(root, "factory.sqlite"));
    const store = new TaskStore(database);
    const events: string[] = [];
    let payload: { leaseId: string; bearerToken: string } | undefined;
    let mailbox = "";
    let snapshotKey = "";
    let snapshotBody = "";
    let version = 0;
    let started = false;
    let stopRequested = false;
    let stopped = false;
    let child: ChildProcess | undefined;

    // A started host runs until a Stop is requested and later observed stopped.
    const instanceState = () => {
      if (stopRequested) {
        return stopped ? "stopped" : "stopping";
      }

      return started ? "running" : "stopped";
    };

    const external = createServer((request, response) => {
      void (async () => {
        let body = "";

        for await (const chunk of request) {
          body += String(chunk);
        }

        if (request.headers["x-amz-target"] === "AmazonSSM.PutParameter") {
          const input = v.parse(
            v.object({ Name: v.string(), Value: v.string(), KeyId: v.string() }),
            JSON.parse(body),
          );

          expect(input.Name).toBe(`/product/factory/workers/${workerId}/bootstrap`);
          expect(input.KeyId).toBe(keyArn);
          mailbox = input.Value;
          events.push(input.Value === '{"inactive":true}' ? "clear" : "publish");

          if (input.Value !== '{"inactive":true}') {
            payload = v.parse(
              v.object({
                kind: v.literal("qa-session"),
                leaseId: v.string(),
                bearerToken: v.string(),
              }),
              JSON.parse(input.Value),
            );
          }

          response.setHeader("content-type", "application/x-amz-json-1.1");
          response.end(JSON.stringify({ Version: ++version }));

          return;
        }

        if (request.headers["x-amz-target"] === "AmazonSSM.GetParameter") {
          const input = v.parse(
            v.object({ Name: v.string(), WithDecryption: v.literal(true) }),
            JSON.parse(body),
          );

          expect(input.Name).toBe(`/product/factory/workers/${workerId}/bootstrap`);
          events.push("observe-mailbox");
          response.setHeader("content-type", "application/x-amz-json-1.1");
          response.end(
            JSON.stringify({
              Parameter: {
                Name: input.Name,
                Type: "SecureString",
                Value: mailbox,
                Version: version,
              },
            }),
          );

          return;
        }

        const input = new URLSearchParams(body);
        const action = input.get("Action");
        expect(input.get("InstanceId.1")).toBe(instanceId);
        events.push(action ?? "unknown");
        response.setHeader("content-type", "text/xml");

        if (action === "DescribeInstances") {
          response.end(
            `<DescribeInstancesResponse><reservationSet><item><instancesSet><item><instanceId>${instanceId}</instanceId><instanceState><name>${instanceState()}</name></instanceState></item></instancesSet></item></reservationSet></DescribeInstancesResponse>`,
          );
        } else {
          if (action === "StopInstances") {
            stopRequested = true;
          } else if (action === "StartInstances") {
            started = true;
          }

          response.end(
            `<${action}Response><instancesSet><item><instanceId>${instanceId}</instanceId><currentState><name>${action === "StartInstances" ? "pending" : "stopping"}</name></currentState></item></instancesSet></${action}Response>`,
          );
        }
      })().catch(() => response.writeHead(500).end());
    });

    const objects = createServer((request, response) => {
      expect(request.method).toBe("GET");
      expect(decodeURIComponent(new URL(request.url ?? "/", "http://localhost").pathname)).toBe(
        `/offline-sessions/${snapshotKey}`,
      );
      events.push("restore-checkpoint");
      response.writeHead(200, { "content-type": "application/octet-stream" });
      response.end(snapshotBody);
    });

    try {
      await new Promise<void>((resolve) => external.listen(0, "127.0.0.1", resolve));
      await new Promise<void>((resolve) => objects.listen(0, "127.0.0.1", resolve));
      const address = external.address();
      const objectsAddress = objects.address();

      if (
        !address ||
        !(address instanceof Object) ||
        !objectsAddress ||
        !(objectsAddress instanceof Object)
      ) {
        throw new Error("No fake endpoint");
      }

      const endpoint = `http://127.0.0.1:${address.port}`;
      const cli = join(root, "codex");
      const gh = join(root, "gh");
      const cloudReceipt = join(root, "cloud.json");
      await writeFile(
        cli,
        `#!/usr/bin/env node
const fs = require("node:fs");
if (process.argv[3] === "list") {
  process.stdout.write(JSON.stringify({ tasks: [{ id: "offline-task", url: "https://chatgpt.com/codex/tasks/offline-task", status: "pending", environment_id: "env-offline" }], cursor: null }));
} else {
  let input = "";
  process.stdin.on("data", chunk => input += chunk);
  process.stdin.on("end", () => {
    fs.writeFileSync(${JSON.stringify(cloudReceipt)}, JSON.stringify({ args: process.argv.slice(2), softwarePrompt: input.includes("SOFTWARE") }));
    process.stdout.write("https://chatgpt.com/codex/tasks/offline-task\\n");
  });
}
`,
      );
      await chmod(cli, 0o700);
      await writeFile(
        gh,
        `#!/usr/bin/env node
if (process.argv[2] !== "api" || !/^repos\\/example-org\\/[a-z_-]+\\/pulls\\?/.test(process.argv.at(-1) ?? "")) process.exit(2);
process.stdout.write("[]");
`,
      );
      await chmod(gh, 0o700);
      store.createTask("software", {
        source: "cli",
        title: "Synthetic software",
        description: "Offline",
        complexity: "S",
        taskTypes: [],
      });
      store.acceptNotionTrigger(
        {
          source: "notion",
          sourceId: "qa-page",
          title: "Synthetic QA",
          description: "Offline",
          complexity: "S",
          taskTypes: [],
        },
        "In QA",
        "2026-01-01T00:00:00.000Z",
      );
      const qaTaskId = store.getQueuedEntries().find((entry) => entry.workType === "qa")?.taskId;

      if (!qaTaskId) {
        throw new Error("No QA queued");
      }

      const port = await unusedPort();
      const httpsPort = await unusedPort();
      const certPath = join(root, "worker.crt");
      const keyPath = join(root, "worker.key");
      await execute("openssl", [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-sha256",
        "-nodes",
        "-days",
        "1",
        "-keyout",
        keyPath,
        "-out",
        certPath,
        "-subj",
        "/CN=127.0.0.1",
        "-addext",
        "subjectAltName=IP:127.0.0.1",
      ]);
      const cert = await readFile(certPath);

      const env = {
        PATH: process.env.PATH,
        HOME: root,
        FACTORY_PORT: String(port),
        FACTORY_DATABASE_PATH: join(root, "factory.sqlite"),
        FACTORY_EXECUTION_MODE: "codex-cloud-ec2",
        FACTORY_CODEX_CLOUD_ENVIRONMENT_ID: "env-offline",
        FACTORY_CODEX_CLOUD_BASE_BRANCH: "release/offline",
        FACTORY_CODEX_EXECUTABLE: cli,
        FACTORY_GITHUB_EXECUTABLE: gh,
        FACTORY_SOFTWARE_AGENT_EXECUTABLE: "/nonexistent-fallback",
        FACTORY_QA_AGENT_EXECUTABLE: "/nonexistent-fallback",
        FACTORY_QA_WORKER_ID: workerId,
        FACTORY_QA_INSTANCE_ID: instanceId,
        FACTORY_QA_WORKER_REGION: "us-east-1",
        FACTORY_QA_BOOTSTRAP_KMS_KEY_ARN: keyArn,
        FACTORY_WORKER_TRANSPORT: "work-order",
        FACTORY_WORKER_URL: `https://127.0.0.1:${httpsPort}`,
        FACTORY_WORKER_HTTPS_PORT: String(httpsPort),
        FACTORY_WORKER_TLS_CERT_PATH: certPath,
        FACTORY_WORKER_TLS_KEY_PATH: keyPath,
        FACTORY_QA_EVIDENCE_MODE: "s3",
        FACTORY_QA_EVIDENCE_BUCKET: "offline-evidence",
        FACTORY_QA_EVIDENCE_REGION: "us-east-1",
        FACTORY_AGENT_SESSION_BUCKET: "offline-sessions",
        FACTORY_AGENT_SESSION_REGION: "us-east-1",
        FACTORY_QA_WORKER_IDLE_TIMEOUT_MS: "0",
        AWS_ACCESS_KEY_ID: "SYNTHETIC",
        AWS_SECRET_ACCESS_KEY: "SYNTHETIC",
        AWS_EC2_METADATA_DISABLED: "true",
        AWS_ENDPOINT_URL_EC2: endpoint,
        AWS_ENDPOINT_URL_SSM: endpoint,
        AWS_ENDPOINT_URL_S3: `http://127.0.0.1:${objectsAddress.port}`,
      };

      if (recovery === "restart") {
        for (const name of [
          "FACTORY_CODEX_CLOUD_ENVIRONMENT_ID",
          "FACTORY_CODEX_CLOUD_BASE_BRANCH",
          "FACTORY_QA_WORKER_ID",
          "FACTORY_QA_INSTANCE_ID",
          "FACTORY_QA_WORKER_REGION",
          "FACTORY_QA_BOOTSTRAP_KMS_KEY_ARN",
          "FACTORY_WORKER_URL",
          "FACTORY_WORKER_TLS_CERT_PATH",
          "FACTORY_QA_EVIDENCE_BUCKET",
          "FACTORY_QA_EVIDENCE_REGION",
          "FACTORY_AGENT_SESSION_BUCKET",
          "FACTORY_AGENT_SESSION_REGION",
        ]) {
          // eslint-disable-next-line no-await-in-loop -- isolate every invalid startup
          await expect(
            execute(process.execPath, [main], {
              cwd: root,
              env: { ...env, [name]: "" },
              timeout: 5_000,
            }),
          ).rejects.toThrow(
            name.startsWith("FACTORY_AGENT_SESSION_")
              ? /Remote QA requires the pinned EC2 worker, HTTPS origin and session bucket/u
              : /Codex Cloud|Work-order transport|Remote QA evidence|Worker HTTPS/u,
          );
        }

        expect(events).toEqual([]);
      }

      let startupErrors = "";

      const launch = () => {
        startupErrors = "";

        const coordinator = spawn(process.execPath, [main], {
          cwd: root,
          env,
          stdio: ["ignore", "pipe", "pipe"],
        });

        coordinator.stderr.on("data", (chunk: Buffer) => {
          startupErrors = `${startupErrors}${chunk.toString("utf8")}`.slice(0, 8_000);
        });

        return coordinator;
      };

      child = launch();
      await expect
        .poll(() => ({ started: events.includes("StartInstances"), errors: startupErrors }))
        .toEqual({ started: true, errors: "" });
      expect(store.getReusableWorker(workerId)?.state).toBe("starting");
      expect(events).toEqual(["DescribeInstances", "publish", "StartInstances"]);

      await expect
        .poll(async () =>
          readFile(cloudReceipt, "utf8").then(
            () => true,
            () => false,
          ),
        )
        .toBe(true);

      const cloud = v.parse(
        v.object({ args: v.array(v.string()), softwarePrompt: v.boolean() }),
        JSON.parse(await readFile(cloudReceipt, "utf8")),
      );

      expect(cloud).toEqual({
        args: ["cloud", "exec", "--env", "env-offline", "--branch", "release/offline"],
        softwarePrompt: true,
      });

      if (!payload) {
        throw new Error("Missing bootstrap");
      }

      const { leaseId, bearerToken } = payload;

      const callback = (
        action: string,
        body?: { workerId: string; bootId: string; bootstrapVersion?: number } | QaSessionResult,
      ) =>
        new Promise<{ status: number; body: string }>((resolve, reject) => {
          const request = httpsRequest(
            {
              hostname: "127.0.0.1",
              port: httpsPort,
              ca: cert,
              path: `/qa-sessions/${leaseId}/${action}`,
              method: body === undefined ? "GET" : "POST",
              headers: {
                authorization: `Bearer ${bearerToken}`,
                "content-type": "application/json",
              },
            },
            (response) => {
              let output = "";
              response.on("data", (chunk: Buffer) => {
                output += chunk.toString("utf8");
              });
              response.once("end", () =>
                resolve({ status: response.statusCode ?? 0, body: output }),
              );
            },
          );

          request.once("error", reject);
          request.end(JSON.stringify(body));
        });

      expect(
        (await callback("boot", { workerId, bootId: "boot-1", bootstrapVersion: 1 })).status,
      ).toBe(204);
      const delivered = await callback("work");
      expect(delivered.status).toBe(200);
      const work = v.parse(QA_SESSION_WORK_SCHEMA, JSON.parse(delivered.body));
      expect(work.kind).toBe("structured-qa");

      if (work.kind !== "structured-qa") {
        throw new Error("QA lease delivered non-QA work");
      }

      expect(work.input.request.task.id).toBe(qaTaskId);
      const attemptId = work.input.request.attemptId;
      expect(store.getAttempts("software")).toMatchObject([{ workType: "software" }]);
      expect(events).toEqual(["DescribeInstances", "publish", "StartInstances"]);

      if (recovery !== "restart" && recovery !== "premature-cleanup") {
        expect(
          store.finishQaAttempt(qaTaskId, attemptId, {
            outcome: "failed",
            summary: "Synthetic failure to exercise cleanup without remote evidence",
            blockingReason: null,
            checks: [],
            repositories: [],
            evidencePackage: { status: "unavailable", warnings: [] },
          }).accepted,
        ).toBe(true);
        const threadId = randomUUID();
        snapshotBody = `${JSON.stringify({ type: "session_meta", payload: { id: threadId } })}\n`;
        snapshotKey = `sessions/${work.conversationId}/v1/${threadId}-${randomUUID()}.jsonl`;
        expect(
          (
            await callback("complete", {
              threadId,
              reply: "Synthetic QA complete",
              snapshot: {
                key: snapshotKey,
                relativePath: `sessions/2026/01/01/rollout-2026-01-01T00-00-00-${threadId}.jsonl`,
                bytes: Buffer.byteLength(snapshotBody),
                sha256: createHash("sha256").update(snapshotBody).digest("hex"),
              },
            })
          ).status,
        ).toBe(204);
      }

      if (recovery === "restart") {
        await stop(child);

        const beforeRestart = [...events];

        child = launch();
        await expect.poll(() => store.getReusableWorker(workerId)?.state).toBe("quarantined");
        // Restart may only observe the still-running host; it never replays a
        // Start, Stop, publication or mailbox clear.
        expect(events.slice(0, beforeRestart.length)).toEqual(beforeRestart);
        expect(
          events.slice(beforeRestart.length).filter((event) => event !== "DescribeInstances"),
        ).toEqual([]);
        expect(events).not.toContain("clear");
      } else if (recovery === "observe-stopped" || recovery === "restart-stopping") {
        expect((await callback("cleanup", { workerId, bootId: "boot-1" })).status).toBe(204);
        await expect.poll(() => store.getReusableWorker(workerId)?.state).toBe("stopping");
        // Warm cleanup clears/releases the session first; Stop belongs to the
        // idle policy and stopped requires a separate provider observation.
        expect(events.indexOf("clear")).toBeLessThan(events.indexOf("StopInstances"));

        if (recovery === "restart-stopping") {
          await stop(child);
          const observations = events.filter((event) => event === "DescribeInstances").length;

          child = launch();
          await expect
            .poll(() => events.filter((event) => event === "DescribeInstances").length)
            .toBeGreaterThan(observations);
          expect(store.getReusableWorker(workerId)?.state).toBe("stopping");
        }

        stopped = true;
        await expect.poll(() => store.getReusableWorker(workerId)?.state).toBe("stopped");
        expect(store.getReusableWorker(workerId)?.clearedVersion).toBe(2);
        expect(events.filter((event) => event === "StopInstances")).toHaveLength(1);
        expect(events.filter((event) => event === "clear")).toHaveLength(1);
      } else {
        expect(
          (
            await callback("cleanup", {
              workerId,
              bootId: recovery === "stale-boot" ? "stale-boot" : "boot-1",
            })
          ).status,
        ).toBe(409);
        expect(store.getReusableWorker(workerId)?.state).toBe("quarantined");
        expect(events).not.toContain("clear");
      }

      if (recovery !== "observe-stopped" && recovery !== "restart-stopping") {
        expect(events).not.toContain("StopInstances");
      }

      await testInfo.attach("main-remote-readiness-receipt", {
        body: JSON.stringify({
          cloud,
          events,
          recoveredLease: store.getReusableWorker(workerId)?.state,
        }),
        contentType: "application/json",
      });
    } finally {
      if (child) {
        await stop(child);
      }

      database.$client.close();
      await new Promise<void>((resolve) => external.close(() => resolve()));
      await new Promise<void>((resolve) => objects.close(() => resolve()));
      await rm(root, { recursive: true, force: true });
    }
  });
}

async function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }

  const exited = once(child, "exit");
  child.kill("SIGTERM");
  await exited;
}

async function unusedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();

  if (!address || !(address instanceof Object)) {
    throw new Error("No ephemeral port");
  }

  await new Promise<void>((resolve) => server.close(() => resolve()));

  return address.port;
}
