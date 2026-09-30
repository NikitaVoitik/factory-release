import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { createWorkerHttpsServer } from "../../src/api/worker-https-server.ts";
import { digestAttemptCredential } from "../../src/attempt-credential.ts";
import {
  LocalSoftwareProcessLauncher,
  type WorkerExit,
} from "../../src/dispatcher/local-software-process-launcher.ts";
import type { WorkerHandle } from "../../src/dispatcher/local-dispatcher.ts";
import { openFactoryDatabase } from "../../src/persistence/database.ts";
import { TaskStore } from "../../src/persistence/task-store.ts";

const execute = promisify(execFile);

const softwareWorker = fileURLToPath(
  new URL("../../src/worker/software-worker-main.ts", import.meta.url),
);

interface WorkOrderCallbackReceipt {
  callbackPath?: string;
  exitCode?: number | null;
  result?: string;
}

// A fetched work order must use the coordinator origin, not /work-orders, for
// its result callback. The existing interrupted-process proof never posts one.
test("a software worker fetched over HTTPS posts its result to the coordinator root", async ({
  request: _request,
}, testInfo) => {
  const root = await mkdtemp(join(tmpdir(), "factory-work-order-callback-"));
  const keyPath = join(root, "server.key");
  const certPath = join(root, "server.crt");
  const receipt: WorkOrderCallbackReceipt = { result: "not_accepted" };
  const database = openFactoryDatabase(join(root, "factory.sqlite"));
  let server: ReturnType<typeof createWorkerHttpsServer> | undefined;
  let worker: WorkerHandle | undefined;

  try {
    const store = new TaskStore(database);
    const token = "synthetic-callback-token";

    store.createTask("synthetic-callback-task", {
      source: "cli",
      title: "Synthetic callback root",
      description: "No user data",
      complexity: "S",
      taskTypes: [],
    });

    const reserved = store.reserveNextWorkOrder(
      "synthetic-attempt",
      digestAttemptCredential(token),
    );

    if (!reserved) {
      throw new Error("Synthetic work order was not reserved");
    }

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
    server = createWorkerHttpsServer(store, {
      key: await readFile(keyPath),
      cert: await readFile(certPath),
    });
    server.on("request", (request) => {
      if (request.method === "POST") {
        receipt.callbackPath = request.url;
      }
    });
    await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
    const address = server.address();

    if (!address || !(address instanceof Object)) {
      throw new Error("Worker HTTPS listener has no port");
    }

    const origin = `https://127.0.0.1:${address.port}`;
    let resolveExit: ((exit: WorkerExit) => void) | undefined;

    const exited = new Promise<WorkerExit>((resolve) => {
      resolveExit = resolve;
    });

    const launcher = new LocalSoftwareProcessLauncher(
      process.execPath,
      [softwareWorker],
      origin,
      {
        PATH: process.env.PATH,
        HOME: root,
        NODE_EXTRA_CA_CERTS: certPath,
        FACTORY_SOFTWARE_AGENT_EXECUTABLE: process.execPath,
        FACTORY_SOFTWARE_AGENT_ARGS: JSON.stringify([
          "-e",
          "process.stdout.write('not-a-publication')",
        ]),
      },
      (exit) => resolveExit?.(exit),
      undefined,
      origin,
    );

    worker = await launcher.launch(reserved, { bearerToken: token });
    await worker.start();
    const exit = await exited;

    receipt.exitCode = exit.code;
    expect(exit).toEqual({ code: 0, signal: null });
    expect(receipt.callbackPath).toBe(
      "/tasks/synthetic-callback-task/software-attempts/synthetic-attempt/failed",
    );
    expect(store.getWorkOrderStatus("synthetic-attempt")?.status).toBe("completed");
    receipt.result = "accepted";
  } finally {
    try {
      await testInfo.attach("work-order-callback-receipt", {
        body: JSON.stringify(receipt),
        contentType: "application/json",
      });
    } finally {
      worker?.abort();

      if (server) {
        await new Promise<void>((resolve, reject) =>
          server?.close((error) => (error ? reject(error) : resolve())),
        );
      }

      database.$client.close();
      await rm(root, { recursive: true, force: true });
    }
  }
});
