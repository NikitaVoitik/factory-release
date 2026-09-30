import { spawn, execFile, type ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, test } from "@playwright/test";
import * as v from "valibot";
import { digestAttemptCredential } from "../../src/attempt-credential.ts";
import { openFactoryDatabase } from "../../src/persistence/database.ts";
import { TaskStore } from "../../src/persistence/task-store.ts";
import { workerBootstrapParameterName } from "../../src/worker/ssm-bootstrap.ts";

const coordinatorMain = fileURLToPath(new URL("../../src/api/main.ts", import.meta.url));

const workerMain = fileURLToPath(
  new URL("../../src/worker/reusable-worker-main.ts", import.meta.url),
);

const exec = promisify(execFile);

const workerId = "worker-offline-1";

const attemptId = "attempt-offline-1";

const taskId = "task-offline-1";

const token = "synthetic-reusable-token";

// Failure modes at this process boundary: inactive SSM, invalid TLS, or a
// mismatched GET snapshot must prevent boot. Rejected boot must prevent worker
// execution. A child crash or rejected result must never send cleanup. Only an
// accepted result and normal child exit permit cleanup. TLS, rejected boot,
// crash, and success are exercised here through the real process boundary.
test("reusable worker reads SSM, verifies HTTPS, boots, executes software, then acknowledges cleanup", async ({
  request: _request,
}, testInfo) => {
  await withOfflineWorker("success", testInfo, async ({ run, store, marker, receipt }) => {
    const exit = await run(true);
    expect(receipt.failureStage).toBe("unknown");
    expect(receipt.ssmReads).toBe(1);
    expect(exit).toBe(0);
    expect(await stat(marker).then(() => true)).toBe(true);
    expect(store.getReusableWorker(workerId)?.state).toBe("stopping");
    expect(store.getTask(taskId)?.state).toBe("blocked");
    receipt.result = "accepted";
    receipt.cleanup = "acknowledged";
  });
});

test("rejected boot cannot start the software agent or deliver a result", async ({
  request: _request,
}, testInfo) => {
  await withOfflineWorker("wrong-version", testInfo, async ({ run, store, marker, receipt }) => {
    expect(await run(true)).not.toBe(0);
    expect(receipt.ssmReads).toBe(1);
    expect(
      await stat(marker).then(
        () => true,
        () => false,
      ),
    ).toBe(false);
    expect(store.getReusableWorker(workerId)?.state).toBe("quarantined");
    expect(store.getTask(taskId)?.state).toBe("implementing");
    receipt.result = "not-delivered";
    receipt.cleanup = "not-acknowledged";
  });
});

test("a child crash after boot leaves the lease running without cleanup", async ({
  request: _request,
}, testInfo) => {
  await withOfflineWorker("success", testInfo, async ({ run, store, marker, receipt }) => {
    expect(await run(false)).not.toBe(0);
    expect(receipt.ssmReads).toBe(1);
    expect(
      await stat(marker).then(
        () => true,
        () => false,
      ),
    ).toBe(false);
    expect(store.getReusableWorker(workerId)?.state).toBe("running");
    expect(store.getTask(taskId)?.state).toBe("implementing");
    receipt.result = "not-delivered";
    receipt.cleanup = "not-acknowledged";
  });
});

test("an untrusted HTTPS coordinator prevents boot and worker execution", async ({
  request: _request,
}, testInfo) => {
  await withOfflineWorker("untrusted-tls", testInfo, async ({ run, store, marker, receipt }) => {
    expect(await run(true)).not.toBe(0);
    expect(receipt.ssmReads).toBe(1);
    expect(receipt.failureStage).toBe("work-order-get");
    expect(
      await stat(marker).then(
        () => true,
        () => false,
      ),
    ).toBe(false);
    expect(store.getReusableWorker(workerId)?.state).toBe("starting");
    expect(store.getTask(taskId)?.state).toBe("implementing");
    receipt.result = "not-delivered";
    receipt.cleanup = "not-acknowledged";
  });
});

