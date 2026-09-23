import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { QA_PROCESS_GROUP_LEADER_ENV } from "../dispatcher/local-qa-process-launcher.ts";

const execFileAsync = promisify(execFile);

export interface ProcessRow {
  readonly pid: number;
  readonly processGroupId: number;
}

export async function stopQaProcessGroupMembers(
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

  const members = findProcessGroupMembers(await listProcesses(), ownPid);
  const errors = signalAll(members, "SIGTERM", signal);
  await wait(100);
  errors.push(
    ...signalAll(findProcessGroupMembers(await listProcesses(), ownPid), "SIGKILL", signal),
  );

  if (errors.length > 0) {
    throw new AggregateError(errors, "Failed to clean up QA process group members");
  }
}

export function findProcessGroupMembers(
  rows: readonly ProcessRow[],
  groupLeaderPid: number,
): number[] {
  return rows.flatMap((row) =>
    row.processGroupId === groupLeaderPid && row.pid !== groupLeaderPid ? [row.pid] : [],
  );
}

async function listPosixProcesses(): Promise<readonly ProcessRow[]> {
  const { stdout } = await execFileAsync("ps", ["-axo", "pid=,pgid="]);

  return stdout
    .trim()
    .split("\n")
    .map((line) => line.trim().split(/\s+/u).map(Number))
    .filter(([pid, processGroupId]) => Number.isInteger(pid) && Number.isInteger(processGroupId))
    .map(([pid, processGroupId]) => ({
      pid: pid ?? 0,
      processGroupId: processGroupId ?? 0,
    }));
}

function signalAll(
  pids: readonly number[],
  processSignal: NodeJS.Signals,
  signal: (pid: number, signal: NodeJS.Signals) => void,
): unknown[] {
  const errors: unknown[] = [];

  for (const pid of pids) {
    try {
      signal(pid, processSignal);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) {
        errors.push(error);
      }
    }
  }

  return errors;
}
