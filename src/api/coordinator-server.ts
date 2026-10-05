import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { text } from "node:stream/consumers";
import { isDeepStrictEqual } from "node:util";
import * as v from "valibot";
import type { DispatchResult, Dispatcher, LaunchRequest } from "../dispatcher/local-dispatcher.ts";
import type { NotionTaskSource } from "../notion/notion-task-source.ts";
import type {
  CreateTaskResult,
  QaReportRecord,
  TaskStore,
  WorkOrderStatus,
} from "../persistence/task-store.ts";
import type { Task } from "../task.ts";
import { PULL_REQUEST_REFERENCE_SCHEMA, TASK_INPUT_SCHEMA } from "../tasks/task-input.ts";
import { taskBranch } from "../worker/git-repository.ts";
import { softwareRepositoryTarget, type SoftwareTarget } from "../worker/software-target.ts";
import type { QaEvidenceVerifier } from "../worker/qa-evidence-verifier.ts";
import { parseQaReport } from "../worker/qa-report.ts";

type CreateId = () => string;

type StateChanged = () => void;

type ApiResponse =
  | CreateTaskResult
  | DispatchResult
  | LaunchRequest
  | QaReportRecord
  | { readonly task: Task }
  | { readonly task: Task; readonly workOrder: WorkOrderStatus }
  | { readonly error: string; readonly issues?: readonly string[] };

export function createCoordinatorServer(
  store: TaskStore,
  createId: CreateId = randomUUID,
  dispatcher?: Dispatcher,
  notionTaskSource?: NotionTaskSource,
  stateChanged: StateChanged = () => undefined,
  qaEvidenceVerifier?: QaEvidenceVerifier,
): Server {
  return createServer((request, response) => {
    void handleRequest(
      request,
      response,
      store,
      createId,
      dispatcher,
      notionTaskSource,
      stateChanged,
      qaEvidenceVerifier,
    );
  });
}

