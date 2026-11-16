/**
 * QA runner self-check, run inside a fresh runner container with production
 * confinement by `run-qa-worker.py check` (and by CI against the candidate image).
 *
 * Failure inventory, written before this check:
 * - The runner is root, keeps capabilities, can gain privileges, or runs without
 *   a seccomp filter (for example Docker's unconfined default on Docker Desktop).
 * - The filter is looser than the reviewed profile: setns, keyctl or
 *   perf_event_open reach the kernel instead of failing with EPERM.
 * - The Docker socket is reachable from the runner.
 * - Codex's workspace-write sandbox (bwrap) cannot start, or a write escapes it.
 * - The pinned MCP Playwright Chromium cannot launch with its sandbox, or cannot
 *   record video (FFmpeg missing).
 * - The image's browser settings are incomplete or point outside the image.
 * - ps (QA process-group cleanup), git, gh, pnpm or codex are missing.
 * - /dev/shm is too small for Chromium.
 * - A Factory MCP server the QA agent is given (qa_checks, qa_accounts,
 *   deployments) cannot start from the image, for example because a module it
 *   imports was not copied. Codex then drops that server and the agent runs
 *   without its tools (deployments, 2026-11-15).
 *
 * Prints one JSON receipt of check names only, never environment or tool output.
 */
