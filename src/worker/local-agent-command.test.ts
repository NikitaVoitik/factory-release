import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as v from "valibot";
import { expect, it } from "vitest";
import { parseInvocationDiagnosticMetadata } from "./agent-invocation-diagnostics.ts";
import { LocalAgentCommand, withLocalAgentEnvironment } from "./local-agent-command.ts";

it("redacts supplied source credentials without adding them to the child environment", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "agent-source-redaction-")));
  const sourceSecret = ["source", "only", "sensitive", "canary"].join("-");

  try {
    const command = new LocalAgentCommand({}, root, "standalone", {
      directory: join(root, "bundle"),
      identity: { kind: "selection" },
      redactionEnvironment: { SLACK_BOT_TOKEN: sourceSecret },
    });

    await expect(
      command.run(
        process.execPath,
        [
          "-e",
          `if(process.env.SLACK_BOT_TOKEN)process.exit(3);process.stdout.write(${JSON.stringify(sourceSecret)}+"\\n");`,
        ],
        "",
      ),
    ).resolves.toBe(true);
    expect(await readFile(join(root, "bundle", "stdout.log"), "utf8")).not.toContain(sourceSecret);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// Real child boundary owns diagnostic persistence, redaction and exit semantics.
it.each(["nonzero", "signal", "timeout", "spawn", "overflow", "unsafe"])(
  "retains safe private invocation diagnostics without changing result: %s",
  async (scenario) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "agent-diagnostics-test-")));
    const directory = join(root, "bundle");
    const secret = ["synthetic", "credential", "123456789"].join("-");
    const authSecret = ["synthetic", "auth", "987654321"].join("-");
    const reply = join(root, "reply");

    try {
      await writeFile(
        join(root, "auth.json"),
        JSON.stringify({ tokens: { access_token: authSecret } }),
      );
      await writeFile(reply, "private final reply");

      if (scenario === "unsafe") {
        await symlink(root, directory);
      }

      const command = new LocalAgentCommand(
        {
          ...process.env,
          CODEX_HOME: root,
          API_TOKEN: secret,
          FACTORY_AGENT_RUN_TIMEOUT_MS: scenario === "timeout" ? "500" : "5000",
        },
        undefined,
        "standalone",
        {
          directory,
          identity: { kind: "qa", attemptId: "attempt/startup" },
          outputLastMessage: reply,
        },
      );

      const script = `
process.stdin.resume();
const secret = process.env.API_TOKEN;
process.stdout.write("tool output\\n" + secret.slice(0, 12));
setImmediate(() => {
  process.stdout.write(secret.slice(12) + "\\n" + Buffer.from(secret).toString("base64") + "\\n");
  process.stderr.write(${JSON.stringify(authSecret)} + "\\n");
  ${
    scenario === "overflow"
      ? `const block = ("x".repeat(1023) + "\\n").repeat(26 * 1024);
  process.stdout.write(block + "actual stdout ending\\n");
  process.stderr.write("stderr beginning\\n" + block + "actual stderr ending\\n");`
      : ""
  }
  ${scenario === "timeout" ? "setInterval(() => {}, 1000);" : scenario === "signal" ? 'process.kill(process.pid, "SIGTERM");' : `process.exitCode = ${scenario === "nonzero" ? 7 : 0};`}
});`;

      const result = command.run(
        scenario === "spawn" ? join(root, "missing") : process.execPath,
        ["-e", script],
        "private prompt",
      );

      const settled = await result.then(
        (success) => ({ success, failure: false }),
        (error) => ({
          success: false,
          failure:
            error instanceof Error &&
            error.message ===
              (scenario === "timeout"
                ? "The named agent run timed out or was interrupted"
                : "Local command could not start (ENOENT)"),
        }),
      );

      expect(settled).toEqual({
        success: scenario === "overflow" || scenario === "unsafe",
        failure: scenario === "timeout" || scenario === "spawn",
      });

      if (scenario === "unsafe") {
        // eslint-disable-next-line vitest/no-conditional-expect -- this table row has no safe bundle
        await expect(readFile(join(root, "summary.json"))).rejects.toThrow("ENOENT");

        return;
      }

      const summary = parseInvocationDiagnosticMetadata(
        await readFile(join(directory, "summary.json"), "utf8"),
      );

      expect(summary.identity).toEqual({ kind: "qa", attemptId: "attempt/startup" });
      expect(summary.finalReply).toBe("present");
      expect(summary.timedOut).toBe(scenario === "timeout");
      expect(summary.exitCode).toBe(
        scenario === "nonzero" ? 7 : scenario === "overflow" ? 0 : null,
      );
      expect(summary.spawnError).toBe(scenario === "spawn" ? "ENOENT" : null);
      expect(summary.stdout.truncated).toBe(scenario === "overflow" || scenario === "timeout");
      const stdout = await readFile(join(directory, "stdout.log"), "utf8");
      const stderr = await readFile(join(directory, "stderr.log"), "utf8");
      // Boolean assertions avoid printing sensitive fixture output on regression.
      expect(
        stdout.includes(secret) ||
          stdout.includes(Buffer.from(secret).toString("base64")) ||
          stderr.includes(authSecret),
      ).toBe(false);

      for (const [name, text] of [
        ["stdout", stdout],
        ["stderr", stderr],
      ] as const) {
        expect(Buffer.byteLength(text) <= 20 * 1024 * 1024).toBe(true);
        expect(summary[name].storedBytes).toBe(Buffer.byteLength(text));

        if (scenario === "overflow") {
          // eslint-disable-next-line vitest/no-conditional-expect -- overflow row owns head/tail retention
          expect(summary[name].bytes).toBeGreaterThan(26 * 1024 * 1024);
          // eslint-disable-next-line vitest/no-conditional-expect -- overflow row owns head/tail retention
          expect(summary[name].truncated).toBe(true);
          // eslint-disable-next-line vitest/no-conditional-expect -- overflow row owns head/tail retention
          expect(text).toMatch(/omitted|truncated/u);
          // eslint-disable-next-line vitest/no-conditional-expect -- overflow row owns head/tail retention
          expect(text.endsWith(`actual ${name} ending\n`)).toBe(true);
        }
      }

      expect(stdout.startsWith("tool output\n")).toBe(scenario !== "spawn");
      expect(stderr.includes("stderr beginning\n")).toBe(scenario === "overflow");
      expect((await stat(directory)).mode & 0o777).toBe(0o700);
      expect((await stat(join(directory, "stdout.log"))).mode & 0o777).toBe(0o600);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  10_000,
);