export async function handleRequest(
  request: IncomingMessage,
  response: ServerResponse,
  store: TaskStore,
  createId: CreateId,
  dispatcher: Dispatcher | undefined,
  notionTaskSource: NotionTaskSource | undefined,
  stateChanged: StateChanged,
  qaEvidenceVerifier?: QaEvidenceVerifier,
): Promise<void> {
  try {
    const url = new URL(request.url ?? "/", "http://coordinator.local");

    if (request.method === "POST" && url.pathname === "/dispatch" && dispatcher) {
      await dispatcher.reconcile?.();
      const result = await dispatcher.dispatchNext();
      sendJson(response, result.type === "paused" ? 503 : 200, result);

      return;
    }

    if (request.method === "POST" && url.pathname === "/tasks") {
      await createTask(request, response, store, createId, stateChanged);

      return;
    }

    if (request.method === "POST" && url.pathname === "/tasks/notion") {
      await importNotionTask(request, response, store, createId, notionTaskSource, stateChanged);

      return;
    }

    const softwareRetryTaskId = softwareRetryTaskIdFromPath(url.pathname);

    if (request.method === "POST" && softwareRetryTaskId !== null) {
      const result = store.retrySoftware(softwareRetryTaskId);

      if (!result.accepted) {
        const status = result.reason === "task_not_found" ? 404 : 409;
        sendJson(response, status, { error: result.reason });

        return;
      }

      sendJson(response, 200, { task: result.task });
      stateChanged();

      return;
    }

    const softwareResult = softwareResultFromPath(url.pathname);

    if (request.method === "POST" && softwareResult) {
      if (
        !authenticateWorkerRequest(
          request,
          store,
          softwareResult.taskId,
          softwareResult.attemptId,
          "software",
        )
      ) {
        sendUnauthorized(response);

        return;
      }

      const attemptResult =
        softwareResult.outcome === "prepped"
          ? await decodeSoftwarePublication(
              request,
              store.getSoftwarePublicationTarget(softwareResult.attemptId) ?? {
                branch: taskBranch(softwareResult.taskId),
                repositories: [],
              },
            )
          : { success: true as const, output: { outcome: "failed" as const } };

      if (!attemptResult.success) {
        sendJson(response, 400, { error: "invalid_software_publication" });

        return;
      }

      const result = store.finishSoftwareAttempt(
        softwareResult.taskId,
        softwareResult.attemptId,
        attemptResult.output,
      );

      if (!result.accepted) {
        const status = result.reason === "task_not_found" ? 404 : 409;
        sendJson(response, status, { error: result.reason });

        return;
      }

      sendJson(response, 200, { task: result.task });

      if (!result.replayed) {
        stateChanged();
      }

      return;
    }

    const publicationResult = softwarePublicationFromPath(url.pathname);

    if (request.method === "POST" && publicationResult) {
      if (
        !authenticateWorkerRequest(
          request,
          store,
          publicationResult.taskId,
          publicationResult.attemptId,
          "software",
        )
      ) {
        sendUnauthorized(response);

        return;
      }

      const publication = await decodePublication(
        request,
        store.getSoftwarePublicationTarget(publicationResult.attemptId) ?? {
          branch: taskBranch(publicationResult.taskId),
          repositories: [],
        },
      );

      if (!publication) {
        sendJson(response, 400, { error: "invalid_software_publication" });

        return;
      }

      if (
        !store.recordSoftwarePublication(
          publicationResult.taskId,
          publicationResult.attemptId,
          publication,
        )
      ) {
        sendJson(response, 409, { error: "attempt_mismatch" });

        return;
      }

      const task = store.getTask(publicationResult.taskId);

      if (!task) {
        sendJson(response, 404, { error: "task_not_found" });

        return;
      }

      sendJson(response, 200, { task });

      return;
    }

    const qaResult = qaResultFromPath(url.pathname);

    if (request.method === "POST" && qaResult) {
      if (!authenticateWorkerRequest(request, store, qaResult.taskId, qaResult.attemptId, "qa")) {
        sendUnauthorized(response);

        return;
      }

      const report = await decodeQaReportBody(request);

      if (!report || report.outcome !== qaResult.outcome) {
        sendJson(response, 400, { error: "invalid_qa_report" });

        return;
      }

      const previous = store.getQaReport(qaResult.taskId, qaResult.attemptId);

      const replay = previous !== null && isDeepStrictEqual(previous.report, report);

      if (qaEvidenceVerifier && !replay) {
        let verified: boolean;

        try {
          verified = await qaEvidenceVerifier.verify(qaResult.taskId, qaResult.attemptId, report);
        } catch {
          // A failed S3 read is not evidence that a remote upload is sound.
          // Keep the attempt running; do not log provider responses or payloads.
          sendJson(response, 503, { error: "qa_evidence_unavailable" });

          return;
        }

        if (!verified) {
          sendJson(response, 409, { error: "invalid_qa_evidence" });

          return;
        }
      }

      const result = store.finishQaAttempt(qaResult.taskId, qaResult.attemptId, report);

      if (!result.accepted) {
        const status = result.reason === "task_not_found" ? 404 : 409;
        sendJson(response, status, { error: result.reason });

        return;
      }

      sendJson(response, 200, { task: result.task });

      if (!result.replayed) {
        stateChanged();
      }

      return;
    }

    const qaReportTaskId = qaReportTaskIdFromPath(url.pathname);

    if (request.method === "GET" && qaReportTaskId !== null) {
      const report = store.getLatestQaReport(qaReportTaskId);

      if (!report) {
        sendJson(response, 404, { error: "qa_report_not_found" });

        return;
      }

      sendJson(response, 200, report);

      return;
    }

    const taskId = taskIdFromPath(url.pathname);

    if (request.method === "GET" && taskId !== null) {
      const task = store.getTask(taskId);

      if (!task) {
        sendJson(response, 404, { error: "task_not_found" });

        return;
      }

      const workOrder = task.activeAttempt ? store.getWorkOrderStatus(task.activeAttempt.id) : null;
      sendJson(response, 200, workOrder ? { task, workOrder } : { task });

      return;
    }

    sendJson(response, 404, { error: "route_not_found" });
  } catch {
    sendJson(response, 500, { error: "internal_error" });
  }
}

