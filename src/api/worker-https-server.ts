import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer, type Server } from "node:https";
import * as v from "valibot";
import type { WorkerStopLease } from "../dispatcher/reusable-worker-stop-coordinator.ts";
import type { TaskStore } from "../persistence/task-store.ts";
import type { QaEvidenceVerifier } from "../worker/qa-evidence-verifier.ts";
import {
  handleRequest,
  qaResultFromPath,
  sendJson,
  softwarePublicationFromPath,
  softwareResultFromPath,
} from "./coordinator-server.ts";

const MAX_LIFECYCLE_BODY_BYTES = 1024;

const LIFECYCLE_ID = v.pipe(v.string(), v.minLength(1), v.maxLength(128));

const LIFECYCLE_BODY = v.strictObject({
  workerId: LIFECYCLE_ID,
  bootId: LIFECYCLE_ID,
});

const BOOT_BODY = v.strictObject({
  workerId: LIFECYCLE_ID,
  bootId: LIFECYCLE_ID,
  bootstrapVersion: v.pipe(
    v.number(),
    v.integer(),
    v.minValue(1),
    v.maxValue(Number.MAX_SAFE_INTEGER),
  ),
});

export function createWorkerHttpsServer(
  store: TaskStore,
  credentials: { readonly key: Buffer; readonly cert: Buffer },
  stateChanged: () => void = () => undefined,
  onCleanupAcknowledged?: (lease: WorkerStopLease) => Promise<void>,
  qaEvidenceVerifier?: QaEvidenceVerifier,
  privateHandler?: (
    request: IncomingMessage,
    response: ServerResponse,
    pathname: string,
  ) => Promise<boolean>,
): Server {
  return createServer(credentials, (request, response) => {
    void routeWorkerRequest(request, response).catch(() => {
      if (!response.headersSent) {
        sendJson(response, 500, { error: "internal_error" });
      }
    });
  });

  async function routeWorkerRequest(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    let pathname: string;

    try {
      pathname = new URL(request.url ?? "/", "https://worker.local").pathname;
    } catch {
      sendJson(response, 404, { error: "route_not_found" });

      return;
    }

    if (privateHandler && (await privateHandler(request, response, pathname))) {
      return;
    }

    const workOrder = /^\/work-orders\/([^/]+)$/u.exec(pathname);

    if (request.method === "GET" && workOrder) {
      let attemptId: string;

      try {
        attemptId = decodeURIComponent(workOrder[1]);
      } catch {
        sendJson(response, 404, { error: "route_not_found" });

        return;
      }

      const match = /^Bearer ([^\s]+)$/iu.exec(request.headers.authorization ?? "");
      const snapshot = match ? store.getWorkOrder(attemptId, match[1]) : null;

      if (!snapshot) {
        sendJson(response, 401, { error: "unauthorized" });

        return;
      }

      response.setHeader("cache-control", "no-store");
      sendJson(response, 200, snapshot);

      return;
    }

    const lifecycle = /^\/tasks\/([^/]+)\/(software|qa)-attempts\/([^/]+)\/(boot|cleanup)$/u.exec(
      pathname,
    );

    if (request.method === "POST" && lifecycle) {
      let taskId: string;
      let attemptId: string;

      try {
        taskId = decodeURIComponent(lifecycle[1]);
        attemptId = decodeURIComponent(lifecycle[3]);
      } catch {
        sendJson(response, 404, { error: "route_not_found" });

        return;
      }

      void handleLifecycleRequest(
        request,
        response,
        store,
        taskId,
        lifecycle[2] === "software" ? "software" : "qa",
        attemptId,
        lifecycle[4],
        onCleanupAcknowledged,
      ).catch(() => {
        if (!response.headersSent) {
          sendJson(response, 500, { error: "internal_error" });
        }
      });

      return;
    }

    if (request.method !== "POST" || !isWorkerCallbackPath(pathname)) {
      sendJson(response, 404, { error: "route_not_found" });

      return;
    }

    void handleRequest(
      request,
      response,
      store,
      randomUUID,
      undefined,
      undefined,
      stateChanged,
      qaEvidenceVerifier,
    );
  }
}

