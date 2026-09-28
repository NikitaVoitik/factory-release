import { execFile, spawn, type ChildProcess } from "node:child_process";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { digestAttemptCredential } from "../../src/attempt-credential.ts";
import type { LaunchRequest, WorkerHandle } from "../../src/dispatcher/local-dispatcher.ts";
import {
  LocalSoftwareProcessLauncher,
  type WorkerExit,
} from "../../src/dispatcher/local-software-process-launcher.ts";
import { openFactoryDatabase } from "../../src/persistence/database.ts";
import { TaskStore } from "../../src/persistence/task-store.ts";

const MAIN = fileURLToPath(new URL("../../src/api/main.ts", import.meta.url));

const SOFTWARE_WORKER = fileURLToPath(
  new URL("../../src/worker/software-worker-main.ts", import.meta.url),
);

const run = promisify(execFile);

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

async function workerRequest(
  port: number,
  certificate: Buffer | undefined,
  path: string,
  method: string,
  token?: string,
  body?: string,
): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const request = httpsRequest(
      {
        hostname: "127.0.0.1",
        port,
        path,
        method,
        ca: certificate,
        headers: token ? { authorization: `Bearer ${token}` } : undefined,
      },
      (response) => {
        response.resume();
        response.once("end", () => resolve(response.statusCode ?? 0));
      },
    );

    request.once("error", reject);
    request.end(body);
  });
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

