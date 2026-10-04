import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, mkdirSync, openSync, writeSync } from "node:fs";
import { dirname, resolve as resolvePath } from "node:path";
import * as v from "valibot";
import { QA_REPORT_SCHEMA } from "../worker/qa-report.ts";
import { SOFTWARE_REPOSITORIES } from "../tasks/repositories.ts";
import { TASK_SOURCES } from "../tasks/task-input.ts";
import type {
  LaunchRequest,
  WorkerAuthorization,
  WorkerHandle,
  WorkerLauncher,
} from "./local-dispatcher.ts";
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
    source: v.picklist(TASK_SOURCES),
    sourceId: v.nullable(v.string()),
    externalId: v.nullable(v.string()),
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
  qaRepairHeads: v.optional(
    v.array(
      v.object({
        repository: v.picklist(SOFTWARE_REPOSITORIES),
        branch: v.string(),
        url: v.string(),
        headSha: v.pipe(v.string(), v.regex(/^[0-9a-f]{40}$/u)),
      }),
    ),
  ),
  softwareBranch: v.optional(v.string()),
  softwareBranchHeads: v.optional(
    v.array(
      v.object({
        repository: v.picklist(SOFTWARE_REPOSITORIES),
        branch: v.string(),
        url: v.string(),
        headSha: v.pipe(v.string(), v.regex(/^[0-9a-f]{40}$/u)),
        closed: v.optional(v.boolean()),
      }),
    ),
  ),
  qaEvidence: v.optional(
    v.nullable(
      v.object({
        taskId: v.string(),
        attemptId: v.string(),
        url: v.pipe(v.string(), v.url()),
      }),
    ),
  ),
});

export const SOFTWARE_WORKER_PROCESS_INPUT_SCHEMA = v.object({
  request: WORKER_LAUNCH_REQUEST_SCHEMA,
  authorization: v.object({
    bearerToken: v.pipe(v.string(), v.nonEmpty()),
  }),
  resultUrls: v.object({
    failed: v.string(),
    prepped: v.string(),
    publication: v.optional(v.string(), ""),
  }),
});

export interface SoftwareWorkerProcessInput {
  readonly request: LaunchRequest;
  readonly authorization: WorkerAuthorization;
  readonly resultUrls: {
    readonly failed: string;
    readonly prepped: string;
    readonly publication?: string;
  };
}

export type SoftwareAgentInput = Omit<SoftwareWorkerProcessInput, "authorization">;

export interface WorkerExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

export type WorkerExitHandler = (exit: WorkerExit, request: LaunchRequest) => void;

type WorkerChild = ChildProcess;

export class LocalSoftwareProcessLauncher implements WorkerLauncher {
  private readonly executable: string;
  private readonly args: readonly string[];
  private readonly coordinatorUrl: string;
  private readonly environment: NodeJS.ProcessEnv;
  private readonly onExit: WorkerExitHandler;
  private readonly logRoot: string | undefined;
  private readonly workOrderUrl: string | undefined;
  private active = false;

  constructor(
    executable: string,
    args: readonly string[],
    coordinatorUrl: string,
    environment: NodeJS.ProcessEnv = process.env,
    onExit: WorkerExitHandler = () => undefined,
    logRoot?: string,
    workOrderUrl?: string,
  ) {
    this.executable = executable;
    this.args = args;
    this.coordinatorUrl = coordinatorUrl.replace(/\/$/u, "");
    this.environment = environment;
    this.onExit = onExit;
    this.logRoot = logRoot ? resolvePath(logRoot) : undefined;
    this.workOrderUrl = workOrderUrl?.replace(/\/$/u, "");
  }

  activeWorkerCount(): number {
    return Number(this.active);
  }

  async launch(request: LaunchRequest, authorization: WorkerAuthorization): Promise<WorkerHandle> {
    if (this.active) {
      throw new Error("The local software worker is already running");
    }

    this.active = true;

    let child: WorkerChild;

    const logPath = this.logRoot
      ? softwareWorkerLogPath(this.logRoot, request.task.id, request.attemptId)
      : undefined;

    let logDescriptor: number | undefined;

    try {
      if (logPath) {
        mkdirSync(dirname(logPath), { recursive: true, mode: 0o700 });
        logDescriptor = openSync(logPath, "a", 0o600);
        writeSync(
          logDescriptor,
          `\n[${new Date().toISOString()}] Software attempt ${request.attemptId} started\n`,
        );
      }

      child =
        logDescriptor === undefined
          ? spawn(this.executable, this.args, {
              env: softwareWorkerEnvironment(this.environment),
              stdio: ["pipe", "inherit", "inherit"],
            })
          : spawn(this.executable, this.args, {
              env: softwareWorkerEnvironment(this.environment),
              stdio: ["pipe", logDescriptor, logDescriptor],
            });
      child.once("exit", (code, signal) => {
        this.active = false;
        this.onExit({ code, signal }, request);
      });
      await waitForSpawn(child);
    } catch (error) {
      this.active = false;
      throw error;
    } finally {
      if (logDescriptor !== undefined) {
        closeSync(logDescriptor);
      }
    }

    const taskId = encodeURIComponent(request.task.id);
    const attemptId = encodeURIComponent(request.attemptId);
    const resultBase = `${this.coordinatorUrl}/tasks/${taskId}/software-attempts/${attemptId}`;

    const input: SoftwareWorkerProcessInput = {
      request,
      authorization,
      resultUrls: {
        failed: `${resultBase}/failed`,
        prepped: `${resultBase}/prepped`,
        publication: `${resultBase}/publications`,
      },
    };

    return new SpawnedWorker(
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

export function softwareWorkerLogPath(logRoot: string, taskId: string, attemptId: string): string {
  return resolvePath(
    logRoot,
    `task-${encodeURIComponent(taskId)}`,
    `attempt-${encodeURIComponent(attemptId)}`,
    "software-worker.log",
  );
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
  private readonly input:
    | SoftwareWorkerProcessInput
    | {
        readonly locator: string;
        readonly authorization: WorkerAuthorization;
      };

  constructor(
    child: WorkerChild,
    input:
      | SoftwareWorkerProcessInput
      | {
          readonly locator: string;
          readonly authorization: WorkerAuthorization;
        },
  ) {
    this.child = child;
    this.input = input;
  }

  async start(): Promise<void> {
    if (!this.child.stdin) {
      throw new Error("Software worker stdin is unavailable");
    }

    await new Promise<void>((resolve, reject) => {
      this.child.stdin?.end(JSON.stringify(this.input), (error?: Error | null) => {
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
