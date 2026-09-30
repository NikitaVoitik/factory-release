import { spawn, execFile, type ChildProcess } from "node:child_process";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, test } from "@playwright/test";
import * as v from "valibot";
import { createWorkerHttpsServer } from "../../src/api/worker-https-server.ts";
import { ReusableWorkerStartCoordinator } from "../../src/dispatcher/reusable-worker-start-coordinator.ts";
import {
  ReusableWorkerStopCoordinator,
  type WorkerStopLease,
  type WorkerStopOutcome,
} from "../../src/dispatcher/reusable-worker-stop-coordinator.ts";
import { openFactoryDatabase } from "../../src/persistence/database.ts";
import { TaskStore } from "../../src/persistence/task-store.ts";
import { WorkerBootstrapMailbox } from "../../src/worker/ssm-bootstrap.ts";

const execute = promisify(execFile);

const workerMain = fileURLToPath(
  new URL("../../src/worker/reusable-worker-main.ts", import.meta.url),
);

const workerId = "slot-1";

const instanceId = "i-synthetic-reusable";

const keyArn = "arn:aws:kms:us-east-1:123456789012:key/11111111-2222-3333-4444-555555555555";

const fakeSsmInput = v.object({
  Name: v.string(),
  Value: v.optional(v.string()),
});

interface CycleReceipt {
  readonly attemptId: string;
  readonly instanceId: string;
  readonly generation: number;
  readonly workerExit: number | null;
  readonly stop: WorkerStopOutcome;
  readonly leaseState: string;
}

interface OfflineCycleReceipt {
  readonly cycles: CycleReceipt[];
  ssmWrites: number;
}