test("worker-only HTTPS accepts scoped callbacks without exposing management routes", async ({
  request: _request,
}, testInfo) => {
  const root = await mkdtemp(join(tmpdir(), "factory-worker-https-"));
  const databasePath = join(root, "factory.sqlite");
  const keyPath = join(root, "server.key");
  const certificatePath = join(root, "server.crt");
  const token = "synthetic-attempt-secret";
  const statuses: number[] = [];
  let tlsVerified = false;
  let persisted = false;
  let workerExited: number | null = null;

  let child: ChildProcess | undefined;
  let worker: WorkerHandle | undefined;
  let database: ReturnType<typeof openFactoryDatabase> | undefined;

  try {
    const apiPort = await unusedPort();
    const workerPort = await unusedPort();
    database = openFactoryDatabase(databasePath);
    const store = new TaskStore(database);

    store.createTask("synthetic-task", {
      source: "cli",
      title: "Synthetic HTTPS callback",
      description: "No real work or user data.",
      complexity: "S",
      taskTypes: [],
    });
    const claim = store.claimNext();

    if (!claim) {
      throw new Error("Synthetic task was not queued");
    }

    const started = store.startClaim(
      claim.id,
      claim.claimId,
      "synthetic-attempt",
      claim.taskVersion,
      digestAttemptCredential(token),
    );

    expect(started.accepted).toBe(true);
    const task = store.getTask("synthetic-task");

    if (!task) {
      throw new Error("Synthetic task disappeared before launching its worker");
    }

    const launchRequest: LaunchRequest = {
      attemptId: "synthetic-attempt",
      claim,
      task,
    };

    database.$client.close();
    database = undefined;

    await run("openssl", [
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
    const certificate = await readFile(certificatePath);
    child = spawn(process.execPath, [MAIN], {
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

    const call = (path: string, method: string, credential?: string, body?: string) =>
      workerRequest(workerPort, certificate, path, method, credential, body);

    const forbidden = await Promise.all([
      call("/tasks/synthetic-task", "GET"),
      call("/tasks", "POST", token, '{"title":"untrusted"}'),
      call("/tasks/notion", "POST", token),
      call("/dispatch", "POST", token),
      call("/tasks/synthetic-task/qa-report", "GET", token),
      call("/tasks/synthetic-task/software-attempts/synthetic-attempt/failed", "GET", token),
      call("/tasks/%ZZ/software-attempts/synthetic-attempt/failed", "POST", token),
    ]);

    expect(forbidden).toEqual([404, 404, 404, 404, 404, 404, 404]);

    const resultPath = "/tasks/synthetic-task/software-attempts/synthetic-attempt/failed";
    await expect(workerRequest(workerPort, undefined, resultPath, "POST", token)).rejects.toThrow();

    const missingToken = await call(resultPath, "POST");
    const wrongToken = await call(resultPath, "POST", "wrong-token");
    expect([missingToken, wrongToken]).toEqual([401, 401]);

    const qaRoute = await call("/tasks/synthetic-task/qa-attempts/any/passed", "POST");

    const publicationRoute = await call(
      "/tasks/synthetic-task/software-attempts/synthetic-attempt/publications",
      "POST",
    );

    expect([qaRoute, publicationRoute]).toEqual([401, 401]);

    const exit = deferred<WorkerExit>();

    const launcher = new LocalSoftwareProcessLauncher(
      process.execPath,
      [SOFTWARE_WORKER],
      `https://127.0.0.1:${workerPort}`,
      {
        PATH: process.env.PATH,
        HOME: root,
        NODE_EXTRA_CA_CERTS: certificatePath,
        FACTORY_SOFTWARE_AGENT_EXECUTABLE: process.execPath,
        FACTORY_SOFTWARE_AGENT_ARGS: JSON.stringify([
          "-e",
          "process.stdin.resume(); process.stdin.on('end', () => console.log('not-a-publication'))",
        ]),
      },
      exit.resolve,
    );

    worker = await launcher.launch(launchRequest, { bearerToken: token });
    await worker.start();
    await expect(exit.promise).resolves.toEqual({ code: 0, signal: null });
    workerExited = 0;

    const localTask = await fetch(`http://127.0.0.1:${apiPort}/tasks/synthetic-task`);
    expect(localTask.status).toBe(200);
    await expect(localTask.json()).resolves.toMatchObject({
      task: { id: "synthetic-task", activeAttempt: null },
    });

    // A quarantined work-order token must not turn an uncertain worker exit
    // into a terminal result or a new publication, even if a callback arrives late.
    const quarantinedToken = "synthetic-quarantined-token";
    const quarantinedDatabase = openFactoryDatabase(databasePath);

    try {
      const quarantinedStore = new TaskStore(quarantinedDatabase);
      quarantinedStore.createTask("quarantined-task", {
        source: "cli",
        title: "Synthetic uncertain worker",
        description: "No user data.",
        complexity: "S",
        taskTypes: [],
      });
      expect(
        quarantinedStore.reserveNextWorkOrder(
          "quarantined-attempt",
          digestAttemptCredential(quarantinedToken),
        )?.task.id,
      ).toBe("quarantined-task");
      expect(quarantinedStore.quarantineWorkOrder("quarantined-attempt")).toBe(true);

      const lateCallback = await call(
        "/tasks/quarantined-task/software-attempts/quarantined-attempt/failed",
        "POST",
        quarantinedToken,
      );

      expect(lateCallback).toBe(401);
      expect(quarantinedStore.getWorkOrderStatus("quarantined-attempt")?.status).toBe(
        "quarantined",
      );
      expect(
        quarantinedStore.finishSoftwareAttempt("quarantined-task", "quarantined-attempt", {
          outcome: "failed",
        }),
      ).toMatchObject({ accepted: false, reason: "attempt_quarantined" });
      expect(
        quarantinedStore.recordSoftwarePublication("quarantined-task", "quarantined-attempt", {
          repository: "client",
          branch: "synthetic",
          url: "https://github.com/example-org/client/pull/8",
        }),
      ).toBe(false);
      expect(quarantinedStore.getWorkOrderStatus("quarantined-attempt")?.status).toBe(
        "quarantined",
      );
      statuses.push(lateCallback);
    } finally {
      quarantinedDatabase.$client.close();
    }

    statuses.push(...forbidden, missingToken, wrongToken, qaRoute, publicationRoute);
    tlsVerified = true;
    persisted = true;
  } finally {
    try {
      await testInfo.attach("worker-https-receipt", {
        body: Buffer.from(JSON.stringify({ statuses, tlsVerified, persisted, workerExited })),
        contentType: "application/json",
      });
    } finally {
      worker?.abort();

      if (child && child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
        await new Promise<void>((resolve) => child?.once("close", () => resolve()));
      }

      database?.$client.close();

      await rm(root, { recursive: true, force: true });
    }
  }
});

interface Deferred<Value> {
  readonly promise: Promise<Value>;
  readonly resolve: (value: Value) => void;
}

function deferred<Value>(): Deferred<Value> {
  let resolver: ((value: Value) => void) | undefined;

  const promise = new Promise<Value>((resolve) => {
    resolver = resolve;
  });

  if (!resolver) {
    throw new Error("Deferred result has no resolver");
  }

  return { promise, resolve: resolver };
}