function authenticateWorkerRequest(
  request: IncomingMessage,
  store: TaskStore,
  taskId: string,
  attemptId: string,
  workType: "software" | "qa",
): boolean {
  const authorization = request.headers.authorization;
  const match = authorization ? /^Bearer ([^\s]+)$/iu.exec(authorization) : null;

  return match ? store.authenticateAttempt(taskId, attemptId, workType, match[1] ?? "") : false;
}

function sendUnauthorized(response: ServerResponse): void {
  response.setHeader("www-authenticate", "Bearer");
  sendJson(response, 401, { error: "worker_unauthorized" });
}

async function importNotionTask(
  request: IncomingMessage,
  response: ServerResponse,
  store: TaskStore,
  createId: CreateId,
  notionTaskSource: NotionTaskSource | undefined,
  stateChanged: StateChanged,
): Promise<void> {
  if (!notionTaskSource) {
    sendJson(response, 503, { error: "notion_not_configured" });

    return;
  }

  if (!request.headers["content-type"]?.startsWith("application/json")) {
    sendJson(response, 415, { error: "content_type_must_be_application_json" });

    return;
  }

  let decoded: ReturnType<typeof decodeNotionImportBody>;

  try {
    decoded = decodeNotionImportBody(await text(request));
  } catch {
    sendJson(response, 400, { error: "invalid_json" });

    return;
  }

  if (!decoded.success) {
    sendJson(response, 400, { error: "invalid_notion_task_url" });

    return;
  }

  try {
    const input = await notionTaskSource.fetchTask(decoded.output.url);
    const result = store.createTask(createId(), input);
    sendJson(response, result.created ? 201 : 200, result);

    if (result.created) {
      stateChanged();
    }
  } catch {
    sendJson(response, 422, { error: "notion_task_import_failed" });
  }
}

async function createTask(
  request: IncomingMessage,
  response: ServerResponse,
  store: TaskStore,
  createId: CreateId,
  stateChanged: StateChanged,
): Promise<void> {
  if (!request.headers["content-type"]?.startsWith("application/json")) {
    sendJson(response, 415, { error: "content_type_must_be_application_json" });

    return;
  }

  const body = await text(request);
  let decoded: ReturnType<typeof decodeTaskBody>;

  try {
    decoded = decodeTaskBody(body);
  } catch {
    sendJson(response, 400, { error: "invalid_json" });

    return;
  }

  if (!decoded.success) {
    sendJson(response, 400, {
      error: "invalid_task",
      issues: decoded.issues.map((issue) => issue.message),
    });

    return;
  }

  const result = store.createTask(createId(), decoded.output);
  sendJson(response, result.created ? 201 : 200, result);

  if (result.created) {
    stateChanged();
  }
}

function taskIdFromPath(pathname: string): string | null {
  const match = /^\/tasks\/([^/]+)$/u.exec(pathname);

  return match?.[1] ? decodeURIComponent(match[1]) : null;
}

function qaReportTaskIdFromPath(pathname: string): string | null {
  const match = /^\/tasks\/([^/]+)\/qa-report$/u.exec(pathname);

  return match?.[1] ? decodeURIComponent(match[1]) : null;
}

function softwareRetryTaskIdFromPath(pathname: string): string | null {
  const match = /^\/tasks\/([^/]+)\/software-retry$/u.exec(pathname);

  return match?.[1] ? decodeURIComponent(match[1]) : null;
}

