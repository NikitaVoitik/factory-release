import { spawn } from "node:child_process";
import { join } from "node:path";
import { isCoordinatorOnlyEnvironmentVariable } from "../dispatcher/worker-environment.ts";
import type { CommandRunner } from "./command-runner.ts";

const DEFAULT_RUN_MS = 2 * 60 * 60_000;

const STOP_GRACE_MS = 1_000;

/**
 * The one-shot conversation runs as a POSIX process group. Unlike the
 * structured workers, this runner has no coordinator to abort its children.
 */
export class LocalAgentCommand implements CommandRunner {
  private readonly environment: NodeJS.ProcessEnv;
  private readonly cwd: string | undefined;

  constructor(environment: NodeJS.ProcessEnv, cwd?: string) {
    this.environment = environment;
    this.cwd = cwd;
  }

  async run(executable: string, args: readonly string[], input: string): Promise<boolean> {
    if (process.platform === "win32") {
      throw new Error("Local agent runs require a POSIX operating system");
    }

    const timeoutMs = Number(this.environment.FACTORY_AGENT_RUN_TIMEOUT_MS ?? DEFAULT_RUN_MS);

    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
      throw new Error("FACTORY_AGENT_RUN_TIMEOUT_MS must be a positive timer-safe integer");
    }

    const child = spawn(executable, args, {
      detached: true,
      env: this.environment,
      cwd: this.cwd,
      stdio: ["pipe", "ignore", "ignore"],
    });

    let timedOut = false;
    let interrupted = false;
    let inputFailed = false;

    const interrupt = () => {
      interrupted = true;
      signalGroup(child.pid, "SIGTERM");
    };

    const timer = setTimeout(() => {
      timedOut = true;
      signalGroup(child.pid, "SIGTERM");
    }, timeoutMs);

    process.once("SIGINT", interrupt);
    process.once("SIGTERM", interrupt);

    try {
      const completed = new Promise<boolean>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", (code, signal) => resolve(code === 0 && signal === null));
      });

      // A command that exits before reading its prompt can close stdin early.
      child.stdin.on("error", () => {
        inputFailed = true;
      });
      child.stdin.end(input);
      const success = await completed;

      if (timedOut || interrupted) {
        throw new Error("The named agent run timed out or was interrupted");
      }

      return success && !inputFailed;
    } finally {
      clearTimeout(timer);
      process.removeListener("SIGINT", interrupt);
      process.removeListener("SIGTERM", interrupt);
      await stopProcessGroup(child.pid);
    }
  }
}

function signalGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (!pid) {
    return;
  }

  try {
    process.kill(-pid, signal);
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

  signalGroup(pid, "SIGTERM");
  const deadline = Date.now() + STOP_GRACE_MS;

  await waitForGroupExit(pid, deadline);

  if (groupExists(pid)) {
    signalGroup(pid, "SIGKILL");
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

/** No coordinator-only settings or arbitrary inherited secrets enter Codex. */
export function localAgentEnvironment(
  source: NodeJS.ProcessEnv,
  runDirectory: string,
): NodeJS.ProcessEnv {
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
  environment.TMPDIR = join(runDirectory, "tmp");
  // Authentication and installed MCP definitions remain in the operator's
  // Codex home. This is not a host filesystem read boundary.
  const codexHome = source.CODEX_HOME ?? (source.HOME ? join(source.HOME, ".codex") : undefined);

  if (!codexHome) {
    throw new Error("CODEX_HOME or HOME is required for a local named agent");
  }

  environment.CODEX_HOME = codexHome;

  return environment;
}