test("disabled TLS verification is rejected before reading the mailbox", async ({
  request: _request,
}, testInfo) => {
  await withOfflineWorker("success", testInfo, async ({ run, store, marker, receipt }) => {
    expect(await run(true, { NODE_TLS_REJECT_UNAUTHORIZED: "0" })).not.toBe(0);
    expect(receipt.ssmReads ?? 0).toBe(0);
    expect(
      await stat(marker).then(
        () => true,
        () => false,
      ),
    ).toBe(false);
    expect(store.getReusableWorker(workerId)?.state).toBe("starting");
    receipt.result = "not-delivered";
    receipt.cleanup = "not-acknowledged";
  });
});

interface OfflineContext {
  readonly store: TaskStore;
  readonly marker: string;
  readonly receipt: BootReceipt;
  readonly run: (
    agentConfigured: boolean,
    environmentOverrides?: NodeJS.ProcessEnv,
  ) => Promise<number | null>;
}

interface BootReceipt {
  readonly scenario: string;
  ssmReads?: number;
  failureStage?: string;
  result?: string;
  cleanup?: string;
}

async function withOfflineWorker(
  bootstrap: "success" | "wrong-version" | "untrusted-tls",
  testInfo: {
    attach: (name: string, options: { body: string; contentType: string }) => Promise<void>;
  },
  check: (context: OfflineContext) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "factory-reusable-worker-"));
  const databasePath = join(root, "factory.sqlite");
  const certPath = join(root, "server.crt");
  const keyPath = join(root, "server.key");
  const marker = join(root, "agent-ran");
  const receipt: BootReceipt = { scenario: bootstrap };
  const database = openFactoryDatabase(databasePath);
  const store = new TaskStore(database);
  let coordinator: ChildProcess | undefined;
  let ssm: Server | undefined;

  try {
    store.registerReusableWorker(workerId, "i-synthetic-offline");
    store.createTask(taskId, {
      source: "cli",
      title: "Synthetic software work",
      description: "No external work",
      complexity: "S",
      taskTypes: [],
    });
    expect(
      store.reserveNextReusableWorkOrder(workerId, attemptId, digestAttemptCredential(token)),
    ).not.toBeNull();
    expect(
      store.recordReusableWorkerBootstrapVersion(
        workerId,
        attemptId,
        1,
        bootstrap === "success" ? 1 : 2,
      ),
    ).toBe(true);
    const snapshot = store.getWorkOrder(attemptId, token);
    expect(snapshot?.attemptId).toBe(attemptId);
    expect(snapshot?.claim.taskId).toBe(taskId);
    expect(snapshot?.task.id).toBe(taskId);

    await exec("openssl", [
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
    const apiPort = await unusedPort();
    const workerPort = await unusedPort();
    coordinator = spawn(process.execPath, [coordinatorMain], {
      env: {
        PATH: process.env.PATH,
        HOME: root,
        FACTORY_DATABASE_PATH: databasePath,
        FACTORY_HOST: "127.0.0.1",
        FACTORY_PORT: String(apiPort),
        FACTORY_WORKER_HTTPS_PORT: String(workerPort),
        FACTORY_WORKER_TLS_CERT_PATH: certPath,
        FACTORY_WORKER_TLS_KEY_PATH: keyPath,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    coordinator.stderr?.resume();
    await waitForListening(coordinator);
    ssm = createServer((request, response) => {
      void (async () => {
        const body: Uint8Array[] = [];

        // SAFETY: IncomingMessage yields binary Buffer chunks unless encoding is set.
        for await (const chunk of request as AsyncIterable<Uint8Array>) {
          body.push(chunk);
        }

        const input = v.parse(
          v.object({ Name: v.string(), WithDecryption: v.boolean() }),
          JSON.parse(Buffer.concat(body).toString("utf8")),
        );

        if (
          request.headers["x-amz-target"] !== "AmazonSSM.GetParameter" ||
          input.Name !== workerBootstrapParameterName(workerId) ||
          !input.WithDecryption
        ) {
          response.writeHead(400).end();

          return;
        }

        receipt.ssmReads = (receipt.ssmReads ?? 0) + 1;
        response.setHeader("content-type", "application/x-amz-json-1.1");
        response.end(
          JSON.stringify({
            Parameter: {
              Name: workerBootstrapParameterName(workerId),
              Type: "SecureString",
              Version: 1,
              Value: JSON.stringify({ attemptId, bearerToken: token }),
            },
          }),
        );
      })().catch(() => response.writeHead(500).end());
    });
    await new Promise<void>((resolve) => ssm?.listen(0, "127.0.0.1", resolve));
    const address = ssm.address();

    if (!address || !(address instanceof Object)) {
      throw new Error("No local SSM listener");
    }

    const ssmUrl = `http://127.0.0.1:${address.port}`;

    await check({
      store,
      marker,
      receipt,
      run: async (agentConfigured, environmentOverrides = {}) => {
        const environment: NodeJS.ProcessEnv = {
          PATH: process.env.PATH,
          HOME: root,
          AWS_REGION: "us-east-1",
          AWS_ACCESS_KEY_ID: "SYNTHETIC",
          AWS_SECRET_ACCESS_KEY: "SYNTHETIC",
          AWS_ENDPOINT_URL_SSM: ssmUrl,
          FACTORY_REUSABLE_WORKER_ID: workerId,
          FACTORY_WORKER_HTTPS_ORIGIN: `https://127.0.0.1:${workerPort}`,
          ...environmentOverrides,
        };

        if (bootstrap !== "untrusted-tls") {
          environment.NODE_EXTRA_CA_CERTS = certPath;
        }

        if (agentConfigured) {
          environment.FACTORY_SOFTWARE_AGENT_EXECUTABLE = process.execPath;
          environment.FACTORY_SOFTWARE_AGENT_ARGS = JSON.stringify([
            "-e",
            "require('node:fs').writeFileSync(process.env.FACTORY_TEST_AGENT_MARKER, 'ran'); process.stdout.write('null')",
          ]);
          environment.FACTORY_TEST_AGENT_MARKER = marker;
        }

        const child = spawn(process.execPath, [workerMain], {
          env: environment,
          stdio: ["ignore", "pipe", "pipe"],
        });

        child.stdout?.resume();

        let diagnostic = "";
        child.stderr?.on("data", (chunk: Buffer) => {
          diagnostic += chunk.toString("utf8");
        });

        return await new Promise<number | null>((resolve, reject) => {
          child.once("error", reject);
          child.once("exit", (code) => {
            const match =
              /^Reusable worker (mailbox|work-order-get|work-order-match|boot|execution|cleanup) failed\s*$/u.exec(
                diagnostic,
              );

            receipt.failureStage = match?.[1] ?? "unknown";
            resolve(code);
          });
        });
      },
    });
    expect((await readFile(certPath, "utf8")).includes("BEGIN CERTIFICATE")).toBe(true);
  } finally {
    try {
      await testInfo.attach("reusable-worker-boot-receipt", {
        body: JSON.stringify(receipt),
        contentType: "application/json",
      });
    } finally {
      if (coordinator && coordinator.exitCode === null && coordinator.signalCode === null) {
        const exited = new Promise<void>((resolve) => coordinator?.once("exit", () => resolve()));
        coordinator.kill("SIGTERM");
        await exited;
      }

      if (ssm) {
        await new Promise<void>((resolve) => ssm?.close(() => resolve()));
      }

      database.$client.close();
      await rm(root, { recursive: true, force: true });
    }
  }
}

async function unusedPort(): Promise<number> {
  const server = createTcpServer();

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

  const address = server.address();

  if (!address || !(address instanceof Object)) {
    throw new Error("No ephemeral port");
  }

  await new Promise<void>((resolve) => server.close(() => resolve()));

  return address.port;
}

async function waitForListening(child: ChildProcess): Promise<void> {
  if (!child.stdout) {
    throw new Error("Coordinator stdout unavailable");
  }

  await new Promise<void>((resolve, reject) => {
    let output = "";
    const timer = setTimeout(() => reject(new Error("Coordinator startup timed out")), 10_000);
    child.stdout?.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");

      if (
        output.includes("Factory coordinator listening") &&
        output.includes("Factory worker HTTPS listening")
      ) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once("exit", () => {
      clearTimeout(timer);
      reject(new Error("Coordinator exited before listening"));
    });
  });
}
