import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import * as v from "valibot";

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();

  if (address === null || !(address instanceof Object)) {
    throw new Error("Expected a TCP port");
  }

  await new Promise<void>((resolve) => server.close(() => resolve()));

  return address.port;
}

test("draining preserves an active worker result and leaves queued work untouched", async ({
  request: _request,
}, testInfo) => {
  const root = await mkdtemp(join(tmpdir(), "factory-drain-"));
  const workerLog = join(root, "workers");
  const apiPort = await freePort();
  const deployPort = await freePort();
  const api = `http://127.0.0.1:${apiPort}`;
  const deploy = `http://127.0.0.1:${deployPort}`;
  const agent = join(root, "agent.cjs");

  await writeFile(
    agent,
    [
      'const fs = require("node:fs");',
      `const log = ${JSON.stringify(workerLog)};`,
      'process.stdin.once("end", () => {',
      '  fs.appendFileSync(log, process.pid + "\\n");',
      "  const hold = setInterval(() => {}, 1000);",
      '  process.once("SIGUSR2", () => { clearInterval(hold); console.log("null"); });',
      "});",
      "process.stdin.resume();",
    ].join("\n"),
  );

  const coordinator = spawn(process.execPath, ["src/api/main.ts"], {
    env: {
      ...process.env,
      FACTORY_DATABASE_PATH: join(root, "factory.sqlite"),
      FACTORY_HOST: "127.0.0.1",
      FACTORY_PORT: String(apiPort),
      FACTORY_DEPLOY_PORT: String(deployPort),
      FACTORY_SOFTWARE_AGENT_EXECUTABLE: process.execPath,
      FACTORY_SOFTWARE_AGENT_ARGS: JSON.stringify([agent]),
      FACTORY_SOFTWARE_WORKSPACE_ROOT: "",
      FACTORY_QA_AGENT_EXECUTABLE: "",
      FACTORY_QA_WORKSPACE_ROOT: "",
      FACTORY_AGENT_SESSION_BUCKET: "",
      NOTION_ACCESS_TOKEN: "",
      NOTION_TASKS_DATA_SOURCE_ID: "",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  const exited = once(coordinator, "exit");
  coordinator.stdout.resume();
  coordinator.stderr.resume();

  const workers = async () =>
    (await readFile(workerLog, "utf8").catch(() => ""))
      .trim()
      .split("\n")
      .filter(Boolean)
      .map(Number);

  const status = async () => {
    const response = await fetch(`${deploy}/drain`);
    expect(response.status).toBe(200);

    return v.parse(
      v.object({
        draining: v.boolean(),
        ready: v.boolean(),
        activeAttempts: v.number(),
        activeWorkers: v.nullable(v.number()),
      }),
      await response.json(),
    );
  };

  const createTask = async (title: string) => {
    const response = await fetch(`${api}/tasks`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title, description: "Synthetic deployment drain.", complexity: "S" }),
    });

    expect(response.status).toBe(201);

    return v.parse(v.object({ task: v.object({ id: v.string() }) }), await response.json());
  };

  try {
    await expect
      .poll(async () => (await fetch(`${deploy}/drain`).catch(() => null))?.status ?? 0)
      .toBe(200);
    const first = await createTask("First attempt");
    await expect.poll(async () => (await workers()).length).toBe(1);
    const second = await createTask("Keep this task queued");

    expect((await status()).activeAttempts).toBe(1);
    expect((await fetch(`${deploy}/drain`, { method: "POST" })).status).toBe(200);
    expect(await status()).toMatchObject({
      draining: true,
      ready: false,
      activeAttempts: 1,
      activeWorkers: 1,
    });
    const rejectedDispatch = await fetch(`${api}/dispatch`, { method: "POST" });
    expect(rejectedDispatch.status).toBe(503);
    expect(await workers()).toHaveLength(1);

    process.kill((await workers())[0], "SIGUSR2");
    await expect.poll(async () => (await status()).ready).toBe(true);
    expect(await workers()).toHaveLength(1);
    const completed = await fetch(`${api}/tasks/${first.task.id}`);
    expect(completed.status).toBe(200);
    await expect(completed.json()).resolves.toMatchObject({
      task: { state: "blocked", activeAttempt: null },
    });
    const queued = await fetch(`${api}/tasks/${second.task.id}`);
    await expect(queued.json()).resolves.toMatchObject({
      task: { state: "software_queued", activeAttempt: null },
    });
    expect((await fetch(`${deploy}/drain`, { method: "DELETE" })).status).toBe(200);
    await expect.poll(async () => (await workers()).length).toBe(2);
    process.kill((await workers())[1], "SIGUSR2");
    await expect
      .poll(async () => {
        const response = await fetch(`${api}/tasks/${second.task.id}`);

        const body = v.parse(
          v.object({ task: v.object({ state: v.string() }) }),
          await response.json(),
        );

        return body.task.state;
      })
      .toBe("blocked");

    await testInfo.attach("deployment-drain-receipt", {
      body: JSON.stringify({
        activeWorkerCompleted: true,
        queuedTaskStayedQueuedUntilResume: true,
        resumedWorkerCompleted: true,
      }),
      contentType: "application/json",
    });
  } finally {
    coordinator.kill("SIGTERM");
    await exited;

    for (const pid of await workers()) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // A completed worker is already gone.
      }
    }

    await rm(root, { recursive: true, force: true });
  }
});
