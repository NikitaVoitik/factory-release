import { spawn, type ChildProcessByStdio } from "node:child_process";
import { resolve as resolvePath } from "node:path";
import type { Writable } from "node:stream";
import * as v from "valibot";
import { RUNTIME_SELECTION_SCHEMA, type RuntimeSelection } from "../runtime-selection.ts";
import type { LaunchRequest, WorkerHandle, WorkerLauncher } from "./local-dispatcher.ts";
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
    if (this.active) {
      throw new Error("The local QA worker is already running");
    }

    this.active = true;

    let child: WorkerChild;

    try {
      child = spawn(this.executable, this.args, {
        env: this.environment,
        stdio: ["pipe", "inherit", "inherit"],
      });
      child.once("exit", (code, signal) => {
        this.active = false;
        this.onExit({ code, signal });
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
    this.child.kill();
  }
}

async function waitForSpawn(child: WorkerChild): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", reject);
  });
}
