import { spawn } from "node:child_process";
import { text } from "node:stream/consumers";
import { QA_PROCESS_GROUP_LEADER_ENV } from "../dispatcher/local-qa-process-launcher.ts";

const CLEANUP_DEADLINE_MS = 1_000;

const TERM_GRACE_MS = 100;

const RECHECK_INTERVAL_MS = 25;

export interface ProcessRow {
  readonly pid: number;
  readonly processGroupId: number;
}

export class QaProcessCleanupError extends Error {
  readonly code = "QA_PROCESS_GROUP_CLEANUP_FAILED";

  constructor() {
    super("The QA process group could not be cleaned up");
    this.name = "QaProcessCleanupError";
  }
}

export async function stopQaProcessGroupMembers(
  environment: NodeJS.ProcessEnv = process.env,
  ownPid = process.pid,
  listProcesses: () => Promise<readonly ProcessRow[]> = listPosixProcesses,
  signal: (pid: number, signal: NodeJS.Signals) => void = (pid, processSignal) =>
    process.kill(pid, processSignal),
  wait: (milliseconds: number) => Promise<void> = (milliseconds) =>
    new Promise((resolve) => setTimeout(resolve, milliseconds)),
  now: () => number = Date.now,
): Promise<void> {
  if (environment[QA_PROCESS_GROUP_LEADER_ENV] !== "1") {
    return;
  }

  const deadline = now() + CLEANUP_DEADLINE_MS;

  try {
    if (signalAll(findProcessGroupMembers(await listProcesses(), ownPid), "SIGTERM", signal)) {
      throw new QaProcessCleanupError();
    }

    await wait(TERM_GRACE_MS);
    await killUntilEmpty(deadline, ownPid, listProcesses, signal, wait, now);
  } catch (error) {
    if (error instanceof QaProcessCleanupError) {
      throw error;
    }

    throw new QaProcessCleanupError();
  }
}

async function killUntilEmpty(
  deadline: number,
  ownPid: number,
  listProcesses: () => Promise<readonly ProcessRow[]>,
  signal: (pid: number, signal: NodeJS.Signals) => void,
  wait: (milliseconds: number) => Promise<void>,
  now: () => number,
): Promise<void> {
  const members = findProcessGroupMembers(await listProcesses(), ownPid);

  if (members.length === 0) {
    return;
  }

  if (signalAll(members, "SIGKILL", signal)) {
    throw new QaProcessCleanupError();
  }

  if (now() >= deadline) {
    const finalMembers = findProcessGroupMembers(await listProcesses(), ownPid);

    if (finalMembers.length === 0) {
      return;
    }

    throw new QaProcessCleanupError();
  }

  await wait(Math.min(RECHECK_INTERVAL_MS, Math.max(0, deadline - now())));
  await killUntilEmpty(deadline, ownPid, listProcesses, signal, wait, now);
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
  const stdout = await runProcessListing();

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

async function runProcessListing(): Promise<string> {
  const child = spawn("ps", ["-axo", "pid=,pgid="], {
    detached: true,
    stdio: ["ignore", "pipe", "ignore"],
  });

  const output = text(child.stdout);

  await new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error("Process enumeration failed"));
      }
    });
  });

  return output;
}

function signalAll(
  pids: readonly number[],
  processSignal: NodeJS.Signals,
  signal: (pid: number, signal: NodeJS.Signals) => void,
): boolean {
  let failed = false;

  for (const pid of pids) {
    try {
      signal(pid, processSignal);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) {
        failed = true;
      }
    }
  }

  return failed;
}
