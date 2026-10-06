import { spawn } from "node:child_process";
import * as v from "valibot";
import type { CloudInvocationDiagnostics } from "../worker/cloud-invocation-diagnostics.ts";
import type { InvocationOutcome } from "../worker/agent-invocation-diagnostics.ts";

const TASK_URL = /^https:\/\/chatgpt\.com\/codex\/tasks\/([A-Za-z0-9_-]+)$/u;

const TASK = v.object({
  id: v.string(),
  url: v.string(),
  status: v.string(),
  environment_id: v.nullable(v.string()),
});

const TASK_PAGE = v.object({
  tasks: v.array(TASK),
  cursor: v.nullable(v.string()),
});

export type CloudTask = v.InferOutput<typeof TASK>;

// Neither command stderr nor child errors are forwarded: both can contain user
// content. The prompt is written exclusively to a pipe, never argv or a file.
export async function readCommand(
  executable: string,
  args: readonly string[],
  input = "",
  outputLimit = 2_000_000,
  timeoutMs = 120_000,
  diagnostics?: CloudInvocationDiagnostics,
): Promise<string> {
  const child = spawn(executable, [...args], {
    stdio: ["pipe", "pipe", diagnostics ? "pipe" : "ignore"],
    timeout: timeoutMs,
    killSignal: "SIGKILL",
  });

  const outcome: InvocationOutcome = {
    exitCode: null,
    signal: null,
    spawnError: null,
    stdinError: false,
    timedOut: false,
    interrupted: false,
  };

  const timeout = setTimeout(() => {
    outcome.timedOut = true;
  }, timeoutMs);

  timeout.unref();
  child.once("exit", () => clearTimeout(timeout));
  let stderrDrain: NodeJS.Timeout | undefined;

  child.once("exit", () => {
    const stderr = child.stderr;

    if (!diagnostics || !stderr || stderr.readableEnded || stderr.destroyed) {
      return;
    }

    // Only this auxiliary pipe is bounded after direct exit. A descendant may
    // inherit it indefinitely; preserve queued bytes without changing stdout's
    // protocol boundary or terminating processes owned by another caller.
    stderrDrain = setTimeout(() => {
      if (!stderr.readableEnded && !stderr.destroyed) {
        try {
          diagnostics.stderrIncomplete();
        } catch {
          /* capture is auxiliary */
        }

        stderr.destroy();
      }
    }, 250);
    stderrDrain.unref();
  });
  child.stderr?.once("close", () => clearTimeout(stderrDrain));
  const output: Buffer[] = [];
  let size = 0;
  child.stdout?.on("data", (part: Buffer) => {
    try {
      diagnostics?.stdout(part);
    } catch {
      /* capture is auxiliary */
    }

    size += part.length;

    if (size > outputLimit) {
      child.kill("SIGKILL");
    } else {
      output.push(part);
    }
  });
  child.stderr?.on("data", (part: Buffer) => {
    try {
      diagnostics?.stderr(part);
    } catch {
      /* capture is auxiliary */
    }
  });
  // EPIPE after an early child failure is reported by the close status below.
  child.stdin?.on("error", () => {
    outcome.stdinError = true;
  });
  child.stdin?.end(input);

  let code: number | null;

  try {
    code = await new Promise<number | null>((resolve, reject) => {
      child.once("error", (error) => {
        outcome.spawnError = error;
        reject(new Error("Cloud command could not start"));
      });
      child.once("close", (exitCode, signal) => {
        outcome.exitCode = exitCode;
        outcome.signal = signal;
        resolve(exitCode);
      });
    });
  } finally {
    clearTimeout(timeout);
    clearTimeout(stderrDrain);

    try {
      diagnostics?.commandFinished(outcome, size > outputLimit);
    } catch {
      /* capture is auxiliary */
    }
  }

  if (code !== 0 || size > outputLimit) {
    throw new Error("Cloud command did not complete safely");
  }

  return Buffer.concat(output).toString("utf8").trim();
}

export function cloudTaskId(url: string): string | null {
  return TASK_URL.exec(url)?.[1] ?? null;
}

export async function listCloudTasks(executable: string): Promise<readonly CloudTask[]> {
  const tasks: CloudTask[] = [];
  const visited = new Set<string>();
  let cursor: string | null = null;

  for (let pageNumber = 0; pageNumber < 100; pageNumber += 1) {
    // eslint-disable-next-line no-await-in-loop -- each next page needs the previous page's cursor
    const output = await readCommand(executable, [
      "cloud",
      "list",
      "--json",
      "--limit",
      "20",
      ...(cursor ? ["--cursor", cursor] : []),
    ]);

    const page = v.parse(TASK_PAGE, JSON.parse(output));
    tasks.push(...page.tasks);

    if (!page.cursor) {
      return tasks;
    }

    if (visited.has(page.cursor)) {
      break;
    }

    visited.add(page.cursor);
    cursor = page.cursor;
  }

  throw new Error("Codex Cloud task listing is incomplete");
}
