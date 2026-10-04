import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile, rm, writeFile } from "node:fs/promises";
import * as v from "valibot";
import { expect, it } from "vitest";
import { LocalAgentCommand, withLocalAgentEnvironment } from "./local-agent-command.ts";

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
  server.close();
  process.exit(0);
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