// Two jobs must use the same stopped instance with distinct attempts and
// generations; start persists bootstrap before launching, and HTTPS cleanup
// triggers Stop only after an accepted result. Independent stopped observation
// plus inactive mailbox version are required before the next assignment.
test("two synthetic jobs reuse one stopped worker through the full offline control path", async ({
  request: _request,
}, testInfo) => {
  const root = await mkdtemp(join(tmpdir(), "factory-reusable-cycle-"));
  const database = openFactoryDatabase(join(root, "factory.sqlite"));
  const receipt: OfflineCycleReceipt = { cycles: [], ssmWrites: 0 };
  const certPath = join(root, "server.crt");
  const keyPath = join(root, "server.key");
  const ssmSlot = new Map<string, { value: string; version: number }>();
  const workers: ChildProcess[] = [];
  let ssm: HttpServer | undefined;
  let https: ReturnType<typeof createWorkerHttpsServer> | undefined;
  let mailbox: WorkerBootstrapMailbox | undefined;

  try {
    const store = new TaskStore(database);

    expect(store.registerReusableWorker(workerId, instanceId)).toBe(true);

    for (const taskId of ["task-first", "task-second"]) {
      store.createTask(taskId, {
        source: "cli",
        title: "Synthetic reusable work",
        description: "No user data or real AWS",
        complexity: "S",
        taskTypes: [],
      });
    }

    ssm = createHttpServer((request, response) => {
      void (async () => {
        const chunks: Uint8Array[] = [];

        // SAFETY: IncomingMessage emits Buffer chunks unless setEncoding is used.
        for await (const chunk of request as AsyncIterable<Uint8Array>) {
          chunks.push(chunk);
        }

        const input = v.parse(fakeSsmInput, JSON.parse(Buffer.concat(chunks).toString("utf8")));
        const name = input.Name;
        const target = request.headers["x-amz-target"];

        response.setHeader("content-type", "application/x-amz-json-1.1");

        if (target === "AmazonSSM.PutParameter") {
          const version = (ssmSlot.get(name)?.version ?? 0) + 1;

          ssmSlot.set(name, { value: input.Value ?? "", version });
          receipt.ssmWrites += 1;
          response.end(JSON.stringify({ Version: version }));

          return;
        }

        if (target === "AmazonSSM.GetParameter") {
          const slot = ssmSlot.get(name);

          if (!slot) {
            response.statusCode = 400;
            response.end(JSON.stringify({ __type: "ParameterNotFound" }));

            return;
          }

          response.end(
            JSON.stringify({
              Parameter: {
                Name: name,
                Type: "SecureString",
                Version: slot.version,
                Value: slot.value,
              },
            }),
          );

          return;
        }

        response.statusCode = 400;
        response.end(JSON.stringify({ __type: "UnknownOperationException" }));
      })().catch(() => response.writeHead(500).end());
    });
    await new Promise<void>((resolve) => ssm?.listen(0, "127.0.0.1", resolve));
    const ssmAddress = ssm.address();

    if (!ssmAddress || !(ssmAddress instanceof Object)) {
      throw new Error("No fake SSM endpoint");
    }

    const ssmOrigin = `http://127.0.0.1:${ssmAddress.port}`;

    mailbox = new WorkerBootstrapMailbox({
      endpoint: ssmOrigin,
      region: "us-east-1",
      credentials: { accessKeyId: "SYNTHETIC", secretAccessKey: "SYNTHETIC" },
    });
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

    let state: "stopped" | "running" = "stopped";
    let resolveStop: ((outcome: WorkerStopOutcome) => void) | undefined;
    let workerExit: Promise<number | null> | undefined;
    let httpsOrigin = "";

    const stop = new ReusableWorkerStopCoordinator(store, {
      keyArn,
      mailbox,
      stopInstance: async (requestedId) => {
        expect(requestedId).toBe(instanceId);
        expect(state).toBe("running");
        state = "stopped";

        return { instanceId, state: "stopped" };
      },
      describeInstance: async (requestedId) => {
        expect(requestedId).toBe(instanceId);

        return { instanceId, state };
      },
    });

    https = createWorkerHttpsServer(
      store,
      { key: await readFile(keyPath), cert: await readFile(certPath) },
      () => undefined,
      async (lease: WorkerStopLease) => {
        const outcome = await stop.onCleanupAcknowledged(lease);

        resolveStop?.(outcome);
      },
    );
    await new Promise<void>((resolve) => https?.listen(0, "127.0.0.1", resolve));
    const httpsAddress = https.address();

    if (!httpsAddress || !(httpsAddress instanceof Object)) {
      throw new Error("No worker HTTPS listener");
    }

    httpsOrigin = `https://127.0.0.1:${httpsAddress.port}`;

    const start = new ReusableWorkerStartCoordinator(
      store,
      mailbox,
      {
        startInstance: async (requestedId) => {
          expect(requestedId).toBe(instanceId);
          expect(state).toBe("stopped");
          state = "running";

          const child = spawn(process.execPath, [workerMain], {
            env: {
              PATH: process.env.PATH,
              HOME: root,
              NODE_EXTRA_CA_CERTS: certPath,
              AWS_REGION: "us-east-1",
              AWS_ACCESS_KEY_ID: "SYNTHETIC",
              AWS_SECRET_ACCESS_KEY: "SYNTHETIC",
              AWS_ENDPOINT_URL_SSM: ssmOrigin,
              FACTORY_REUSABLE_WORKER_ID: workerId,
              FACTORY_WORKER_HTTPS_ORIGIN: httpsOrigin,
              FACTORY_SOFTWARE_AGENT_EXECUTABLE: process.execPath,
              FACTORY_SOFTWARE_AGENT_ARGS: JSON.stringify(["-e", "process.stdout.write('null')"]),
            },
            stdio: ["ignore", "pipe", "pipe"],
          });

          workers.push(child);
          child.stdout?.resume();
          child.stderr?.resume();
          workerExit = new Promise<number | null>((resolve, reject) => {
            child.once("error", reject);
            child.once("exit", (code) => resolve(code));
          });

          return { instanceId };
        },
      },
      keyArn,
    );

    const runCycle = async (generation: number): Promise<void> => {
      const stopped = new Promise<WorkerStopOutcome>((resolve) => {
        resolveStop = resolve;
      });

      const started = await start.startNext(workerId);

      expect(started.type).toBe("start_requested");

      if (started.type !== "start_requested" || !workerExit) {
        throw new Error("Synthetic worker did not start");
      }

      expect(started.instanceId).toBe(instanceId);
      expect(started.generation).toBe(generation);
      const exit = await workerExit;

      await expect(stopped).resolves.toBe("released");
      const outcome = await stopped;

      expect(exit).toBe(0);
      expect(outcome).toBe("released");
      expect(store.getReusableWorker(workerId)?.state).toBe("stopped");
      expect(store.getWorkOrderStatus(started.attemptId)?.status).toBe("completed");
      receipt.cycles.push({
        attemptId: started.attemptId,
        instanceId: started.instanceId,
        generation: started.generation,
        workerExit: exit,
        stop: outcome,
        leaseState: "stopped",
      });
      expect(JSON.parse(ssmSlot.values().next().value?.value ?? "null")).toEqual({
        inactive: true,
      });
    };

    await runCycle(1);
    await runCycle(2);

    expect(receipt.cycles[0]?.attemptId).not.toBe(receipt.cycles[1]?.attemptId);
    expect(receipt.ssmWrites).toBe(4);
    expect((await start.startNext(workerId)).type).toBe("queue_empty");
  } finally {
    try {
      await testInfo.attach("reusable-worker-cycle-receipt", {
        body: JSON.stringify(receipt),
        contentType: "application/json",
      });
    } finally {
      await Promise.all(
        workers.map(async (child) => {
          if (child.exitCode === null && child.signalCode === null) {
            const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));

            child.kill("SIGTERM");
            await exited;
          }
        }),
      );

      mailbox?.destroy();

      if (https) {
        https.closeAllConnections();
        await new Promise<void>((resolve) => https?.close(() => resolve()));
      }

      if (ssm) {
        ssm.closeAllConnections();
        await new Promise<void>((resolve) => ssm?.close(() => resolve()));
      }

      database.$client.close();
      await rm(root, { recursive: true, force: true });
    }
  }
});
