import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { openFactoryDatabase } from "../persistence/database.ts";
import { TaskStore } from "../persistence/task-store.ts";
import { CodexCloudDispatcher } from "./codex-cloud-dispatcher.ts";
import { readCommand } from "./codex-cloud-cli.ts";
import { CloudInvocationDiagnostics } from "../worker/cloud-invocation-diagnostics.ts";
import { parseCloudDiagnosticTrace } from "../worker/cloud-diagnostic-schema.ts";
import { parseInvocationDiagnosticMetadata } from "../worker/agent-invocation-diagnostics.ts";

// Process owner: independently prove classification of actual child lifecycle,
// without diagnostic mocks or changing the runner's production watchdog.
/* eslint-disable vitest/no-conditional-expect -- real child modes have distinct observable outcomes */
test.each(["spawn", "nonzero", "signal", "timeout", "output-limit", "success"] as const)(
  "Cloud command diagnostics preserve protocol and classify real %s",
  async (mode) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "cloud-command-diagnostics-")));
    const directory = join(root, "diagnostics");
    await mkdir(directory, { mode: 0o700 });

    try {
      const diagnostics = await CloudInvocationDiagnostics.create(
        {
          directory,
          identity: {
            kind: "conversation",
            conversationId: "f9416149-0fc5-4f6f-a226-bbc8f90b2734",
          },
        },
        {
          factoryConversationId: "f9416149-0fc5-4f6f-a226-bbc8f90b2734",
          factoryTurnId: "fb0f86b5-48d5-45e9-af12-a3e1fe6d2e29",
          remoteThreadId: "remote-thread",
          remoteTurnId: "remote-turn",
        },
        { HOME: root },
      );

      const script = {
        spawn: "",
        nonzero:
          'process.stderr.write("ordinary-native-marker native-rpc-denied\\n");process.exitCode=4;',
        signal: 'process.kill(process.pid,"SIGTERM");',
        timeout: 'process.stderr.write("ordinary-timeout-marker\\n");setInterval(()=>{},1000);',
        "output-limit": 'process.stdout.write("x".repeat(8192));setInterval(()=>{},1000);',
        success: 'process.stdout.write(\'  {"protocol":"unchanged"} \\n\');',
      }[mode];

      const command = diagnostics.step("read", "unknown", () =>
        readCommand(
          mode === "spawn" ? join(root, "missing") : process.execPath,
          ["-e", script],
          "",
          4096,
          mode === "timeout" ? 100 : 2000,
          diagnostics,
        ),
      );

      if (mode === "success") {
        await expect(command).resolves.toBe('{"protocol":"unchanged"}');
      } else {
        await expect(command).rejects.toThrow(
          mode === "spawn"
            ? "Cloud command could not start"
            : "Cloud command did not complete safely",
        );
      }

      await diagnostics.finish(mode === "success" ? "completed" : "failed");

      const trace = parseCloudDiagnosticTrace(
        await readFile(join(directory, "cloud-trace.json"), "utf8"),
      );

      expect(trace.stages).toContainEqual(
        expect.objectContaining({
          stage: "read",
          category: mode === "success" ? null : `cli-${mode}`,
        }),
      );
      expect(trace.stages[0].cli).toMatchObject({
        exitCode: mode === "success" ? 0 : mode === "nonzero" ? 4 : null,
        timedOut: mode === "timeout",
        outputLimited: mode === "output-limit",
      });
      expect(trace.cliSummaryMeaning).toBe("last-command-not-remote-verdict");
      const stderr = await readFile(join(directory, "stderr.log"), "utf8");

      if (mode === "nonzero") {
        expect(stderr).toContain("ordinary-native-marker");
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  5000,
);

// Failure inventory: an auxiliary stderr-only descendant keeps child.close
// pending after the leader's valid stdout and exit. The caller owns the detached
// fixture group; production must neither wait indefinitely nor kill that group.
test.each([false, true])(
  "Cloud protocol settles with a live stderr-only descendant (capture=%s)",
  async (capture) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "cloud-inherited-stderr-")));
    const directory = join(root, "diagnostics");
    const pidPath = join(root, "holder-pid");
    await mkdir(directory, { mode: 0o700 });
    let command: Promise<string> | undefined;
    let watchdog: NodeJS.Timeout | undefined;

    try {
      const diagnostics = capture
        ? await CloudInvocationDiagnostics.create(
            {
              directory,
              identity: {
                kind: "conversation",
                conversationId: "f9416149-0fc5-4f6f-a226-bbc8f90b2734",
              },
            },
            {
              factoryConversationId: "f9416149-0fc5-4f6f-a226-bbc8f90b2734",
              factoryTurnId: "fb0f86b5-48d5-45e9-af12-a3e1fe6d2e29",
              remoteThreadId: "remote-thread",
              remoteTurnId: "remote-turn",
            },
            { HOME: root },
          )
        : undefined;

      const script = `
const fs = require("node:fs");
const {spawn} = require("node:child_process");
const holder = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], {detached:true,stdio:["ignore","ignore",2]});
holder.on("spawn", () => {
  fs.writeFileSync(${JSON.stringify(pidPath)}, String(holder.pid));
  holder.unref();
  fs.writeSync(2, "queued-stderr-marker\\n".repeat(4096));
  fs.writeSync(1, '{"protocol":"unchanged"}\\n');
});
`;

      command = readCommand(process.execPath, ["-e", script], "", 4096, 5000, diagnostics);

      const bounded = Promise.race([
        command,
        new Promise<never>((_resolve, reject) => {
          watchdog = setTimeout(
            () => reject(new Error("Auxiliary stderr held protocol open")),
            2000,
          );
        }),
      ]);

      await expect(bounded).resolves.toBe('{"protocol":"unchanged"}');
      const pid = Number(await readFile(pidPath, "utf8"));
      expect(() => process.kill(pid, 0)).not.toThrow();

      if (diagnostics) {
        await diagnostics.finish("completed");

        const summary = parseInvocationDiagnosticMetadata(
          await readFile(join(directory, "summary.json"), "utf8"),
        );

        expect(summary).toMatchObject({
          exitCode: 0,
          signal: null,
          timedOut: false,
          stderr: { truncated: true },
        });
        const stderr = await readFile(join(directory, "stderr.log"), "utf8");
        const queued = "queued-stderr-marker\n".repeat(4096);
        expect(stderr.startsWith(queued)).toBe(true);
        expect(stderr.slice(queued.length)).toMatch(/omitted|truncated/u);
      }
    } finally {
      clearTimeout(watchdog);
      const pid = Number(await readFile(pidPath, "utf8").catch(() => "0"));

      if (pid > 0) {
        try {
          process.kill(-pid, "SIGKILL");
        } catch (error) {
          if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) {
            // eslint-disable-next-line no-unsafe-finally -- surface failure to clean the caller-owned fixture group
            throw error;
          }
        }
      }

      await command?.catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  },
  10_000,
);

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