async function handleLifecycleRequest(
  request: IncomingMessage,
  response: ServerResponse,
  store: TaskStore,
  taskId: string,
  workType: "software" | "qa",
  attemptId: string,
  action: string,
  onCleanupAcknowledged?: (lease: WorkerStopLease) => Promise<void>,
): Promise<void> {
  const match = /^Bearer ([^\s]+)$/iu.exec(request.headers.authorization ?? "");

  if (!match || !store.authenticateAttempt(taskId, attemptId, workType, match[1])) {
    response.setHeader("www-authenticate", "Bearer");
    sendJson(response, 401, { error: "worker_unauthorized" });

    return;
  }

  if (!request.headers["content-type"]?.startsWith("application/json")) {
    sendJson(response, 415, { error: "content_type_must_be_application_json" });

    return;
  }

  if (Number(request.headers["content-length"]) > MAX_LIFECYCLE_BODY_BYTES) {
    sendJson(response, 413, { error: "request_too_large" });

    return;
  }

  const chunks: Uint8Array[] = [];
  let size = 0;

  // SAFETY: IncomingMessage emits Buffer chunks unless setEncoding is used;
  // this listener never changes its encoding.
  for await (const bytes of request as AsyncIterable<Uint8Array>) {
    size += bytes.byteLength;

    if (size > MAX_LIFECYCLE_BODY_BYTES) {
      sendJson(response, 413, { error: "request_too_large" });

      return;
    }

    chunks.push(bytes);
  }

  const decoded = decodeLifecycleBody(action, Buffer.concat(chunks).toString("utf8"));

  if (!decoded) {
    sendJson(response, 400, { error: "invalid_worker_lifecycle" });

    return;
  }

  const worker = store.getReusableWorker(decoded.workerId);

  const authorized =
    worker?.attemptId === attemptId &&
    (worker.state === "starting" ||
      worker.state === "running" ||
      (decoded.action === "boot" && worker.state === "stopping")) &&
    store.authenticateAttempt(taskId, attemptId, workType, match[1]);

  if (!authorized || !worker) {
    response.setHeader("www-authenticate", "Bearer");
    sendJson(response, 401, { error: "worker_unauthorized" });

    return;
  }

  const generation = worker.generation;

  const accepted =
    decoded.action === "boot"
      ? store.acknowledgeReusableWorkerBoot(
          decoded.workerId,
          attemptId,
          generation,
          decoded.bootId,
          decoded.bootstrapVersion,
        )
      : store.acknowledgeReusableWorkerCleanup(
          decoded.workerId,
          attemptId,
          generation,
          decoded.bootId,
        );

  if (!accepted) {
    sendJson(response, 409, { error: "worker_lifecycle_conflict" });

    return;
  }

  if (decoded.action === "cleanup" && onCleanupAcknowledged) {
    const lease = { workerId: decoded.workerId, attemptId, generation, bootId: decoded.bootId };

    // Flush the acknowledgement before a Stop request can power off the host.
    // A crash between durable cleanup and this callback leaves the lease
    // stopping; recovery must observe it, never blindly reissue Stop.
    response.once("finish", () => {
      void Promise.resolve()
        .then(() => onCleanupAcknowledged(lease))
        .catch(() => {
          try {
            if (
              !store.quarantineReusableWorker(lease.workerId, lease.attemptId, lease.generation)
            ) {
              process.stderr.write("Reusable worker stop needs manual recovery\n");
            }
          } catch {
            process.stderr.write("Reusable worker stop needs manual recovery\n");
          }
        });
    });
  }

  response.writeHead(204);
  response.end();
}

function decodeLifecycleBody(action: string, body: string) {
  let json: unknown;

  try {
    json = JSON.parse(body);
  } catch {
    return null;
  }

  if (action === "boot") {
    const decoded = v.safeParse(BOOT_BODY, json);

    return decoded.success ? { action: "boot" as const, ...decoded.output } : null;
  }

  const decoded = v.safeParse(LIFECYCLE_BODY, json);

  return decoded.success ? { action: "cleanup" as const, ...decoded.output } : null;
}

function isWorkerCallbackPath(pathname: string): boolean {
  try {
    return Boolean(
      softwareResultFromPath(pathname) ||
      softwarePublicationFromPath(pathname) ||
      qaResultFromPath(pathname),
    );
  } catch {
    return false;
  }
}
