import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { isCoordinatorOnlyEnvironmentVariable } from "../dispatcher/worker-environment.ts";
import {
  AgentInvocationDiagnostics,
  invocationSpawnErrorCode,
  type InvocationDiagnosticContext,
  type InvocationOutcome,
} from "./agent-invocation-diagnostics.ts";
import type { CommandRunner } from "./command-runner.ts";
import { AGENT_TIMEOUT_MS } from "../agent-timeout.ts";

const DEFAULT_RUN_MS = AGENT_TIMEOUT_MS;

const STOP_GRACE_MS = 1_000;

/**
 * Standalone conversations own a POSIX process group. Managed QA inherits
 * the supervised invocation group; its caller owns descendant quiescence.
 */
export class LocalAgentCommand implements CommandRunner {
  private readonly environment: NodeJS.ProcessEnv;
  private readonly cwd: string | undefined;
  private readonly ownership: "standalone" | "managed-qa";
  private readonly diagnosticContext: InvocationDiagnosticContext | undefined;

  constructor(
    environment: NodeJS.ProcessEnv,
    cwd?: string,
    ownership: "standalone" | "managed-qa" = "standalone",
    diagnosticContext?: InvocationDiagnosticContext,
  ) {
    this.environment = environment;
    this.cwd = cwd;
    this.ownership = ownership;
    this.diagnosticContext = diagnosticContext;
  }

  async run(executable: string, args: readonly string[], input: string): Promise<boolean> {
    const timeoutMs = Number(this.environment.FACTORY_AGENT_RUN_TIMEOUT_MS ?? DEFAULT_RUN_MS);

    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
      throw new Error("FACTORY_AGENT_RUN_TIMEOUT_MS must be a positive timer-safe integer");
    }

    const diagnostics = this.diagnosticContext
      ? await AgentInvocationDiagnostics.create(this.diagnosticContext, this.environment)
      : undefined;

    return (await this.execute(executable, args, input, timeoutMs, undefined, diagnostics)).success;
  }

  /** Read-only CLI discovery; private command output never enters error diagnostics. */
  async read(
    executable: string,
    args: readonly string[],
    bounds: { readonly maxBytes: number; readonly timeoutMs: number },
  ): Promise<string> {
    if (
      !Number.isSafeInteger(bounds.maxBytes) ||
      bounds.maxBytes < 1 ||
      bounds.maxBytes > 2_147_483_647 ||
      !Number.isSafeInteger(bounds.timeoutMs) ||
      bounds.timeoutMs < 1 ||
      bounds.timeoutMs > 2_147_483_647
    ) {
      throw new Error("Invalid local command read bounds");
    }

    try {
      const result = await this.execute(executable, args, "", bounds.timeoutMs, bounds.maxBytes);

      if (!result.success) {
        throw new Error("Local command read failed");
      }

      return result.output;
    } catch {
      throw new Error("Local command read failed or exceeded its bounds");
    }
  }

  private async execute(
    executable: string,
    args: readonly string[],
    input: string,
    timeoutMs: number,
    maxBytes?: number,
    diagnostics?: AgentInvocationDiagnostics,
  ): Promise<{ readonly success: boolean; readonly output: string }> {
    if (process.platform === "win32") {
      throw new Error("Local agent runs require a POSIX operating system");
    }

    const standalone = this.ownership === "standalone";

    const outcome: InvocationOutcome = {
      exitCode: null,
      signal: null,
      spawnError: null,
      stdinError: false,
      timedOut: false,
      interrupted: false,
    };

    let child: ChildProcess;

    try {
      child = spawn(executable, args, {
        // Managed QA's supervisor owns the invocation group and descendants.
        detached: standalone,
        env: this.environment,
        cwd: this.cwd,
        stdio: [
          "pipe",
          maxBytes === undefined && !diagnostics ? "ignore" : "pipe",
          diagnostics ? "pipe" : "ignore",
        ],
      });
    } catch (error) {
      outcome.spawnError = error;
      await diagnostics?.finish(outcome);
      // eslint-disable-next-line preserve-caught-error -- native error causes carry executable arguments
      throw new Error(`Local command could not start (${invocationSpawnErrorCode(error)})`);
    }

    let timedOut = false;
    let interrupted = false;
    let inputFailed = false;
    let outputExceeded = false;
    let bytes = 0;
    const chunks: Buffer[] = [];
    let forceStop: NodeJS.Timeout | undefined;
    let pipeDeadline: NodeJS.Timeout | undefined;

    const releaseDiagnosticPipes = () => {
      if (!diagnostics) {
        return;
      }

      for (const name of ["stdout", "stderr"] as const) {
        const stream = child[name];

        if (stream && !stream.readableEnded) {
          diagnostics[name].incomplete = true;
        }

        stream?.destroy();
      }
    };

    child.once("exit", (code, signal) => {
      outcome.exitCode = code;
      outcome.signal = signal;

      // Drain normal pipe EOF, but a descendant may retain the inherited
      // descriptors forever. Managed callers still own descendant cleanup.
      if (diagnostics) {
        // The execution deadline belongs to the direct child, not inherited
        // diagnostic pipes. A completed run must not become a timeout.
        clearTimeout(timer);
        pipeDeadline = setTimeout(releaseDiagnosticPipes, STOP_GRACE_MS);
      }
    });

    const terminate = () => {
      // A descendant may retain the pipe after the direct child exits.
      // Release our reader so bounded reads can reach caller-owned cleanup.
      if (diagnostics) {
        releaseDiagnosticPipes();
      } else {
        child.stdout?.destroy();
      }

      if (!standalone && (child.exitCode !== null || child.signalCode !== null)) {
        return;
      }

      signalChild(child.pid, "SIGTERM", standalone);

      forceStop ??= setTimeout(() => {
        if (standalone || (child.exitCode === null && child.signalCode === null)) {
          signalChild(child.pid, "SIGKILL", standalone);
        }
      }, STOP_GRACE_MS);
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      if (diagnostics) {
        diagnostics.stdout.add(chunk);

        return;
      }

      bytes += chunk.length;

      if (maxBytes !== undefined && bytes > maxBytes) {
        outputExceeded = true;
        terminate();
      } else if (!outputExceeded) {
        chunks.push(chunk);
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => diagnostics?.stderr.add(chunk));

    const interrupt = () => {
      interrupted = true;
      terminate();
    };

    const timer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, timeoutMs);

    process.once("SIGINT", interrupt);
    process.once("SIGTERM", interrupt);

    try {
      const completed = new Promise<boolean>((resolve, reject) => {
        child.once("error", (error) => {
          outcome.spawnError = error;
          // Node spawn errors carry executable arguments on the Error object.
          // Only an allowlisted code may leave this private boundary.
          reject(new Error(`Local command could not start (${invocationSpawnErrorCode(error)})`));
        });
        child.once("close", (code, signal) => resolve(code === 0 && signal === null));
      });

      const stdin = child.stdin;

      if (!stdin) {
        throw new Error("Local command input is unavailable");
      }

      // A command that exits before reading its prompt can close stdin early.
      stdin.on("error", () => {
        inputFailed = true;
      });
      stdin.end(input);
      const success = await completed;

      if (timedOut || interrupted) {
        throw new Error("The named agent run timed out or was interrupted");
      }

      return {
        success: success && !inputFailed && !outputExceeded,
        output: outputExceeded ? "" : Buffer.concat(chunks).toString("utf8"),
      };
    } finally {
      clearTimeout(timer);
      clearTimeout(forceStop);
      clearTimeout(pipeDeadline);
      process.removeListener("SIGINT", interrupt);
      process.removeListener("SIGTERM", interrupt);

      try {
        if (standalone) {
          await stopProcessGroup(child.pid);
        }
      } finally {
        outcome.stdinError = inputFailed;
        outcome.timedOut = timedOut;
        outcome.interrupted = interrupted;
        await diagnostics?.finish(outcome);
      }
    }
  }
}