import { spawnSync } from "node:child_process";
import type { BrowserType } from "@playwright/test";
import { mkdir, mkdtemp, readFile, rm, stat, statfs, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as v from "valibot";

const BROWSER_ENV = "/usr/local/share/product-factory-qa/qa-browser.env";

const FACTORY_ROOT = "/app";

const MIN_SHM_BYTES = 1024 ** 3;

// The stdio MCP servers structured-qa.ts starts with `node <path>` inside the runner.
const QA_MCP_SERVERS = ["qa-checks-mcp.ts", "qa-accounts-mcp.ts", "deployments-mcp.ts"];

const MCP_TOOLS_REPLY = v.object({
  jsonrpc: v.literal("2.0"),
  id: v.literal(2),
  result: v.object({ tools: v.pipe(v.array(v.unknown()), v.minLength(1)) }),
});

// The MCP's own lockfile-pinned Playwright, not the factory test runner's.
const PLAYWRIGHT = v.object({
  chromium: v.custom<BrowserType>((input) => input instanceof Object && "launch" in input),
});

// errno of setns(-1, 0), keyctl(KEYCTL_GET_KEYRING_ID, session, 0) and
// perf_event_open(NULL, 0, -1, -1, 0); EPERM (1) is the profile's denial.
const SYSCALL_PROBE = `
import ctypes, platform
numbers = {"x86_64": (308, 250, 298), "aarch64": (268, 219, 241)}[platform.machine()]
arguments = ((-1, 0), (0, -3, 0), (0, 0, -1, -1, 0))
libc = ctypes.CDLL(None, use_errno=True)
results = []
for number, values in zip(numbers, arguments):
    ctypes.set_errno(0)
    returned = libc.syscall(number, *[ctypes.c_long(value) for value in values])
    results.append(str(ctypes.get_errno() if returned == -1 else 0))
print(" ".join(results))
`;

const passed: string[] = [];

let current = "startup";

function ensure(condition: boolean): void {
  if (!condition) {
    throw new Error(current);
  }
}

function run(
  command: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
) {
  return spawnSync(command, args, {
    ...options,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 60_000,
    encoding: "utf8",
  });
}

async function step(name: string, body: () => Promise<void> | void): Promise<void> {
  current = name;
  await body();
  passed.push(name);
}

function statusFields(text: string): Map<string, string> {
  return new Map(
    text.split("\n").flatMap((line) => {
      const [key, ...value] = line.split(":");

      return key && value.length ? [[key.trim(), value.join(":").trim()] as const] : [];
    }),
  );
}

async function main(): Promise<void> {
  const scratch = await mkdtemp(join(tmpdir(), "qa-runner-check-"));
  process.env.HOME = scratch;

  try {
    await step("nonroot-without-privileges", async () => {
      const status = statusFields(await readFile("/proc/self/status", "utf8"));
      ensure(process.getuid?.() !== 0 && process.getgid?.() !== 0);
      // --cap-drop ALL empties every set, including the bounding set.
      ensure(
        ["CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb"].every((field) =>
          /^0+$/u.test(status.get(field) ?? ""),
        ),
      );
      ensure(status.get("NoNewPrivs") === "1");
      // 2 = some filter is active; the syscall probes below show which kind.
      ensure(status.get("Seccomp") === "2");
    });

    await step("seccomp-denies-privileged-syscalls", () => {
      // Unfiltered these fail differently (EBADF, success or ENOKEY, EFAULT).
      const probe = run("/usr/bin/python3", ["-I", "-c", SYSCALL_PROBE]);

      ensure(probe.status === 0 && probe.stdout.trim() === "1 1 1");
    });

    await step("no-docker-socket", async () => {
      const reachable = await Promise.all(
        ["/var/run/docker.sock", "/run/docker.sock"].map((path) =>
          stat(path).then(
            () => true,
            () => false,
          ),
        ),
      );

      ensure(!reachable.includes(true));
    });

    await step("process-and-source-tools", () => {
      for (const [command, args] of [
        ["ps", ["-axo", "pid=,pgid="]],
        ["git", ["--version"]],
        ["gh", ["--version"]],
        ["pnpm", ["--version"]],
        ["codex", ["--version"]],
      ] as const) {
        ensure(run(command, [...args]).status === 0);
      }
    });

    await step("dev-shm", async () => {
      const shm = await statfs("/dev/shm");
      ensure(shm.bsize * shm.blocks >= MIN_SHM_BYTES);
    });

    const browser = new Map<string, string>();
    await step("browser-settings", async () => {
      for (const line of (await readFile(BROWSER_ENV, "utf8")).split("\n")) {
        const match = /^export ([A-Z_]+)=([^\s'"$`\\]+)$/u.exec(line);

        if (match?.[1] && match[2]) {
          browser.set(match[1], match[2]);
        } else {
          ensure(line === "");
        }
      }

      ensure(browser.get("PLAYWRIGHT_MCP_BROWSER") === "chromium");
      ensure(browser.get("PLAYWRIGHT_MCP_HEADLESS") === "true");
      ensure(browser.get("PLAYWRIGHT_MCP_SANDBOX") === "true");
      const cache = browser.get("PLAYWRIGHT_BROWSERS_PATH") ?? "";
      const executable = browser.get("PLAYWRIGHT_MCP_EXECUTABLE_PATH") ?? "";
      ensure(cache.startsWith("/") && executable.startsWith(cache + "/"));
      ensure((await stat(cache)).isDirectory() && (await stat(executable)).isFile());
      ensure(browser.size === 5);
    });

    await step("codex-workspace-sandbox", async () => {
      const probe = join(scratch, "codex");
      const home = join(probe, "home");
      const workspace = join(probe, "workspace");
      const outside = join(probe, "outside");

      ensure(!outside.startsWith("/tmp/"));

      await mkdir(home, { recursive: true, mode: 0o700 });
      await mkdir(workspace, { mode: 0o700 });
      await writeFile(outside, "unchanged\n");

      const result = run(
        "codex",
        [
          "--config",
          'sandbox_mode="workspace-write"',
          "sandbox",
          "--",
          "/bin/sh",
          "-c",
          'printf "sandbox-ready\\n" > journal || exit 41; if (printf "escaped\\n" > "$1") 2>/dev/null; then exit 42; fi',
          "sh",
          outside,
        ],
        {
          cwd: workspace,
          // workspace-write deliberately allows $TMPDIR and /tmp. Production sets
          // neither for the agent; probe a path outside both.
          env: {
            ...Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== "TMPDIR")),
            HOME: home,
            CODEX_HOME: home,
          },
        },
      );

      ensure(result.status === 0);
      ensure((await readFile(join(workspace, "journal"), "utf8")) === "sandbox-ready\n");
      ensure((await readFile(outside, "utf8")) === "unchanged\n");
    });

    await step("qa-mcp-servers-start", async () => {
      const requests = [
        { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { jsonrpc: "2.0", id: 2, method: "tools/list" },
      ];

      for (const server of QA_MCP_SERVERS) {
        const evidence = join(scratch, "mcp", server);
        // eslint-disable-next-line no-await-in-loop -- Servers are checked one at a time.
        await mkdir(evidence, { recursive: true, mode: 0o700 });

        // Configuration is read per call; listing tools needs no backend or helper.
        const result = spawnSync(process.execPath, [join(FACTORY_ROOT, "src/worker", server)], {
          input: requests.map((request) => JSON.stringify(request) + "\n").join(""),
          stdio: ["pipe", "pipe", "pipe"],
          timeout: 60_000,
          encoding: "utf8",
          env: {
            HOME: scratch,
            PATH: process.env.PATH,
            FACTORY_QA_ARTIFACT_DIR: evidence,
            FACTORY_QA_APP_RUNTIME_SOCKET: join(scratch, "absent-app-runtime.sock"),
          },
        });

        const replies = result.stdout
          .split("\n")
          .filter(Boolean)
          .flatMap((line) => {
            try {
              const reply: unknown = JSON.parse(line);

              return [reply];
            } catch {
              return [];
            }
          });

        ensure(replies.some((reply) => v.is(MCP_TOOLS_REPLY, reply)));
      }
    });

    await step("sandboxed-chromium-video", async () => {
      const fromFactory = createRequire(join(FACTORY_ROOT, "package.json"));
      const fromMcp = createRequire(fromFactory.resolve("@playwright/mcp"));
      const { chromium } = v.parse(PLAYWRIGHT, fromMcp("playwright"));
      const videos = join(scratch, "videos");

      const browserInstance = await chromium.launch({
        executablePath: browser.get("PLAYWRIGHT_MCP_EXECUTABLE_PATH"),
        headless: true,
        chromiumSandbox: true,
      });

      try {
        const page = await browserInstance.newPage({ recordVideo: { dir: videos } });
        await page.setContent("<title>Factory QA runner</title>");
        ensure((await page.title()) === "Factory QA runner");
        const video = await page.video()?.path();
        await page.close();
        ensure(video !== undefined && dirname(video) === videos && (await stat(video)).size > 0);
      } finally {
        await browserInstance.close();
      }
    });
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

try {
  await main();
  console.log(JSON.stringify({ ok: true, checks: passed }));
} catch {
  console.log(JSON.stringify({ ok: false, checks: passed, failed: current }));
  process.exitCode = 1;
}
