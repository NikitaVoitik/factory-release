import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Writable } from "node:stream";
import * as v from "valibot";
import { QA_REPORT_SCHEMA } from "../worker/qa-report.ts";
import type { LaunchRequest, WorkerHandle, WorkerLauncher } from "./local-dispatcher.ts";
import { sanitizeWorkerEnvironment } from "./worker-environment.ts";

export const WORKER_LAUNCH_REQUEST_SCHEMA = v.object({
  attemptId: v.string(),
  claim: v.object({
    id: v.string(),
    taskId: v.string(),
    workType: v.picklist(["software", "qa"]),
    status: v.literal("claimed"),
    claimId: v.string(),
    createdAt: v.string(),
    claimedAt: v.string(),
    consumedAt: v.nullable(v.string()),
    notionTriggerStatus: v.optional(v.nullable(v.picklist(["Prepped", "In QA"]))),
    taskVersion: v.number(),
  }),
  task: v.object({
    id: v.string(),
    source: v.picklist(["notion", "cli"]),
    sourceId: v.nullable(v.string()),
    title: v.string(),
    summary: v.nullable(v.string()),
    description: v.string(),
    complexity: v.picklist(["XS", "S", "S+", "M", "L", "XL"]),
    taskTypes: v.array(
      v.picklist(["Bug", "Research", "Feature", "Improvement", "Idea", "Design System"]),
    ),
    pullRequests: v.array(
      v.object({
        repository: v.picklist([
          "client",
          "server",
          "parser",
          "social-data-package",
          "admin_pannel",
          "extension",
          "signaling",
          "lambdas",
          "viral_scraper",
        ]),
        branch: v.string(),
        url: v.string(),
        published: v.optional(v.boolean()),
      }),
    ),
    state: v.picklist([
      "received",
      "software_queued",
      "implementing",
      "prepped",
      "qa_queued",
      "in_qa",
      "qa_failed",
      "qa_passed",
      "blocked",
    ]),
    version: v.number(),
    queueEntry: v.nullable(
      v.object({
        id: v.string(),
        workType: v.picklist(["software", "qa"]),
      }),
    ),
    activeAttempt: v.nullable(
      v.object({
        id: v.string(),
        workType: v.picklist(["software", "qa"]),
        queueEntryId: v.string(),
      }),
    ),
    createdAt: v.string(),
    updatedAt: v.string(),
  }),
  qaReport: v.optional(v.nullable(QA_REPORT_SCHEMA)),
});

export const SOFTWARE_WORKER_PROCESS_INPUT_SCHEMA = v.object({
  request: WORKER_LAUNCH_REQUEST_SCHEMA,
  resultUrls: v.object({
    failed: v.string(),
    prepped: v.string(),
    publication: v.optional(v.string(), ""),
  }),
});

export interface SoftwareWorkerProcessInput {
  readonly request: LaunchRequest;
  readonly resultUrls: {
    readonly failed: string;
    readonly prepped: string;
    readonly publication?: string;
  };
}

export interface WorkerExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

export type WorkerExitHandler = (exit: WorkerExit, request: LaunchRequest) => void;

type WorkerChild = ChildProcessByStdio<Writable, null, null>;

export class LocalSoftwareProcessLauncher implements WorkerLauncher {
  private readonly executable: string;
  private readonly args: readonly string[];
  private readonly coordinatorUrl: string;
  private readonly environment: NodeJS.ProcessEnv;
  private readonly onExit: WorkerExitHandler;
  private active = false;

  constructor(
    executable: string,
    args: readonly string[],
    coordinatorUrl: string,
    environment: NodeJS.ProcessEnv = process.env,
    onExit: WorkerExitHandler = () => undefined,
  ) {
    this.executable = executable;
    this.args = args;
    this.coordinatorUrl = coordinatorUrl.replace(/\/$/u, "");
    this.environment = environment;
    this.onExit = onExit;
  }

  async launch(request: LaunchRequest): Promise<WorkerHandle> {
    if (this.active) {
      throw new Error("The local software worker is already running");
    }

    this.active = true;

    let child: WorkerChild;

    try {
      child = spawn(this.executable, this.args, {
        env: softwareWorkerEnvironment(this.environment),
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
    const resultBase = `${this.coordinatorUrl}/tasks/${taskId}/software-attempts/${attemptId}`;

    const input: SoftwareWorkerProcessInput = {
      request,
      resultUrls: {
        failed: `${resultBase}/failed`,
        prepped: `${resultBase}/prepped`,
        publication: `${resultBase}/publications`,
      },
    };

    return new SpawnedWorker(child, input);
  }
}

export function softwareWorkerEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    ...sanitizeWorkerEnvironment(environment),
    CI: "true",
    PNPM_CONFIG_STRICT_DEP_BUILDS: "false",
  };
}

class SpawnedWorker implements WorkerHandle {
  private readonly child: WorkerChild;
  private readonly input: SoftwareWorkerProcessInput;

  constructor(child: WorkerChild, input: SoftwareWorkerProcessInput) {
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
