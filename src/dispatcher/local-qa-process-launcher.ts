import { spawn, type ChildProcess, type ChildProcessByStdio } from "node:child_process";
import { resolve as resolvePath } from "node:path";
import type { Writable } from "node:stream";
import { text } from "node:stream/consumers";
import * as v from "valibot";
import { RUNTIME_SELECTION_SCHEMA, type RuntimeSelection } from "../runtime-selection.ts";
import type {
  LaunchRequest,
  WorkerAuthorization,
  WorkerHandle,
  WorkerLauncher,
} from "./local-dispatcher.ts";
import { sanitizeWorkerEnvironment } from "./worker-environment.ts";
import {
  WORKER_LAUNCH_REQUEST_SCHEMA,
  type WorkerExitHandler,
} from "./local-software-process-launcher.ts";

export const QA_WORKER_PROCESS_INPUT_SCHEMA = v.object({
  request: WORKER_LAUNCH_REQUEST_SCHEMA,
  authorization: v.object({
    bearerToken: v.pipe(v.string(), v.nonEmpty()),
  }),
  runtimeSelection: RUNTIME_SELECTION_SCHEMA,
  artifactDirectory: v.string(),
  resultUrls: v.object({
    passed: v.string(),
    failed: v.string(),
    blocked: v.string(),
  }),
});

export interface QaWorkerProcessInput {
  readonly request: LaunchRequest;
  readonly authorization: WorkerAuthorization;
  readonly runtimeSelection: RuntimeSelection;
  readonly artifactDirectory: string;
  readonly resultUrls: {
    readonly passed: string;
    readonly failed: string;
    readonly blocked: string;
  };
}

export const QA_PROCESS_GROUP_LEADER_ENV = "FACTORY_QA_PROCESS_GROUP_LEADER";

export type QaAgentInput = Omit<QaWorkerProcessInput, "authorization">;

type WorkerChild = ChildProcessByStdio<Writable, null, null>;

export class LocalQaProcessLauncher implements WorkerLauncher {
  private readonly executable: string;
  private readonly args: readonly string[];
  private readonly coordinatorUrl: string;
  private readonly runtimeSelection: RuntimeSelection;
  private readonly environment: NodeJS.ProcessEnv;
  private readonly artifactRoot: string;
  private readonly onExit: WorkerExitHandler;
  private readonly workOrderUrl: string | undefined;
  private active = false;

  constructor(
    executable: string,
    args: readonly string[],
    coordinatorUrl: string,
    runtimeSelection: RuntimeSelection,
    environment: NodeJS.ProcessEnv = process.env,
    onExit: WorkerExitHandler = () => undefined,
    workOrderUrl?: string,
  ) {
    this.executable = executable;
    this.args = args;
    this.coordinatorUrl = coordinatorUrl.replace(/\/$/u, "");
    this.runtimeSelection = runtimeSelection;
    this.environment = environment;
    this.artifactRoot = resolvePath(environment.FACTORY_QA_ARTIFACT_ROOT ?? "artifacts");
    this.onExit = onExit;
    this.workOrderUrl = workOrderUrl?.replace(/\/$/u, "");
  }

  activeWorkerCount(): number {
    return Number(this.active);
  }

  async launch(request: LaunchRequest, authorization: WorkerAuthorization): Promise<WorkerHandle> {
    if (process.platform === "win32") {
      throw new Error("Local QA workers require a POSIX operating system");
    }

    if (this.active) {
      throw new Error("The local QA worker is already running");
    }

    this.active = true;

    let child: WorkerChild;

    try {
      child = spawn(this.executable, this.args, {
        detached: true,
        env: qaWorkerEnvironment(this.environment),
        stdio: ["pipe", "inherit", "inherit"],
      });
      child.once("exit", (code, signal) => {
        this.active = false;
        this.onExit({ code, signal }, request);
      });
      await waitForSpawn(child);
    } catch (error) {
      this.active = false;
      throw error;
    }

    const taskId = encodeURIComponent(request.task.id);
    const attemptId = encodeURIComponent(request.attemptId);
    const resultBase = `${this.coordinatorUrl}/tasks/${taskId}/qa-attempts/${attemptId}`;

    const input: QaWorkerProcessInput = {
      request,
      authorization,
      runtimeSelection: qaRuntimeSelection(request, this.runtimeSelection),
      artifactDirectory: qaArtifactDirectory(this.artifactRoot, request.task.id, request.attemptId),
      resultUrls: {
        passed: `${resultBase}/passed`,
        failed: `${resultBase}/failed`,
        blocked: `${resultBase}/blocked`,
      },
    };

    return new SpawnedQaWorker(
      child,
      this.workOrderUrl
        ? {
            locator: `${this.workOrderUrl}/work-orders/${encodeURIComponent(request.attemptId)}`,
            authorization,
          }
        : input,
    );
  }
}

