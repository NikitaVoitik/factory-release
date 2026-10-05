import { spawn } from "node:child_process";
import * as v from "valibot";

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
): Promise<string> {
  const child = spawn(executable, [...args], {
    stdio: ["pipe", "pipe", "ignore"],
    timeout: timeoutMs,
    killSignal: "SIGKILL",
  });

  const output: Buffer[] = [];
  let size = 0;
  child.stdout.on("data", (part: Buffer) => {
    size += part.length;

    if (size > outputLimit) {
      child.kill("SIGKILL");
    } else {
      output.push(part);
    }
  });
  // EPIPE after an early child failure is reported by the close status below.
  child.stdin.on("error", () => {});
  child.stdin.end(input);

  const code = await new Promise<number | null>((resolve, reject) => {
    child.once("error", () => reject(new Error("Cloud command could not start")));
    child.once("close", resolve);
  });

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