interface SoftwareResultPath {
  readonly taskId: string;
  readonly attemptId: string;
  readonly outcome: "prepped" | "failed";
}

export function softwareResultFromPath(pathname: string): SoftwareResultPath | null {
  const match = /^\/tasks\/([^/]+)\/software-attempts\/([^/]+)\/(prepped|failed)$/u.exec(pathname);

  if (!match?.[1] || !match[2] || (match[3] !== "prepped" && match[3] !== "failed")) {
    return null;
  }

  return {
    taskId: decodeURIComponent(match[1]),
    attemptId: decodeURIComponent(match[2]),
    outcome: match[3],
  };
}

export function softwarePublicationFromPath(
  pathname: string,
): Omit<SoftwareResultPath, "outcome"> | null {
  const match = /^\/tasks\/([^/]+)\/software-attempts\/([^/]+)\/publications$/u.exec(pathname);

  return match?.[1] && match[2]
    ? { taskId: decodeURIComponent(match[1]), attemptId: decodeURIComponent(match[2]) }
    : null;
}

interface QaResultPath {
  readonly taskId: string;
  readonly attemptId: string;
  readonly outcome: "passed" | "failed" | "blocked";
}

export function qaResultFromPath(pathname: string): QaResultPath | null {
  const match = /^\/tasks\/([^/]+)\/qa-attempts\/([^/]+)\/(passed|failed|blocked)$/u.exec(pathname);

  if (
    !match?.[1] ||
    !match[2] ||
    (match[3] !== "passed" && match[3] !== "failed" && match[3] !== "blocked")
  ) {
    return null;
  }

  return {
    taskId: decodeURIComponent(match[1]),
    attemptId: decodeURIComponent(match[2]),
    outcome: match[3],
  };
}

async function decodeQaReportBody(request: IncomingMessage) {
  if (!request.headers["content-type"]?.startsWith("application/json")) {
    return null;
  }

  try {
    return parseQaReport(await text(request));
  } catch {
    return null;
  }
}

function decodeTaskBody(body: string) {
  return v.safeParse(TASK_INPUT_SCHEMA, JSON.parse(body));
}

function decodeNotionImportBody(body: string) {
  return v.safeParse(
    v.object({
      url: v.pipe(v.string(), v.url()),
    }),
    JSON.parse(body),
  );
}

async function decodeSoftwarePublication(request: IncomingMessage, target: SoftwareTarget) {
  if (!request.headers["content-type"]?.startsWith("application/json")) {
    return { success: false as const };
  }

  try {
    const decoded = v.safeParse(
      v.object({
        publications: v.pipe(
          v.array(
            v.pipe(
              PULL_REQUEST_REFERENCE_SCHEMA,
              v.check(
                (publication) =>
                  publication.branch ===
                  softwareRepositoryTarget(target, publication.repository).branch,
                "Publication branch must match the task",
              ),
            ),
          ),
          v.nonEmpty(),
        ),
      }),
      JSON.parse(await text(request)),
    );

    return decoded.success
      ? {
          success: true as const,
          output: {
            outcome: "prepped" as const,
            publications: decoded.output.publications,
          },
        }
      : { success: false as const };
  } catch {
    return { success: false as const };
  }
}

async function decodePublication(request: IncomingMessage, target: SoftwareTarget) {
  if (!request.headers["content-type"]?.startsWith("application/json")) {
    return null;
  }

  try {
    const decoded = v.safeParse(
      v.pipe(
        PULL_REQUEST_REFERENCE_SCHEMA,
        v.check(
          (publication) =>
            publication.branch === softwareRepositoryTarget(target, publication.repository).branch,
          "Publication branch must match the task",
        ),
      ),
      JSON.parse(await text(request)),
    );

    return decoded.success ? decoded.output : null;
  } catch {
    return null;
  }
}

export function sendJson(response: ServerResponse, status: number, body: ApiResponse): void {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}
