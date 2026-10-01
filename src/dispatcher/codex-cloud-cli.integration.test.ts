import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { openFactoryDatabase } from "../persistence/database.ts";
import { TaskStore } from "../persistence/task-store.ts";
import { CodexCloudDispatcher } from "./codex-cloud-dispatcher.ts";
import { readCommand } from "./codex-cloud-cli.ts";

// Privacy failure matrix: native preflight JSON/schema/command errors escape
// before reservation and get logged by the runner; raw stdout or error causes
// must never escape. Other native errors are contained by submission/reconcile.
test.each(["malformed", "schema", "command"])(
  "native %s preflight errors are sanitized before reservation",
  async (mode) => {
    const root = await mkdtemp(join(tmpdir(), "factory-cloud-preflight-"));
    const database = openFactoryDatabase(join(root, "factory.sqlite"));
    const store = new TaskStore(database);
    const cli = join(root, "cloud");
    const execPath = join(root, "exec");
    const marker = "SYNTHPRIV";

    try {
      await writeFile(
        cli,
        `#!/usr/bin/env node
const fs = require("node:fs");
if(process.argv[2] === "envs") {
  console.log(${JSON.stringify(mode === "schema" ? JSON.stringify([{ id: marker, name: {} }]) : marker)});
  process.exit(${mode === "command" ? 1 : 0});
}
fs.writeFileSync(${JSON.stringify(execPath)}, "unexpected exec");
process.exit(2);
`,
      );
      await chmod(cli, 0o700);
      store.createTask("preflight", {
        source: "cli",
        title: "Synthetic preflight",
        description: "",
        complexity: "S",
        taskTypes: [],
      });

      const dispatcher = new CodexCloudDispatcher(store, {
        backend: "codex-new-cloud",
        environmentId: "synthetic~config",
        baseBranch: "main",
        newCloudExecutable: cli,
        githubExecutable: cli,
        qaDispatcher: { dispatchNext: async () => ({ type: "queue_empty" as const }) },
      });

      let surfaced: unknown;

      try {
        await dispatcher.dispatchNext();
      } catch (error) {
        surfaced = error;
      }

      expect(surfaced).toBeInstanceOf(Error);
      expect(String(surfaced)).not.toContain(marker);
      expect(String(surfaced)).toBe("Error: Cloud environment preflight did not complete safely");
      expect(surfaced).not.toHaveProperty("cause");
      expect(store.getTask("preflight")?.state).toBe("software_queued");
      expect(store.getQueuedEntries()).toHaveLength(1);
      expect(
        database.$client.prepare("SELECT COUNT(*) AS count FROM codex_cloud_attempts").get(),
      ).toEqual({ count: 0 });
      await expect(readFile(execPath)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      database.$client.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);

// Transport failure matrix: an output-bound child ignores SIGTERM and remains
// alive indefinitely; readCommand must reject promptly and leave no orphan.
// A test watchdog bounds the regression itself, not production behavior. It
// never waits out the production 120-second timeout or hides failure with sleep.
test("shared Cloud command hard-kills SIGTERM-resistant oversized output without exposing content", async () => {
  const root = await mkdtemp(join(tmpdir(), "factory-cloud-output-"));
  const cli = join(root, "oversized");
  const pidPath = join(root, "pid");
  let watchdog: NodeJS.Timeout | undefined;
  let timedOut = false;
  let command: Promise<string> | undefined;

  try {
    await writeFile(
      cli,
      `#!/usr/bin/env node
const fs = require("node:fs");
process.on("SIGTERM", () => {});
fs.writeFileSync(${JSON.stringify(pidPath)}, String(process.pid));
process.stderr.write("SYNTHETIC-PRIVATE-STDERR");
process.stdout.write("SYNTHETIC-PRIVATE-STDOUT" + "x".repeat(2_100_000));
setInterval(() => {}, 1000);
`,
    );
    await chmod(cli, 0o700);
    command = readCommand(cli, []);

    const bounded = Promise.race([
      command,
      new Promise<never>((_resolve, reject) => {
        watchdog = setTimeout(() => {
          timedOut = true;
          reject(new Error("Output-bound child survived the command boundary"));
        }, 5_000);
      }),
    ]);

    await expect(bounded).rejects.toThrow(/^Cloud command did not complete safely$/u);
    const pid = Number(await readFile(pidPath, "utf8"));
    expect(() => process.kill(pid, 0)).toThrow(/ESRCH/u);
  } finally {
    clearTimeout(watchdog);

    if (timedOut) {
      const pid = Number(await readFile(pidPath, "utf8"));
      // Cleanup only the known synthetic child if the pre-fix owner left it live.
      process.kill(pid, "SIGKILL");
    }

    await command?.catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
}, 10_000);