it.each(["missing", "empty", "unsafe-auth", "managed-auth", "existing-log", "read"])(
  "fails closed for diagnostic inputs while preserving execution: %s",
  async (scenario) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "agent-diagnostics-test-")));
    const reply = join(root, "reply");
    const directory = join(root, "bundle");
    const secret = ["synthetic", "private", "credential"].join("-");

    try {
      if (scenario === "empty") {
        await writeFile(reply, "");
      }

      if (scenario === "unsafe-auth") {
        await symlink(reply, join(root, "auth.json"));
      }

      if (scenario === "managed-auth") {
        await mkdir(join(root, "installed"), { mode: 0o700 });
        await writeFile(
          join(root, "installed", "auth.json"),
          JSON.stringify({ access_token: secret }),
        );
        await symlink(join(root, "installed", "auth.json"), join(root, "auth.json"));
      }

      if (scenario === "existing-log") {
        await mkdir(directory, { mode: 0o700 });
        await symlink(reply, join(directory, "stdout.log"));
        await writeFile(reply, "untouched");
      }

      const command = new LocalAgentCommand({ CODEX_HOME: root }, undefined, "managed-qa", {
        directory,
        identity: { kind: "conversation" },
        outputLastMessage: reply,
        credentialHome: scenario === "managed-auth" ? join(root, "installed") : undefined,
      });

      if (scenario === "read") {
        // eslint-disable-next-line vitest/no-conditional-expect -- discovery row must prove no run diagnostics
        expect(
          await command.read(process.execPath, ["-e", 'process.stdout.write("discovery")'], {
            maxBytes: 64,
            timeoutMs: 1000,
          }),
        ).toBe("discovery");
        // eslint-disable-next-line vitest/no-conditional-expect -- discovery row must prove no run diagnostics
        await expect(stat(directory)).rejects.toThrow("ENOENT");

        return;
      }

      expect(
        await command.run(
          process.execPath,
          ["-e", `process.stdout.write(${JSON.stringify(secret)})`],
          "",
        ),
      ).toBe(true);

      const summary = parseInvocationDiagnosticMetadata(
        await readFile(join(directory, "summary.json"), "utf8"),
      );

      expect(summary.finalReply).toBe(
        scenario === "empty" ? "empty" : scenario === "existing-log" ? "present" : "missing",
      );

      expect(summary.diagnosticStatus).toBe(
        scenario === "unsafe-auth"
          ? "redaction-unavailable"
          : scenario === "existing-log"
            ? "write-failed"
            : "complete",
      );

      const stdout =
        scenario === "existing-log" ? "" : await readFile(join(directory, "stdout.log"), "utf8");

      expect(scenario !== "unsafe-auth" || stdout.length === 0).toBe(true);
      expect(scenario !== "managed-auth" || !stdout.includes(secret)).toBe(true);

      const unchanged =
        scenario !== "existing-log" || (await readFile(reply, "utf8")) === "untouched";

      expect(unchanged).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

it("redacts a login that Codex renewed in place during the invocation", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "agent-diagnostics-test-")));
  const directory = join(root, "bundle");
  const auth = join(root, "installed", "auth.json");
  // Not JWT- or key=value-shaped: only the learned credential set can redact it.
  const renewed = ["synthetic", "renewed", "refresh"].join("-");

  try {
    await mkdir(join(root, "installed"), { mode: 0o700 });
    await writeFile(auth, JSON.stringify({ tokens: { refresh_token: "synthetic-boot-refresh" } }));

    const command = new LocalAgentCommand({ CODEX_HOME: root }, undefined, "managed-qa", {
      directory,
      identity: { kind: "qa" },
      credentialHome: join(root, "installed"),
    });

    expect(
      await command.run(
        process.execPath,
        [
          "-e",
          `require("node:fs").writeFileSync(${JSON.stringify(auth)}, JSON.stringify({ tokens: { refresh_token: ${JSON.stringify(renewed)} } }));
process.stdout.write(${JSON.stringify(renewed)});`,
        ],
        "",
      ),
    ).toBe(true);

    const stdout = await readFile(join(directory, "stdout.log"), "utf8");
    expect(stdout).toContain("[REDACTED]");
    expect(stdout).not.toContain(renewed);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.each([
  "multiline",
  "encoded",
  "expansion",
  "pem-complete",
  "pem-open",
  "pem-nested-open",
  "pem-nested-closed",
  "pem-contained",
])(
  "retains a late failure without credential fragments or oversized persistence: %s",
  async (scenario) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "agent-diagnostics-test-")));

    const secret =
      scenario === "expansion" ? "q" : ["synthetic-part-one", "synthetic-part-two"].join("\n");

    try {
      const command = new LocalAgentCommand(
        { CODEX_HOME: root, API_TOKEN: secret },
        undefined,
        "managed-qa",
        { directory: join(root, "bundle"), identity: { kind: "qa" } },
      );

      expect(
        await command.run(
          process.execPath,
          [
            "-e",
            `
const secret = process.env.API_TOKEN;
const variant = ${scenario === "encoded" ? 'Buffer.from(secret).toString("base64")' : "secret"};
const size = ${scenario === "expansion" ? 3 : 26} * 1024 * 1024;
const output = Buffer.alloc(size, ${scenario === "expansion" ? '"q"' : '"x"'});
for (let i = 63; i < size; i += 64) output[i] = 10;
${
  scenario === "expansion"
    ? ""
    : `for (const cut of [
  10 * 1024 * 1024 - Buffer.byteLength("safe beginning\\n"),
  size - 10 * 1024 * 1024 + Buffer.byteLength("late failure marker 🙂\\n"),
]) {
  output.write(variant + "\\n", cut - 8);
  output.write("🙂\\n", cut - 65);
}`
}
${
  scenario.startsWith("pem-")
    ? `const tailCut = size - 10 * 1024 * 1024 + Buffer.byteLength("late failure marker 🙂\\n");
const begin = tailCut ${scenario === "pem-contained" ? "+ 256" : "- 80"};
const header = "-----BEGIN PRIVATE KEY-----\\n";
output.write(header, begin);
const bodyStart = begin + Buffer.byteLength(header);
const bodyEnd = ${scenario === "pem-open" || scenario === "pem-nested-open" ? "size" : "begin + 256"};
for (let at = bodyStart; at < bodyEnd; at += 17) {
  output.write("private-key-body\\n", at, Math.min(17, bodyEnd - at));
}
${
  scenario.includes("nested")
    ? `output.write("\\n" + header, tailCut + 48);
output.write("\\n-----END PRIVATE KEY-----\\n", tailCut + 112);`
    : ""
}
${scenario === "pem-open" || scenario === "pem-nested-open" ? "" : 'output.write("\\n-----END PRIVATE KEY-----\\n", bodyEnd);'}
${scenario === "pem-contained" ? 'output.write("\\nsafe tail before key\\n", tailCut + 64);' : ""}`
    : ""
}
process.stdout.write("safe beginning\\n");
process.stdout.write(output);
process.stdout.write("late failure marker 🙂\\n");
process.exitCode = 7;
`,
          ],
          "",
        ),
      ).toBe(false);
      const stdout = await readFile(join(root, "bundle", "stdout.log"), "utf8");

      const summary = parseInvocationDiagnosticMetadata(
        await readFile(join(root, "bundle", "summary.json"), "utf8"),
      );

      expect(stdout.startsWith("safe beginning\n")).toBe(true);
      // An unterminated unknown PEM makes all subsequent text sensitive, including
      // the final marker. Fail closed rather than treating that marker as framing.
      expect(stdout.endsWith("late failure marker 🙂\n")).toBe(!scenario.endsWith("open"));
      expect(stdout.includes("safe tail before key\n")).toBe(scenario === "pem-contained");
      expect(stdout).toMatch(/omitted|truncated/u);
      expect(stdout.includes("\uFFFD")).toBe(false);
      expect(
        stdout
          .replace(/^safe beginning\n/u, "")
          .replace(/late failure marker 🙂\n$/u, "")
          .replace(/safe tail before key\n/u, "")
          .replace(/\[REDACTED\]|\[[^\n]*(?:omitted|truncated)[^\n]*\]|[x\n🙂]/gu, "").length,
      ).toBe(0);
      expect(Buffer.byteLength(stdout) <= 20 * 1024 * 1024).toBe(true);
      expect(summary.stdout.storedBytes).toBe(Buffer.byteLength(stdout));
      expect(summary.stdout.bytes).toBe(
        (scenario === "expansion" ? 3 : 26) * 1024 * 1024 +
          Buffer.byteLength("safe beginning\nlate failure marker 🙂\n"),
      );
      expect(summary.stdout.truncated).toBe(true);
      expect(summary.exitCode).toBe(7);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  10_000,
);

