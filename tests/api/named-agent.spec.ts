import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test, expect } from "@playwright/test";
import * as v from "valibot";

const CLI = fileURLToPath(new URL("../../src/cli/main.ts", import.meta.url));

const FAKE_CODEX = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const option = (name) => args[args.indexOf(name) + 1];
let prompt = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (part) => { prompt += part; });
process.stdin.on("end", () => {
  if (args[0] !== "exec" || !args.includes("--ephemeral") || option("--sandbox") !== "workspace-write") {
    process.exitCode = 4;
    return;
  }
  if (process.env.NOTION_ACCESS_TOKEN || process.env.FACTORY_NOTION_TOKEN || process.env.FACTORY_PRIVATE_TEST_TOKEN) {
    process.exitCode = 5;
    return;
  }
  const workspace = option("--cd");
  fs.writeFileSync(path.join(workspace, "proof.json"), JSON.stringify({ prompt, args, workspace }));
  fs.writeFileSync(option("--output-last-message"), "Reply to: " + prompt.trim());
});
`;

interface RunResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

function conversationConfig(
  executable: string,
  instructions: string,
  plugins: readonly string[] = [],
) {
  return JSON.stringify({
    instructions,
    codex: {
      executable,
      model: null,
      reasoningEffort: null,
      mcps: { enabled: [], disabled: [] },
      plugins: { enabled: plugins, disabled: [] },
    },
    workspace: "scratch",
    invocations: { conversation: { input: "message", completion: "reply" } },
  });
}

function stopTestDescendant(pid: string): void {
  try {
    process.kill(Number(pid), "SIGKILL");
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) {
      throw error;
    }
  }
}

async function runCli(args: readonly string[], environment: NodeJS.ProcessEnv): Promise<RunResult> {
  const child = spawn(process.execPath, [CLI, ...args], {
    env: environment,
    stdio: ["ignore", "pipe", "pipe"],
  });

  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  child.stdout.on("data", (part: Buffer) => stdout.push(part));
  child.stderr.on("data", (part: Buffer) => stderr.push(part));

  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => {
      resolve({
        code,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
      });
    });
  });
}

test("a second configured role completes a local message run without a second worker class", async ({
  request: _request,
}, testInfo) => {
  const root = await mkdtemp(join(tmpdir(), "product-named-agent-e2e-"));
  const configs = join(root, "configs");
  const runs = join(root, "runs");
  const fakeCodex = join(root, "codex");

  try {
    await mkdir(configs);
    await writeFile(fakeCodex, FAKE_CODEX);
    await chmod(fakeCodex, 0o700);

    await Promise.all(
      [
        ["software", "You are the software agent."],
        ["writer", "You are a writer."],
      ].map(async ([name, role]) => {
        await mkdir(join(configs, name));
        await writeFile(
          join(configs, name, "config.json"),
          conversationConfig(fakeCodex, role ?? "", ["sample@test"]),
        );
      }),
    );

    const message = join(root, "request.md");
    await writeFile(message, "What should we do?");

    const env = {
      ...process.env,
      FACTORY_AGENT_CONFIG_ROOT: configs,
      FACTORY_AGENT_RUN_ROOT: runs,
      FACTORY_PRIVATE_TEST_TOKEN: "do-not-pass",
      NOTION_ACCESS_TOKEN: "do-not-pass",
      FACTORY_NOTION_TOKEN: "do-not-pass",
    };

    const first = await runCli(["agent", "run", "software", "--message-file", message], env);
    const second = await runCli(["agent", "run", "writer", "--message-file", message], env);

    expect(first.code, first.stderr).toBe(0);
    expect(second.code, second.stderr).toBe(0);
    expect(first.stdout).toContain("You are the software agent.");
    expect(second.stdout).toContain("You are a writer.");
    expect(first.stdout).toContain("What should we do?");
    expect(second.stdout).toContain("What should we do?");
    expect(first.stdout).toContain(
      "Do not commit, push, merge, open pull requests, or update Notion.",
    );

    const invalidDeadline = await runCli(["agent", "run", "software", "--message-file", message], {
      ...env,
      FACTORY_AGENT_RUN_TIMEOUT_MS: "0",
    });

    expect(invalidDeadline.code).not.toBe(0);
    expect(invalidDeadline.stderr).toContain("FACTORY_AGENT_RUN_TIMEOUT_MS");

    const entries = await readdir(runs);
    expect(entries).toHaveLength(2);

    const proofs = await Promise.all(
      entries.map(async (entry) => {
        const directory = join(runs, entry);
        expect((await stat(directory)).mode & 0o777).toBe(0o700);

        const proof = v.parse(
          v.object({ args: v.array(v.string()), workspace: v.string() }),
          JSON.parse(await readFile(join(directory, "workspace", "proof.json"), "utf8")),
        );

        expect(proof.args).toContain("--ephemeral");
        expect(proof.args).toContain("--output-last-message");
        expect(proof.args).toContain("features.plugins=true");
        expect(proof.args).toContain("plugins.sample@test.enabled=true");

        return proof;
      }),
    );

    expect(new Set(proofs.map((proof) => proof.workspace)).size).toBe(2);
    await testInfo.attach("named-agent-run-receipt", {
      body: JSON.stringify({ roles: ["software", "writer"], runCount: entries.length }),
      contentType: "application/json",
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an unsupported invocation or failed Codex exit cannot return a successful reply", async ({
  request: _request,
}, testInfo) => {
  const root = await mkdtemp(join(tmpdir(), "product-named-agent-failure-"));
  const configs = join(root, "configs");
  const runs = join(root, "runs");
  const fakeCodex = join(root, "codex");
  const message = join(root, "request.md");

  try {
    await mkdir(join(configs, "qa"), { recursive: true });
    await writeFile(message, "Help me");
    await writeFile(
      join(configs, "qa/config.json"),
      JSON.stringify({
        instructions: "Independent QA.",
        codex: {
          executable: fakeCodex,
          model: null,
          reasoningEffort: null,
          mcps: { enabled: [], disabled: [] },
          plugins: { enabled: [], disabled: [] },
        },
        workspace: "product-qa",
        invocations: {
          "structured-qa": { input: "qa-task-snapshot", completion: "qa-evidence-report" },
        },
      }),
    );

    const env = {
      ...process.env,
      FACTORY_AGENT_CONFIG_ROOT: configs,
      FACTORY_AGENT_RUN_ROOT: runs,
    };

    const unsupported = await runCli(["agent", "run", "qa", "--message-file", message], env);
    expect(unsupported.code).not.toBe(0);
    expect(unsupported.stderr).toContain("Agent invocation conversation is not supported");
    await expect(readdir(runs)).rejects.toThrow("ENOENT");

    await writeFile(
      join(configs, "qa/config.json"),
      conversationConfig(fakeCodex, "Independent software agent."),
    );
    await writeFile(fakeCodex, "#!/bin/sh\nexit 3\n");
    await chmod(fakeCodex, 0o700);
    const failure = await runCli(["agent", "run", "qa", "--message-file", message], env);
    expect(failure.code).not.toBe(0);
    expect(failure.stdout).not.toContain("Reply to:");
    await writeFile(fakeCodex, "#!/bin/sh\nexit 0\n");
    const missingReply = await runCli(["agent", "run", "qa", "--message-file", message], env);
    expect(missingReply.code).not.toBe(0);
    expect(missingReply.stdout).not.toContain("Reply to:");
    await testInfo.attach("named-agent-rejection-receipt", {
      body: JSON.stringify({
        unsupported: unsupported.code,
        failed: failure.code,
        missingReply: missingReply.code,
      }),
      contentType: "application/json",
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("deep private runs get isolated socket-safe temporary directories cleaned after success and failure", async ({
  request: _request,
}, testInfo) => {
  const root = await mkdtemp(join(tmpdir(), "product-agent-temporary-"));
  const configs = join(root, "configs");
  const runs = join(root, "deep-private-session-".repeat(6));
  const executable = join(root, "codex");

  try {
    await mkdir(join(configs, "software"), { recursive: true });
    await writeFile(
      join(configs, "software/config.json"),
      conversationConfig(executable, "Be helpful."),
    );
    await writeFile(
      executable,
      `#!/usr/bin/env node
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");
const args = process.argv.slice(2);
let prompt = "";
process.stdin.on("data", chunk => { prompt += chunk; });
process.stdin.on("end", () => {
  const failedRun = prompt.includes("fail after socket");
  const receiptPath = ${JSON.stringify(root)} + (failedRun ? "/failure.json" : "/success.json");
  const directory = path.join(process.env.TMPDIR, "playwright_chromiumdev_profile-abcdef");
  fs.mkdirSync(directory, { mode: 0o700 });
  const receipt = {
    temporaryDirectory: process.env.TMPDIR,
    privateMode: fs.statSync(process.env.TMPDIR).mode & 0o777,
    socketBound: false,
  };
  const server = net.createServer();
  server.on("error", error => {
    fs.writeFileSync(receiptPath, JSON.stringify({...receipt, socketError: error.code}));
    process.exit(3);
  });
  server.listen(path.join(directory, "SingletonSocket"), () => {
    // libuv can truncate an overlong address rather than reject listen().
    // Require the endpoint at the requested path, as Chromium does.
    try {
      if (!fs.lstatSync(path.join(directory, "SingletonSocket")).isSocket()) throw new Error("Not a socket");
    } catch (error) {
      fs.writeFileSync(receiptPath, JSON.stringify({...receipt, socketError: error.code || "missing socket"}));
      server.close(() => process.exit(3));
      return;
    }
    receipt.socketBound = true;
    fs.writeFileSync(receiptPath, JSON.stringify(receipt));
    server.close(() => {
      if (failedRun) process.exit(3);
      fs.writeFileSync(args[args.indexOf("--output-last-message") + 1], "Socket ready");
    });
  });
});
`,
      { mode: 0o700 },
    );

    const receipts = await Promise.all(
      ["success", "failure"].map(async (scenario) => {
        const message = join(root, `${scenario}.md`);
        await writeFile(message, scenario === "failure" ? "fail after socket" : "complete");

        const result = await runCli(["agent", "run", "software", "--message-file", message], {
          ...process.env,
          TMPDIR: runs,
          FACTORY_AGENT_CONFIG_ROOT: configs,
          FACTORY_AGENT_RUN_ROOT: runs,
        });

        const receipt = v.parse(
          v.object({
            temporaryDirectory: v.string(),
            privateMode: v.number(),
            socketBound: v.boolean(),
            socketError: v.optional(v.string()),
          }),
          JSON.parse(await readFile(join(root, `${scenario}.json`), "utf8")),
        );

        expect(receipt.socketError, result.stderr).toBeUndefined();
        expect(receipt.socketBound).toBe(true);
        expect(receipt.privateMode).toBe(0o700);
        expect(receipt.temporaryDirectory.startsWith(runs)).toBe(false);
        expect(result.code).toBe(scenario === "success" ? 0 : 1);
        await expect(stat(receipt.temporaryDirectory)).rejects.toThrow("ENOENT");

        return receipt;
      }),
    );

    expect(new Set(receipts.map((receipt) => receipt.temporaryDirectory)).size).toBe(2);
    await testInfo.attach("agent-temporary-lifecycle-receipt", {
      body: JSON.stringify({
        socketBoundInBothRuns: true,
        isolated: true,
        cleanedInBothRuns: true,
      }),
      contentType: "application/json",
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a completed run stops a descendant left behind by Codex", async ({
  request: _request,
}, testInfo) => {
  const root = await mkdtemp(join(tmpdir(), "product-agent-process-boundary-"));
  const configs = join(root, "configs");
  const runs = join(root, "runs");
  const executable = join(root, "codex");
  const message = join(root, "request.md");
  const pidFile = join(root, "descendant.pid");
  const stopMarker = join(root, "descendant-stopped");

  const descendantCode = [
    'const fs = require("node:fs");',
    'process.on("SIGTERM", () => { fs.writeFileSync(process.argv[1], "stopped"); process.exit(0); });',
    'process.stdout.write("ready");',
    "setInterval(() => {}, 60_000);",
  ].join("\n");

  const parentCode = `#!/usr/bin/env node
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const args = process.argv.slice(2);
const descendant = spawn(process.execPath, ["-e", ${JSON.stringify(descendantCode)}, ${JSON.stringify(stopMarker)}], {
  stdio: ["ignore", "pipe", "ignore"],
});
descendant.stdout.once("data", () => {
  fs.writeFileSync(${JSON.stringify(pidFile)}, String(descendant.pid));
  fs.writeFileSync(args[args.indexOf("--output-last-message") + 1], "Completed with a child");
  process.exit(0);
});
process.stdin.resume();
`;

  try {
    await mkdir(join(configs, "software"), { recursive: true });
    await writeFile(
      join(configs, "software/config.json"),
      conversationConfig(executable, "Be helpful."),
    );
    await writeFile(executable, parentCode, { mode: 0o700 });
    await writeFile(message, "Do a small task");

    const result = await runCli(["agent", "run", "software", "--message-file", message], {
      ...process.env,
      FACTORY_AGENT_CONFIG_ROOT: configs,
      FACTORY_AGENT_RUN_ROOT: runs,
    });

    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain("Completed with a child");
    expect(await readFile(stopMarker, "utf8")).toBe("stopped");
    await testInfo.attach("named-agent-cleanup-receipt", {
      body: JSON.stringify({ replyDelivered: true, descendantStopped: true }),
      contentType: "application/json",
    });
  } finally {
    const stopped = await readFile(stopMarker, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") {
        return null;
      }

      throw error;
    });

    if (!stopped) {
      const pid = await readFile(pidFile, "utf8").catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") {
          return null;
        }

        throw error;
      });

      if (pid) {
        stopTestDescendant(pid);
      }
    }

    await rm(root, { recursive: true, force: true });
  }
});
