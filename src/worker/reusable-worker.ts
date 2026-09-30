import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import { requireReusableWorkerId } from "../reusable-worker-id.ts";
import {
  qaArtifactDirectory,
  qaRuntimeSelection,
  qaWorkerEnvironment,
  type QaWorkerProcessInput,
} from "../dispatcher/local-qa-process-launcher.ts";
import type { SoftwareWorkerProcessInput } from "../dispatcher/local-software-process-launcher.ts";
import { sanitizeWorkerEnvironment } from "../dispatcher/worker-environment.ts";
import { parseRuntimeSelection } from "../runtime-selection.ts";
import type { WorkerBootstrapMailbox } from "./ssm-bootstrap.ts";
import { fetchWorkOrder } from "./work-order-input.ts";

export interface ReusableWorkerConfiguration {
  readonly workerId: string;
  readonly coordinatorOrigin: string;
  readonly mailbox: WorkerBootstrapMailbox;
}

export class ReusableWorkerFailure extends Error {
  readonly stage:
    "mailbox" | "work-order-get" | "work-order-match" | "boot" | "execution" | "cleanup";

  constructor(
    stage: "mailbox" | "work-order-get" | "work-order-match" | "boot" | "execution" | "cleanup",
  ) {
    super(`Reusable worker ${stage} failed`);
    this.stage = stage;
  }
}

// One boot executes at most one attempt. Never loop on a mailbox: a stopped
// instance must not accidentally accept a later lease with an old boot ID.
export async function runReusableWorker({
  workerId,
  coordinatorOrigin,
  mailbox,
}: ReusableWorkerConfiguration): Promise<void> {
  requireReusableWorkerId(workerId);
  const origin = new URL(coordinatorOrigin);

  if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0") {
    throw new Error("Reusable worker requires TLS certificate verification");
  }

  if (
    origin.protocol !== "https:" ||
    origin.href !== `${origin.origin}/` ||
    origin.username ||
    origin.password
  ) {
    throw new Error("A static HTTPS coordinator origin is required");
  }

  const { attemptId, bearerToken, version } = await mailbox.read(workerId).catch(() => {
    throw new ReusableWorkerFailure("mailbox");
  });

  const locator = `${origin.origin}/work-orders/${encodeURIComponent(attemptId)}`;

  const authorization = { bearerToken };

  const { request } = await fetchWorkOrder({ locator, authorization }).catch(() => {
    throw new ReusableWorkerFailure("work-order-get");
  });

  if (request.attemptId !== attemptId || request.claim.taskId !== request.task.id) {
    throw new ReusableWorkerFailure("work-order-match");
  }

  const path = `/tasks/${encodeURIComponent(request.task.id)}/${request.claim.workType}-attempts/${encodeURIComponent(attemptId)}`;
  const bootId = randomUUID();
  await acknowledge(`${origin.origin}${path}/boot`, bearerToken, {
    workerId,
    bootId,
    bootstrapVersion: version,
  }).catch(() => {
    throw new ReusableWorkerFailure("boot");
  });

  // The existing worker owns the result callback and work-specific cleanup.
  // Its successful exit means its callback received a successful response;
  // failed callback, crash, or cleanup failure leave this lease running.
  const resultBase = `${origin.origin}${path}`;

  const input: SoftwareWorkerProcessInput | QaWorkerProcessInput =
    request.claim.workType === "software"
      ? {
          request,
          authorization,
          resultUrls: {
            failed: `${resultBase}/failed`,
            prepped: `${resultBase}/prepped`,
            publication: `${resultBase}/publications`,
          },
        }
      : {
          request,
          authorization,
          runtimeSelection: qaRuntimeSelection(
            request,
            parseRuntimeSelection(
              process.env.FACTORY_QA_CLIENT_TARGET,
              process.env.FACTORY_QA_BACKEND_TARGET,
            ),
          ),
          artifactDirectory: qaArtifactDirectory(
            resolvePath(process.env.FACTORY_QA_ARTIFACT_ROOT ?? "artifacts"),
            request.task.id,
            attemptId,
          ),
          resultUrls: {
            passed: `${resultBase}/passed`,
            failed: `${resultBase}/failed`,
            blocked: `${resultBase}/blocked`,
          },
        };

  await executeWorker(request.claim.workType, input).catch(() => {
    throw new ReusableWorkerFailure("execution");
  });

  await acknowledge(`${origin.origin}${path}/cleanup`, bearerToken, { workerId, bootId }).catch(
    () => {
      throw new ReusableWorkerFailure("cleanup");
    },
  );
}

async function acknowledge(
  url: string,
  bearerToken: string,
  body: { readonly workerId: string; readonly bootId: string; readonly bootstrapVersion?: number },
): Promise<void> {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${bearerToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });

  if (response.status !== 204) {
    throw new Error(`Worker lifecycle acknowledgment rejected with status ${response.status}`);
  }
}

async function executeWorker(
  workType: "software" | "qa",
  input: SoftwareWorkerProcessInput | QaWorkerProcessInput,
): Promise<void> {
  const path = fileURLToPath(
    new URL(
      workType === "software" ? "./software-worker-main.ts" : "./qa-worker-main.ts",
      import.meta.url,
    ),
  );

  const child = spawn(process.execPath, [path], {
    detached: workType === "qa",
    env:
      workType === "qa" ? qaWorkerEnvironment(process.env) : sanitizeWorkerEnvironment(process.env),
    // Child diagnostics can contain task or token content. Do not log them.
    stdio: ["pipe", "ignore", "ignore"],
  });

  await new Promise<void>((resolve, reject) => {
    child.once("error", () => reject(new Error("Worker subprocess could not start")));
    child.once("exit", (code, signal) => {
      if (code === 0 && signal === null) {
        resolve();
      } else {
        reject(new Error("Worker subprocess exited before normal completion"));
      }
    });
    child.stdin.on("error", () => {
      // Exit/error handlers above determine whether cleanup is safe.
    });
    child.stdin.end(JSON.stringify(input));
  });
}