it("redacts escaped and encoded credential variants before private persistence", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "agent-diagnostics-test-")));
  const secret = ['synthetic+"', "/credential"].join("");

  const variants = [
    encodeURIComponent(secret).replace(/%[0-9A-F]{2}/gu, (match) => match.toLowerCase()),
    Buffer.from(secret).toString("base64").replace(/=+$/u, ""),
    JSON.stringify(secret).slice(1, -1).replaceAll("/", "\\/"),
  ];

  try {
    const command = new LocalAgentCommand(
      { CODEX_HOME: root, API_TOKEN: secret },
      undefined,
      "managed-qa",
      {
        directory: join(root, "bundle"),
        identity: { kind: "qa" },
      },
    );

    expect(
      await command.run(
        process.execPath,
        ["-e", `process.stdout.write(${JSON.stringify(variants.join("\n") + "\n")});`],
        "",
      ),
    ).toBe(true);
    const stdout = await readFile(join(root, "bundle", "stdout.log"), "utf8");

    expect(variants.some((value) => stdout.includes(value))).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("settles managed diagnostic pipes without killing surviving descendants", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "agent-diagnostics-test-")));
  const pidFile = join(root, "pid");
  let pid: number | undefined;

  try {
    const command = new LocalAgentCommand(
      { CODEX_HOME: root, FACTORY_AGENT_RUN_TIMEOUT_MS: "500" },
      undefined,
      "managed-qa",
      { directory: join(root, "bundle"), identity: { kind: "qa" } },
    );

    expect(
      await command.run(
        process.execPath,
        [
          "-e",
          `
const {spawn} = require("node:child_process");
const child = spawn(process.execPath, ["-e", "process.send('ready'); setInterval(() => {}, 1000)"], {detached:true,stdio:["ignore",process.stdout,process.stderr,"ipc"]});
require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
child.once("message", () => process.exit(0));
`,
        ],
        "",
      ),
    ).toBe(true);
    pid = Number(await readFile(pidFile, "utf8"));
    const childPid = pid;

    expect(() => process.kill(childPid, 0)).not.toThrow();

    const summary = parseInvocationDiagnosticMetadata(
      await readFile(join(root, "bundle", "summary.json"), "utf8"),
    );

    expect(summary.exitCode).toBe(0);
    expect(summary.timedOut).toBe(false);
    expect(summary.stdout.truncated).toBe(true);
  } finally {
    if (!pid) {
      try {
        pid = Number(await readFile(pidFile, "utf8"));
      } catch {
        /* never spawned */
      }
    }

    if (pid) {
      process.kill(-pid, "SIGKILL");
    }

    await rm(root, { recursive: true, force: true });
  }
}, 6000);

