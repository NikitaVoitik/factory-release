import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { QA_PROCESS_GROUP_LEADER_ENV } from "../dispatcher/local-qa-process-launcher.ts";

const execFileAsync = promisify(execFile);

export interface ProcessRow {
  readonly pid: number;
  readonly parentPid: number;
}

export async function stopQaDescendants(
  environment: NodeJS.ProcessEnv = process.env,
  ownPid = process.pid,
  listProcesses: () => Promise<readonly ProcessRow[]> = listPosixProcesses,
  signal: (pid: number, signal: NodeJS.Signals) => void = (pid, processSignal) =>
    process.kill(pid, processSignal),
  wait: (milliseconds: number) => Promise<void> = (milliseconds) =>
    new Promise((resolve) => setTimeout(resolve, milliseconds)),
): Promise<void> {
  if (environment[QA_PROCESS_GROUP_LEADER_ENV] !== "1") {
    return;
  }

  const descendants = findDescendants(await listProcesses(), ownPid);
  signalAll(descendants, "SIGTERM", signal);
  await wait(100);
  const remaining = new Set(findDescendants(await listProcesses(), ownPid));
  signalAll(
    descendants.filter((pid) => remaining.has(pid)),
    "SIGKILL",
    signal,
  );
}

export function findDescendants(rows: readonly ProcessRow[], rootPid: number): number[] {
  const found: number[] = [];
  const parents = [rootPid];

  while (parents.length > 0) {
    const parent = parents.shift();

    for (const row of rows) {
      if (row.parentPid === parent && !found.includes(row.pid)) {
        found.push(row.pid);
        parents.push(row.pid);
      }
    }
  }

  return found.toReversed();
}

async function listPosixProcesses(): Promise<readonly ProcessRow[]> {
  const { stdout } = await execFileAsync("ps", ["-axo", "pid=,ppid="]);

  return stdout
    .trim()
    .split("\n")
    .map((line) => line.trim().split(/\s+/u).map(Number))
    .filter(([pid, parentPid]) => Number.isInteger(pid) && Number.isInteger(parentPid))
    .map(([pid, parentPid]) => ({ pid: pid ?? 0, parentPid: parentPid ?? 0 }));
}

function signalAll(
  pids: readonly number[],
  processSignal: NodeJS.Signals,
  signal: (pid: number, signal: NodeJS.Signals) => void,
): void {
  for (const pid of pids) {
    try {
      signal(pid, processSignal);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) {
        throw error;
      }
    }
  }
}
