import { execFile, spawn, type ChildProcess, type ChildProcessByStdio } from "node:child_process";
import { resolve as resolvePath } from "node:path";
import type { Writable } from "node:stream";
import { promisify } from "node:util";
import * as v from "valibot";
import { RUNTIME_SELECTION_SCHEMA, type RuntimeSelection } from "../runtime-selection.ts";
import type { LaunchRequest, WorkerHandle, WorkerLauncher } from "./local-dispatcher.ts";
import { sanitizeWorkerEnvironment } from "./worker-environment.ts";
import {
  WORKER_LAUNCH_REQUEST_SCHEMA,
  type WorkerExit,
} from "./local-software-process-launcher.ts";

export const QA_WORKER_PROCESS_INPUT_SCHEMA = v.object({
  request: WORKER_LAUNCH_REQUEST_SCHEMA,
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
  readonly runtimeSelection: RuntimeSelection;
  readonly artifactDirectory: string;
  readonly resultUrls: {
    readonly passed: string;
    readonly failed: string;
    readonly blocked: string;
  };
}

export const QA_PROCESS_GROUP_LEADER_ENV = "FACTORY_QA_PROCESS_GROUP_LEADER";

const execFileAsync = promisify(execFile);

type WorkerChild = ChildProcessByStdio<Writable, null, null>;

export class LocalQaProcessLauncher implements WorkerLauncher {
  private readonly executable: string;
  private readonly args: readonly string[];
  private readonly coordinatorUrl: string;
  private readonly runtimeSelection: RuntimeSelection;
  private readonly environment: NodeJS.ProcessEnv;
  private readonly artifactRoot: string;
  private readonly onExit: (exit: WorkerExit) => void;
  private active = false;

  constructor(
    executable: string,
    args: readonly string[],
    coordinatorUrl: string,
    runtimeSelection: RuntimeSelection,
    environment: NodeJS.ProcessEnv = process.env,
    onExit: (exit: WorkerExit) => void = () => undefined,
  ) {
    this.executable = executable;
    this.args = args;
    this.coordinatorUrl = coordinatorUrl.replace(/\/$/u, "");
    this.runtimeSelection = runtimeSelection;
    this.environment = environment;
    this.artifactRoot = resolvePath(environment.FACTORY_QA_ARTIFACT_ROOT ?? "artifacts");
    this.onExit = onExit;
  }

  async launch(request: LaunchRequest): Promise<WorkerHandle> {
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
        void (async () => {
          try {
            await terminateAttemptProcesses(child);
          } catch (error) {
            console.error("Failed to clean up the QA worker process group", error);
          } finally {
            this.active = false;
            this.onExit({ code, signal });
          }
        })();
      });
      await waitForSpawn(child);
    } catch (error) {
      this.active = false;
      throw error;
    }

    const taskId = encodeURIComponent(request.task.id);
    const attemptId = encodeURIComponent(request.attemptId);
    const resultBase = `${this.coordinatorUrl}/tasks/${taskId}/qa-attempts/${attemptId}`;

    return new SpawnedQaWorker(child, {
      request,
      runtimeSelection: this.runtimeSelection,
      artifactDirectory: qaArtifactDirectory(this.artifactRoot, request.task.id, request.attemptId),
      resultUrls: {
        passed: `${resultBase}/passed`,
        failed: `${resultBase}/failed`,
        blocked: `${resultBase}/blocked`,
      },
    });
  }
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
  private readonly input: QaWorkerProcessInput;

  constructor(child: WorkerChild, input: QaWorkerProcessInput) {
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
): Promise<void> {
  const pid = child.pid;

  if (!pid) {
    return;
  }

  const initialMembers = membersOfGroup(await listProcesses(), pid);

  const signalMembers = (members: readonly number[], signal: NodeJS.Signals) => {
    const errors: unknown[] = [];

    for (const memberPid of members) {
      try {
        killProcess(memberPid, signal);
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) {
          errors.push(error);
        }
      }
    }

    return errors;
  };

  const errors = signalMembers(initialMembers, "SIGTERM");
  await wait(100);
  const remaining = new Set(membersOfGroup(await listProcesses(), pid));
  errors.push(
    ...signalMembers(
      initialMembers.filter((memberPid) => remaining.has(memberPid)),
      "SIGKILL",
    ),
  );

  if (errors.length > 0) {
    throw new AggregateError(errors, "Failed to clean up QA process group members");
  }
}

interface ProcessGroupRow {
  readonly pid: number;
  readonly processGroupId: number;
}

function membersOfGroup(rows: readonly ProcessGroupRow[], processGroupId: number): number[] {
  return rows.flatMap((row) => (row.processGroupId === processGroupId ? [row.pid] : []));
}

async function listPosixProcessGroups(): Promise<readonly ProcessGroupRow[]> {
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

async function waitForSpawn(child: WorkerChild): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", reject);
  });
}