it("retains metadata for synchronous spawn failures without exposing arguments", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "agent-diagnostics-test-")));

  try {
    const command = new LocalAgentCommand({ CODEX_HOME: root }, undefined, "managed-qa", {
      directory: join(root, "bundle"),
      identity: { kind: "qa" },
    });

    const failure = await command.run(process.execPath, ["\0private argument"], "").then(
      () => false,
      (error) =>
        error instanceof Error && error.message === "Local command could not start (UNKNOWN)",
    );

    expect(failure).toBe(true);

    const summary = parseInvocationDiagnosticMetadata(
      await readFile(join(root, "bundle", "summary.json"), "utf8"),
    );

    expect(summary.spawnError).toBe("UNKNOWN");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("retains private temporary files when caller-owned process quiescence fails", async () => {
  let temporaryDirectory: string | undefined;

  try {
    await expect(
      withLocalAgentEnvironment(
        process.env,
        "/private/agent-home",
        async (environment) => {
          temporaryDirectory = environment.TMPDIR;
          await writeFile(`${temporaryDirectory}/pending`, "owned writer may still be active");
        },
        async () => {
          throw new Error("Cannot prove quiescence");
        },
      ),
    ).rejects.toThrow("Cannot prove quiescence");
    expect(await readFile(`${temporaryDirectory}/pending`, "utf8")).toBe(
      "owned writer may still be active",
    );
  } finally {
    if (temporaryDirectory) {
      await rm(temporaryDirectory, { recursive: true, force: true });
    }
  }
});

// Primary owner: the real child-process timeout, not a fake timer or source grep.
it("honors an operator-configured agent deadline and stops a hung process", async () => {
  const command = new LocalAgentCommand({
    ...process.env,
    FACTORY_AGENT_RUN_TIMEOUT_MS: "100",
  });

  await expect(
    command.run(
      process.execPath,
      ["-e", "process.stdin.resume(); setInterval(() => {}, 1000)"],
      "",
    ),
  ).rejects.toThrow("timed out");
}, 5_000);

it.each(["0", "-1", "NaN", "1.5"])(
  "rejects an invalid agent deadline before launching: %s",
  async (value) => {
    const command = new LocalAgentCommand({ FACTORY_AGENT_RUN_TIMEOUT_MS: value });
    await expect(command.run("/must-not-launch", [], "")).rejects.toThrow(
      "FACTORY_AGENT_RUN_TIMEOUT_MS",
    );
  },
);

it("reads a command in the same private environment and cwd without returning stderr", async () => {
  const command = new LocalAgentCommand(
    { HOME: "/private/home", CODEX_HOME: "/private/codex" },
    process.cwd(),
    "managed-qa",
  );

  await expect(
    command.read(
      process.execPath,
      [
        "-e",
        'process.stderr.write("private diagnostic"); process.stdout.write(JSON.stringify([process.env.HOME, process.env.CODEX_HOME, process.cwd()]));',
      ],
      { maxBytes: 4096, timeoutMs: 1000 },
    ),
  ).resolves.toBe(JSON.stringify(["/private/home", "/private/codex", process.cwd()]));
});

it.each([
  {
    name: "nonzero exit",
    script:
      'process.stdout.write("private output"); process.stderr.write("private diagnostic"); process.exit(2)',
    maxBytes: 1024,
    timeoutMs: 1000,
  },
  {
    name: "output limit",
    script: 'process.stdout.write("private output".repeat(1000)); setInterval(() => {}, 1000)',
    maxBytes: 64,
    timeoutMs: 1000,
  },
  {
    name: "timeout",
    script:
      'process.on("SIGTERM", () => {}); process.stdout.write("private output"); setInterval(() => {}, 1000)',
    maxBytes: 1024,
    timeoutMs: 100,
  },
])(
  "bounds read failures without exposing private diagnostics: $name",
  async (test) => {
    const command = new LocalAgentCommand(process.env);

    await expect(command.read(process.execPath, ["-e", test.script], test)).rejects.toEqual(
      new Error("Local command read failed or exceeded its bounds"),
    );
  },
  5000,
);

it.each([
  { maxBytes: 0, timeoutMs: 1000 },
  { maxBytes: 1.5, timeoutMs: 1000 },
  { maxBytes: 1024, timeoutMs: 0 },
  { maxBytes: 1024, timeoutMs: 2_147_483_648 },
])("rejects invalid read bounds before launching: %j", async (bounds) => {
  await expect(new LocalAgentCommand({}).read("/must-not-launch", [], bounds)).rejects.toThrow(
    "bounds",
  );
});

it.each(["timeout", "overflow", "resistant leader"])(
  "settles managed reads without killing the caller's group: %s",
  async (scenario) => {
    // A separate caller-owned group lets the fixture retain a resistant pipe
    // descendant without exposing Vitest's own process group to cleanup.
    const fixture = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { LocalAgentCommand } from ${JSON.stringify(new URL("./local-agent-command.ts", import.meta.url).href)};
const scenario = ${JSON.stringify(scenario)};
let ready = false;
let leaderExited = false;
let leaderPid;
let descendantPid;
const sockets = new Set();
const server = createServer(socket => {
  sockets.add(socket);
  let text = "";
  socket.on("data", chunk => {
    text += chunk;
    let newline;
    while ((newline = text.indexOf("\\n")) !== -1) {
      const event = JSON.parse(text.slice(0, newline));
      text = text.slice(newline + 1);
      if (event.ready) {
        ready = true;
        leaderPid = event.leaderPid;
        descendantPid = event.descendantPid;
      }
      if (event.leaderExited) leaderExited = true;
    }
  });
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const port = server.address().port;
const descendant = \`
const net = require("node:net");
const leaderPid = process.ppid;
process.on("SIGTERM", () => {});
const socket = net.connect(\${port}, "127.0.0.1", () => {
  socket.write(JSON.stringify({ready:true,leaderPid,descendantPid:process.pid})+"\\\\n");
  process.send("ready");
  const observeExit = () => {
    try { process.kill(leaderPid, 0); setTimeout(observeExit, 5); }
    catch {
      socket.write(JSON.stringify({leaderExited:true})+"\\\\n");
      if (\${JSON.stringify(scenario)} === "overflow") process.stdout.write("x".repeat(65));
    }
  };
  observeExit();
});
setInterval(() => {}, 1000);
\`;
const leader = scenario === "resistant leader"
  ? \`
const net = require("node:net");
process.on("SIGTERM", () => {});
net.connect(\${port}, "127.0.0.1", function () {
  this.write(JSON.stringify({ready:true,leaderPid:process.pid})+"\\\\n");
  process.stdout.write("x".repeat(65));
});
setInterval(() => {}, 1000);
\`
  : \`
const { spawn } = require("node:child_process");
const child = spawn(process.execPath, ["-e", \${JSON.stringify(descendant)}], {
  stdio: ["ignore", process.stdout, "ignore", "ipc"],
});
child.once("message", () => process.exit(0));
\`;
const alive = pid => {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
};
let finished = false;
function finish(settled, errorMessage) {
  if (finished) return;
  finished = true;
  clearTimeout(guard);
  process.send({
    settled, ready, leaderExited, errorMessage,
    leaderAlive: alive(leaderPid), descendantAlive: alive(descendantPid),
  });
  for (const socket of sockets) socket.destroy();
  // Keep the listening server (and owned group anchor) alive after reporting.
  // The parent owns group cleanup and awaits this fixture's exit.
}
const guard = setTimeout(() => finish(false), 4000);
new LocalAgentCommand(process.env, undefined, "managed-qa")
  .read(process.execPath, ["-e", leader], {maxBytes:64,timeoutMs:1500})
  .then(() => finish(true, "unexpected success"), error => finish(true, error.message));
`,
      ],
      { detached: true, stdio: ["ignore", "ignore", "ignore", "ipc"] },
    );

    const stopFixture = () => {
      if (!fixture.pid) {
        return;
      }

      try {
        process.kill(-fixture.pid, "SIGKILL");
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) {
          throw error;
        }
      }
    };

    try {
      const message: unknown = (await once(fixture, "message"))[0];

      const result = v.parse(
        v.object({
          ready: v.boolean(),
          leaderExited: v.boolean(),
          settled: v.boolean(),
          errorMessage: v.optional(v.string()),
          leaderAlive: v.boolean(),
          descendantAlive: v.boolean(),
        }),
        message,
      );

      expect(result.ready).toBe(true);
      expect(result.leaderExited).toBe(scenario !== "resistant leader");
      expect(result.settled).toBe(true);
      expect(result.errorMessage).toBe("Local command read failed or exceeded its bounds");
      expect(result.leaderAlive).toBe(false);
      expect(result.descendantAlive).toBe(scenario !== "resistant leader");
    } finally {
      stopFixture();

      if (fixture.exitCode === null && fixture.signalCode === null) {
        await once(fixture, "exit");
      }
    }
  },
  10_000,
);
