import { execFile, spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { digestAttemptCredential } from "../../src/attempt-credential.ts";
import { openFactoryDatabase } from "../../src/persistence/database.ts";
import { TaskStore } from "../../src/persistence/task-store.ts";

const execute = promisify(execFile);

const main = fileURLToPath(new URL("../../src/api/main.ts", import.meta.url));

// Failure matrix: missing/wrong token or worker identity cannot acknowledge
// another lease; a wrong mailbox version quarantines that attempt; cleanup
// before a result or from another boot cannot advance stop intent; accepted
// result alone cannot free a worker; malformed input cannot crash the listener;
// an unauthenticated partial body cannot occupy an open lifecycle request.
test("the worker HTTPS lifecycle fences boots and requires same-boot cleanup after a result", async ({
  request: _request,
}, testInfo) => {
  const root = await mkdtemp(join(tmpdir(), "factory-worker-lifecycle-"));
  const databasePath = join(root, "factory.sqlite");
  const certificatePath = join(root, "server.crt");
  const keyPath = join(root, "server.key");
  const receipt: Record<string, number | string | boolean> = {};
  let child: ChildProcess | undefined;
  let database: ReturnType<typeof openFactoryDatabase> | undefined;

  try {
    database = openFactoryDatabase(databasePath);
    const store = new TaskStore(database);

    store.registerReusableWorker("worker-1", "i-synthetic-1");
    store.createTask("task-1", {
      source: "cli",
      title: "Synthetic lifecycle work",
      description: "No user data or real agent execution",
      complexity: "S",
      taskTypes: [],
    });
    expect(
      store.reserveNextReusableWorkOrder(
        "worker-1",
        "attempt-1",
        digestAttemptCredential("synthetic-token-1"),
      )?.lease.generation,
    ).toBe(1);
    expect(store.recordReusableWorkerBootstrapVersion("worker-1", "attempt-1", 1, 1)).toBe(true);

    store.registerReusableWorker("worker-2", "i-synthetic-2");
    store.createTask("task-2", {
      source: "cli",
      title: "Synthetic stale mailbox",
      description: "No user data or real agent execution",
      complexity: "S",
      taskTypes: [],
    });
    expect(
      store.reserveNextReusableWorkOrder(
        "worker-2",
        "attempt-2",
        digestAttemptCredential("synthetic-token-2"),
      )?.lease.generation,
    ).toBe(1);
    expect(store.recordReusableWorkerBootstrapVersion("worker-2", "attempt-2", 1, 2)).toBe(true);

    const apiPort = await unusedPort();
    const workerPort = await unusedPort();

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
      certificatePath,
      "-subj",
      "/CN=127.0.0.1",
      "-addext",
      "subjectAltName=IP:127.0.0.1",
    ]);
    child = spawn(process.execPath, [main], {
      env: {
        PATH: process.env.PATH,
        HOME: root,
        FACTORY_DATABASE_PATH: databasePath,
        FACTORY_HOST: "127.0.0.1",
        FACTORY_PORT: String(apiPort),
        FACTORY_WORKER_HTTPS_PORT: String(workerPort),
        FACTORY_WORKER_TLS_CERT_PATH: certificatePath,
        FACTORY_WORKER_TLS_KEY_PATH: keyPath,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stderr?.resume();
    await waitForListening(child);

    const call = (
      path: string,
      token: string | undefined,
      body: string,
      method = "POST",
    ): Promise<number> =>
      syntheticWorkerRequest(workerPort, certificatePath, path, token, body, method);

    const boot = "/tasks/task-1/software-attempts/attempt-1/boot";
    const cleanup = "/tasks/task-1/software-attempts/attempt-1/cleanup";

    const currentBoot = JSON.stringify({
      workerId: "worker-1",
      bootId: "boot-1",
      bootstrapVersion: 1,
    });

    const cleanupBody = JSON.stringify({ workerId: "worker-1", bootId: "boot-1" });

    receipt.partialWithoutToken = await partialUnauthenticatedRequest(
      workerPort,
      await readFile(certificatePath),
      boot,
    );
    expect(receipt.partialWithoutToken).toBe(401);
    expect(await call(boot, undefined, currentBoot)).toBe(401);
    expect(await call(boot, "wrong-token", currentBoot)).toBe(401);
    expect(
      await call(
        "/tasks/task-2/software-attempts/attempt-1/boot",
        "synthetic-token-1",
        currentBoot,
      ),
    ).toBe(401);
    expect(
      await call(
        boot,
        "synthetic-token-1",
        JSON.stringify({ workerId: "worker-2", bootId: "boot-1", bootstrapVersion: 1 }),
      ),
    ).toBe(401);
    expect(await call(boot, "synthetic-token-1", "{")).toBe(400);
    expect(await call(boot, "synthetic-token-1", currentBoot, "GET")).toBe(404);
    expect(store.getReusableWorker("worker-1")?.state).toBe("starting");

    expect(await call(cleanup, "synthetic-token-1", cleanupBody)).toBe(409);
    expect(await call(boot, "synthetic-token-1", currentBoot)).toBe(204);
    expect(await call(boot, "synthetic-token-1", currentBoot)).toBe(204);
    expect(store.getReusableWorker("worker-1")?.state).toBe("running");
    expect(await call(cleanup, "synthetic-token-1", cleanupBody)).toBe(409);
    expect(store.getReusableWorker("worker-1")?.state).toBe("running");

    expect(
      await call("/tasks/task-1/software-attempts/attempt-1/failed", "synthetic-token-1", ""),
    ).toBe(200);
    expect(store.getReusableWorker("worker-1")?.state).toBe("running");
    expect(
      await call(
        cleanup,
        "synthetic-token-1",
        JSON.stringify({ workerId: "worker-1", bootId: "other-boot" }),
      ),
    ).toBe(409);
    expect(store.getReusableWorker("worker-1")?.state).toBe("running");
    expect(await call(cleanup, "synthetic-token-1", cleanupBody)).toBe(204);
    expect(store.getReusableWorker("worker-1")?.state).toBe("stopping");
    expect(
      store.reserveNextReusableWorkOrder(
        "worker-1",
        "attempt-3",
        digestAttemptCredential("another-synthetic-token"),
      ),
    ).toBeNull();

    // A reboot while stop is pending must be observed and quarantined, not
    // rejected before the durable lease sees its new boot ID.
    expect(
      await call(
        boot,
        "synthetic-token-1",
        JSON.stringify({ workerId: "worker-1", bootId: "boot-after-cleanup", bootstrapVersion: 1 }),
      ),
    ).toBe(409);
    expect(store.getReusableWorker("worker-1")?.state).toBe("quarantined");
    expect(await call(boot, "synthetic-token-1", currentBoot)).toBe(401);

    expect(
      await call(
        "/tasks/task-2/software-attempts/attempt-2/boot",
        "synthetic-token-2",
        JSON.stringify({ workerId: "worker-2", bootId: "boot-2", bootstrapVersion: 1 }),
      ),
    ).toBe(409);
    expect(store.getReusableWorker("worker-2")?.state).toBe("quarantined");
    expect(
      await call(
        "/tasks/task-2/software-attempts/attempt-2/boot",
        "synthetic-token-2",
        JSON.stringify({ workerId: "worker-2", bootId: "boot-2", bootstrapVersion: 2 }),
      ),
    ).toBe(401);

    receipt.boot = "accepted";
    receipt.result = "accepted";
    receipt.cleanup = "same-boot-only; unexpected reboot quarantined";
    receipt.firstWorkerState = store.getReusableWorker("worker-1")?.state ?? "missing";
    receipt.secondWorkerState = store.getReusableWorker("worker-2")?.state ?? "missing";
  } finally {
    try {
      await testInfo.attach("worker-lifecycle-receipt", {
        body: JSON.stringify(receipt),
        contentType: "application/json",
      });
    } finally {
      database?.$client.close();

      if (child && child.exitCode === null && child.signalCode === null) {
        const exited = new Promise<void>((resolve) => child?.once("exit", () => resolve()));

        child.kill("SIGTERM");
        await exited;
      }

      await rm(root, { recursive: true, force: true });
    }
  }
});

async function unusedPort(): Promise<number> {
  const server = createServer();

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();

  if (!address || !(address instanceof Object)) {
    throw new Error("No ephemeral TCP port assigned");
  }

  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );

  return address.port;
}

async function waitForListening(child: ChildProcess): Promise<void> {
  const stdout = child.stdout;

  if (!stdout) {
    throw new Error("Coordinator stdout is unavailable");
  }

  return new Promise<void>((resolve, reject) => {
    let output = "";

    const timer = setTimeout(() => {
      stdout.off("data", onData);
      child.off("exit", onExit);
      reject(new Error("Worker HTTPS listener did not start within 10 seconds"));
    }, 10_000);

    const onData = (part: Buffer) => {
      output += part.toString("utf8");

      if (
        output.includes("Factory coordinator listening") &&
        output.includes("Factory worker HTTPS listening")
      ) {
        clearTimeout(timer);
        stdout.off("data", onData);
        child.off("exit", onExit);
        resolve();
      }
    };

    const onExit = () => {
      clearTimeout(timer);
      stdout.off("data", onData);
      reject(new Error("Coordinator exited before both listeners started"));
    };

    stdout.on("data", onData);
    child.once("exit", onExit);
  });
}

async function syntheticWorkerRequest(
  port: number,
  certificatePath: string,
  path: string,
  token: string | undefined,
  body: string,
  method: string,
): Promise<number> {
  const script = `
const headers = { "content-type": "application/json" };
if (process.env.WORKER_TOKEN) headers.authorization = "Bearer " + process.env.WORKER_TOKEN;
const response = await fetch(process.env.WORKER_URL, {
  method: process.env.WORKER_METHOD,
  headers,
  ...(process.env.WORKER_METHOD === "POST" ? { body: process.env.WORKER_BODY } : {}),
});
console.log(response.status);
`;

  const { stdout } = await execute(process.execPath, ["--input-type=module", "-e", script], {
    env: {
      PATH: process.env.PATH,
      NODE_EXTRA_CA_CERTS: certificatePath,
      WORKER_URL: `https://127.0.0.1:${port}${path}`,
      WORKER_METHOD: method,
      WORKER_TOKEN: token,
      WORKER_BODY: body,
    },
    timeout: 5_000,
  });

  return Number(stdout.trim());
}

async function partialUnauthenticatedRequest(
  port: number,
  certificate: Buffer,
  path: string,
): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const request = httpsRequest(
      {
        hostname: "127.0.0.1",
        port,
        path,
        method: "POST",
        ca: certificate,
        headers: { "content-type": "application/json", "transfer-encoding": "chunked" },
      },
      (response) => {
        response.resume();
        response.once("end", () => {
          resolve(response.statusCode ?? 0);
          request.destroy();
        });
      },
    );

    request.setTimeout(1_500, () => request.destroy(new Error("Unauthenticated body held open")));
    request.once("error", reject);
    request.write("{");
  });
}
