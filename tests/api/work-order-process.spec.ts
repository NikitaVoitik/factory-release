import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, test } from "@playwright/test";
import * as v from "valibot";
import { openFactoryDatabase } from "../../src/persistence/database.ts";
import { TaskStore } from "../../src/persistence/task-store.ts";

const main = fileURLToPath(new URL("../../src/api/main.ts", import.meta.url));

const execute = promisify(execFile);

interface WorkOrderReceipt {
  mode: "work-order";
  tlsVerified: boolean;
  attemptId?: string;
  denied?: readonly (number | string)[];
  quarantined?: boolean;
}

// Failure matrix at the process owner boundary:
// absent/wrong token and untrusted TLS cannot read the snapshot; local HTTP cannot expose it;
// a worker cannot run without GET; worker exit without a result quarantines without retry;
// no credentials or task body are included in the receipt.
test("opt-in work-order process pins authenticated input and quarantines uncertain exit", async ({
  request: _request,
}, testInfo) => {
  const root = await mkdtemp(join(tmpdir(), "factory-work-order-"));
  const databasePath = join(root, "factory.sqlite");
  const keyPath = join(root, "tls.key");
  const certPath = join(root, "tls.crt");
  const agentReceiptPath = join(root, "agent-receipt.json");
  const apiPort = await availablePort();
  const workerPort = await availablePort();
  let child: ChildProcess | undefined;

  const receipt: WorkOrderReceipt = { mode: "work-order", tlsVerified: false };

  try {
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
    const db = openFactoryDatabase(databasePath);

    try {
      new TaskStore(db).createTask("work-order-synthetic", {
        source: "cli",
        title: "Pinned synthetic work",
        description: "Synthetic snapshot before reservation",
        complexity: "S",
        taskTypes: [],
      });
    } finally {
      db.$client.close();
    }

    child = spawn(process.execPath, [main], {
      env: {
        PATH: process.env.PATH,
        HOME: root,
        FACTORY_DATABASE_PATH: databasePath,
        FACTORY_HOST: "127.0.0.1",
        FACTORY_PORT: String(apiPort),
        FACTORY_WORKER_HTTPS_PORT: String(workerPort),
        FACTORY_WORKER_TLS_CERT_PATH: certPath,
        FACTORY_WORKER_TLS_KEY_PATH: keyPath,
        FACTORY_WORKER_TRANSPORT: "work-order",
        FACTORY_WORKER_URL: `https://127.0.0.1:${workerPort}`,
        NODE_EXTRA_CA_CERTS: certPath,
        FACTORY_SOFTWARE_AGENT_EXECUTABLE: process.execPath,
        FACTORY_SOFTWARE_AGENT_ARGS: JSON.stringify([
          "-e",
          `let text="";process.stdin.on("data",part=>text+=part);process.stdin.on("end",()=>{const work=JSON.parse(text);process.on("SIGUSR1",()=>{process.kill(process.ppid,"SIGKILL");process.exit(0)});setInterval(()=>{},1000);require("node:fs").writeFileSync(${JSON.stringify(agentReceiptPath)},JSON.stringify({pid:process.pid,attemptId:work.attemptId,title:work.task.title}));});`,
        ]),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stderr?.resume();
    await listening(child);

    const api = `http://127.0.0.1:${apiPort}`;
    const certificate = await readFile(certPath);
    let attemptId = "";
    await expect(async () => {
      const response = await fetch(`${api}/tasks/work-order-synthetic`);

      const body = v.parse(
        v.object({
          task: v.object({
            activeAttempt: v.nullable(v.object({ id: v.string() })),
          }),
        }),
        await response.json(),
      );

      attemptId = body.task?.activeAttempt?.id ?? "";
      expect(attemptId).not.toBe("");
    }).toPass();

    await expect(() => expect(existsSync(agentReceiptPath)).toBe(true)).toPass();

    const agentReceipt = v.parse(
      v.object({ pid: v.number(), attemptId: v.string(), title: v.string() }),
      JSON.parse(await readFile(agentReceiptPath, "utf8")),
    );

    expect(agentReceipt).toMatchObject({ attemptId, title: "Pinned synthetic work" });
    receipt.attemptId = attemptId;

    const path = `/work-orders/${encodeURIComponent(attemptId)}`;
    expect(await workOrderGet(workerPort, certificate, path)).toBe(401);
    expect(await workOrderGet(workerPort, certificate, path, "wrong-synthetic-credential")).toBe(
      401,
    );
    await expect(
      workOrderGet(workerPort, undefined, path, "wrong-synthetic-credential"),
    ).rejects.toThrow();
    expect((await fetch(`${api}${path}`)).status).toBe(404);
    receipt.tlsVerified = true;
    receipt.denied = [401, 401, "untrusted_tls", 404];

    process.kill(agentReceipt.pid, "SIGUSR1");
    await expect(async () => {
      const response = await fetch(`${api}/tasks/work-order-synthetic`);

      const body = v.parse(
        v.object({
          workOrder: v.object({ status: v.string() }),
        }),
        await response.json(),
      );

      expect(body.workOrder.status).toBe("quarantined");
    }).toPass();
    const repeated = await fetch(`${api}/dispatch`, { method: "POST" });
    expect(v.parse(v.object({ type: v.string() }), await repeated.json()).type).toBe("queue_empty");

    child.kill("SIGTERM");
    await new Promise<void>((resolve) => child?.once("close", () => resolve()));
    child = undefined;

    const reopened = openFactoryDatabase(databasePath);

    try {
      const order = new TaskStore(reopened).getWorkOrderStatus(attemptId);
      expect(order?.status).toBe("quarantined");
      expect(new TaskStore(reopened).getTask("work-order-synthetic")?.activeAttempt?.id).toBe(
        attemptId,
      );
      receipt.quarantined = true;
    } finally {
      reopened.$client.close();
    }
  } finally {
    await testInfo.attach("work-order-process-receipt", {
      body: JSON.stringify(receipt),
      contentType: "application/json",
    });

    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      await new Promise<void>((resolve) => child?.once("close", () => resolve()));
    }

    await rm(root, { recursive: true, force: true });
  }
});

async function availablePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();

  if (!address || !(address instanceof Object)) {
    throw new Error("No ephemeral port");
  }

  await new Promise<void>((resolve) => server.close(() => resolve()));

  return address.port;
}

async function listening(child: ChildProcess): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    let stdout = "";
    const timeout = setTimeout(() => reject(new Error("Coordinator startup timed out")), 10_000);
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();

      if (
        stdout.includes("Factory coordinator listening") &&
        stdout.includes("Factory worker HTTPS listening")
      ) {
        clearTimeout(timeout);
        resolve();
      }
    });
    child.once("exit", () => {
      clearTimeout(timeout);
      reject(new Error("Coordinator exited before listening"));
    });
  });
}

async function workOrderGet(port: number, ca: Buffer | undefined, path: string, token?: string) {
  return new Promise<number>((resolve, reject) => {
    const request = httpsRequest(
      {
        hostname: "127.0.0.1",
        port,
        path,
        ca,
        headers: token ? { authorization: `Bearer ${token}` } : undefined,
      },
      (response) => {
        response.resume();
        response.once("end", () => resolve(response.statusCode ?? 0));
      },
    );

    request.once("error", reject);
    request.end();
  });
}