export function qaRuntimeSelection(
  request: {
    readonly claim: { readonly notionTriggerStatus?: "Prepped" | "In QA" | null };
    readonly task: {
      readonly pullRequests: readonly {
        readonly repository: string;
      }[];
    };
  },
  configured: RuntimeSelection,
): RuntimeSelection {
  if (request.claim.notionTriggerStatus === "In QA") {
    return { client: "staging", backend: "staging" };
  }

  const repositories = new Set(
    request.task.pullRequests.map((pullRequest) => pullRequest.repository),
  );

  if (
    repositories.has("server") ||
    repositories.has("parser") ||
    repositories.has("social-data-package")
  ) {
    return { client: "local", backend: "local" };
  }

  return repositories.has("client") ? { client: "local", backend: "staging" } : configured;
}

export function qaWorkerEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    ...sanitizeWorkerEnvironment(environment),
    [QA_PROCESS_GROUP_LEADER_ENV]: "1",
  };
}

export function qaArtifactDirectory(
  artifactRoot: string,
  taskId: string,
  attemptId: string,
): string {
  return resolvePath(
    artifactRoot,
    `task-${encodeURIComponent(taskId)}`,
    `attempt-${encodeURIComponent(attemptId)}`,
  );
}

class SpawnedQaWorker implements WorkerHandle {
  private readonly child: WorkerChild;
  private readonly input:
    | QaWorkerProcessInput
    | {
        readonly locator: string;
        readonly authorization: WorkerAuthorization;
      };

  constructor(
    child: WorkerChild,
    input:
      | QaWorkerProcessInput
      | {
          readonly locator: string;
          readonly authorization: WorkerAuthorization;
        },
  ) {
    this.child = child;
    this.input = input;
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.child.stdin.end(JSON.stringify(this.input), (error?: Error | null) => {
        if (error) {
          reject(error);

          return;
        }

        resolve();
      });
    });
  }

  abort(): void {
    void terminateAttemptProcesses(this.child).catch(() => {
      console.error("Failed to abort the QA worker process group");
    });
  }
}

export async function terminateAttemptProcesses(
  child: Pick<ChildProcess, "pid" | "exitCode" | "kill">,
  killProcess: (pid: number, signal: NodeJS.Signals) => void = (pid, signal) =>
    process.kill(pid, signal),
  wait: (milliseconds: number) => Promise<void> = (milliseconds) =>
    new Promise((resolve) => setTimeout(resolve, milliseconds)),
  listProcesses: () => Promise<readonly ProcessGroupRow[]> = listPosixProcessGroups,
  now: () => number = Date.now,
): Promise<void> {
  const pid = child.pid;

  if (!pid || child.exitCode !== null) {
    return;
  }

  const signalMembers = (members: readonly number[], signal: NodeJS.Signals) => {
    for (const memberPid of members) {
      try {
        killProcess(memberPid, signal);
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) {
          throw new Error("Failed to clean up the QA process group", { cause: error });
        }
      }
    }
  };

  const initialRows = await listProcesses();

  if (!leaderIsCurrent(initialRows, pid) || child.exitCode !== null) {
    return;
  }

  signalMembers(membersOfGroup(initialRows, pid), "SIGTERM");
  await wait(100);
  const deadline = now() + 1_000;

  await killCurrentAttemptMembers(child, pid, deadline, signalMembers, wait, listProcesses, now);
}

interface ProcessGroupRow {
  readonly pid: number;
  readonly processGroupId: number;
}

function membersOfGroup(rows: readonly ProcessGroupRow[], processGroupId: number): number[] {
  return rows.flatMap((row) => (row.processGroupId === processGroupId ? [row.pid] : []));
}

function leaderIsCurrent(rows: readonly ProcessGroupRow[], pid: number): boolean {
  return rows.some((row) => row.pid === pid && row.processGroupId === pid);
}

async function killCurrentAttemptMembers(
  child: Pick<ChildProcess, "exitCode">,
  pid: number,
  deadline: number,
  signalMembers: (members: readonly number[], signal: NodeJS.Signals) => void,
  wait: (milliseconds: number) => Promise<void>,
  listProcesses: () => Promise<readonly ProcessGroupRow[]>,
  now: () => number,
): Promise<void> {
  if (child.exitCode !== null) {
    return;
  }

  const rows = await listProcesses();

  if (!leaderIsCurrent(rows, pid)) {
    return;
  }

  signalMembers(membersOfGroup(rows, pid), "SIGKILL");

  if (now() >= deadline) {
    throw new Error("Failed to clean up the QA process group");
  }

  await wait(25);
  await killCurrentAttemptMembers(child, pid, deadline, signalMembers, wait, listProcesses, now);
}

async function listPosixProcessGroups(): Promise<readonly ProcessGroupRow[]> {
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

async function waitForSpawn(child: WorkerChild): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", reject);
  });
}