function signalChild(pid: number | undefined, signal: NodeJS.Signals, group = true): void {
  if (!pid) {
    return;
  }

  try {
    process.kill(group ? -pid : pid, signal);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) {
      throw error;
    }
  }
}

function groupExists(pid: number): boolean {
  try {
    process.kill(-pid, 0);

    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH") {
      return false;
    }

    throw error;
  }
}

async function stopProcessGroup(pid: number | undefined): Promise<void> {
  if (!pid || !groupExists(pid)) {
    return;
  }

  signalChild(pid, "SIGTERM");
  const deadline = Date.now() + STOP_GRACE_MS;

  await waitForGroupExit(pid, deadline);

  if (groupExists(pid)) {
    signalChild(pid, "SIGKILL");
    await waitForGroupExit(pid, Date.now() + STOP_GRACE_MS);

    if (groupExists(pid)) {
      throw new Error("Could not stop the named agent process group");
    }
  }
}

async function waitForGroupExit(pid: number, deadline: number): Promise<void> {
  if (!groupExists(pid) || Date.now() >= deadline) {
    return;
  }

  await new Promise((resolve) => setTimeout(resolve, 25));
  await waitForGroupExit(pid, deadline);
}

const BASE_ENVIRONMENT = [
  "PATH",
  "USER",
  "LOGNAME",
  "LANG",
  "LC_ALL",
  "TERM",
  "SSL_CERT_FILE",
  "FACTORY_AGENT_RUN_TIMEOUT_MS",
];

/**
 * Own a short private temporary directory for the invocation, independent of
 * retained HOME/session paths. Managed callers must quiesce their descendants
 * before removal; standalone LocalAgentCommand calls already own their groups.
 * No coordinator-only settings or arbitrary inherited secrets enter Codex.
 */
export async function withLocalAgentEnvironment<Result>(
  source: NodeJS.ProcessEnv,
  runDirectory: string,
  run: (environment: NodeJS.ProcessEnv) => Promise<Result>,
  quiesce?: () => Promise<void>,
): Promise<Result> {
  const environment: NodeJS.ProcessEnv = {};

  for (const name of BASE_ENVIRONMENT) {
    if (source[name]) {
      environment[name] = source[name];
    }
  }

  for (const name of (source.FACTORY_AGENT_ALLOW_ENV ?? "").split(",").filter(Boolean)) {
    if (
      !/^[A-Z][A-Z0-9_]*$/u.test(name) ||
      isCoordinatorOnlyEnvironmentVariable(name) ||
      name === "HOME" ||
      name === "CODEX_HOME"
    ) {
      throw new Error(`Invalid FACTORY_AGENT_ALLOW_ENV entry: ${name}`);
    }

    if (source[name]) {
      environment[name] = source[name];
    }
  }

  environment.HOME = runDirectory;
  // Authentication and installed MCP definitions remain in the operator's
  // Codex home. This is not a host filesystem read boundary.
  const codexHome = source.CODEX_HOME ?? (source.HOME ? join(source.HOME, ".codex") : undefined);

  if (!codexHome) {
    throw new Error("CODEX_HOME or HOME is required for a local named agent");
  }

  environment.CODEX_HOME = codexHome;
  // os.tmpdir() may itself be an inherited long session path. POSIX /tmp is
  // intentionally short enough for Chromium's Unix socket suffixes.
  const temporaryDirectory = await mkdtemp("/tmp/fa-");
  environment.TMPDIR = temporaryDirectory;

  try {
    return await run(environment);
  } finally {
    await quiesce?.();
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}
