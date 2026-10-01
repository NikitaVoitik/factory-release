import { spawn, execFile, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { openFactoryDatabase } from "../../src/persistence/database.ts";
import { TaskStore } from "../../src/persistence/task-store.ts";

// Runtime contract: local Cloud opt-in must not require AWS/HTTPS/S3, must
// reject unknown backend before binding, and must never fall back to local
// software. Synthetic subprocesses only; no installed CLI/auth is invoked.
test("local Cloud opt-in starts without AWS and submits through the explicit native backend", async ({
  request: _request,
}, testInfo) => {
  const root = await mkdtemp(join(tmpdir(), "factory-native-startup-"));
  const database = openFactoryDatabase(join(root, "factory.sqlite"));
  const store = new TaskStore(database);
  let child: ChildProcess | undefined;

  try {
    const cli = join(root, "cloud");
    const gh = join(root, "gh");
    await writeFile(
      cli,
      `#!/usr/bin/env node
const args = process.argv.slice(2);
const actor = "a".repeat(64);
if(args[0] === "envs") console.log(JSON.stringify([{id:"synthetic~config",name:"synthetic",auth_actor:actor}]));
else if(args[0] === "list") console.log(JSON.stringify([{id:"native-startup",environments:[{environmentConfigId:"synthetic~config"}]}]));
else if(args[0] === "exec") {
  process.stdin.resume();
  process.stdin.on("end", () => {
    const row = {id:"native-startup",url:"https://chatgpt.com/c/native-startup",auth_actor:actor};
    console.log(JSON.stringify(row));
    console.log(JSON.stringify({...row,turn_id:"turn-1",status:"inProgress"},null,2));
  });
} else if(args[0] === "status") console.log(JSON.stringify({id:"native-startup",url:"https://chatgpt.com/c/native-startup",turn_id:"turn-1",status:"inProgress",auth_actor:actor}));
else process.exit(2);
`,
    );
    await writeFile(gh, "#!/usr/bin/env node\nconsole.log('[]');\n");
    await chmod(cli, 0o700);
    await chmod(gh, 0o700);
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();

    if (!address || !(address instanceof Object)) {
      throw new Error("No port");
    }

    await new Promise<void>((resolve) => server.close(() => resolve()));

    const env = {
      PATH: process.env.PATH,
      HOME: root,
      FACTORY_PORT: String(address.port),
      FACTORY_DATABASE_PATH: join(root, "factory.sqlite"),
      FACTORY_EXECUTION_MODE: "codex-cloud",
      FACTORY_CODEX_CLOUD_BACKEND: "codex-new-cloud",
      FACTORY_CODEX_CLOUD_ENVIRONMENT_ID: "synthetic~config",
      FACTORY_CODEX_CLOUD_BASE_BRANCH: "main",
      FACTORY_CODEX_NEW_CLOUD_EXECUTABLE: cli,
      FACTORY_GITHUB_EXECUTABLE: gh,
      FACTORY_SOFTWARE_AGENT_EXECUTABLE: "/nonexistent-local-software",
    };

    await expect(
      promisify(execFile)(
        process.execPath,
        [fileURLToPath(new URL("../../src/api/main.ts", import.meta.url))],
        {
          cwd: root,
          env: { ...env, FACTORY_CODEX_CLOUD_BACKEND: "unknown" },
          timeout: 5_000,
        },
      ),
    ).rejects.toThrow(/FACTORY_CODEX_CLOUD_BACKEND/u);
    store.createTask("startup", {
      source: "cli",
      title: "Synthetic startup",
      description: "offline",
      complexity: "S",
      taskTypes: [],
    });
    child = spawn(
      process.execPath,
      [fileURLToPath(new URL("../../src/api/main.ts", import.meta.url))],
      {
        cwd: root,
        env,
        stdio: "ignore",
      },
    );
    await expect.poll(() => store.getPendingCloudAttempts()[0]?.status).toBe("submitted");
    expect(store.getPendingCloudAttempts()[0]).toMatchObject({
      backend: "codex-new-cloud",
      cloudTaskId: "native-startup",
      cloudTurnId: "turn-1",
    });
    expect(
      database.$client.prepare("SELECT COUNT(*) AS count FROM reusable_workers").get(),
    ).toEqual({ count: 0 });
    await testInfo.attach("native-local-startup", {
      body: JSON.stringify({
        boundary: "real-main-synthetic-cli",
        cloud: store.getPendingCloudAttempts()[0],
        aws: "not-configured",
      }),
      contentType: "application/json",
    });
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill("SIGTERM");
      await exited;
    }

    database.$client.close();
    await rm(root, { recursive: true, force: true });
  }
});
