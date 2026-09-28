import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:https";
import type { TaskStore } from "../persistence/task-store.ts";
import {
  handleRequest,
  qaResultFromPath,
  sendJson,
  softwarePublicationFromPath,
  softwareResultFromPath,
} from "./coordinator-server.ts";

export function createWorkerHttpsServer(
  store: TaskStore,
  credentials: { readonly key: Buffer; readonly cert: Buffer },
  stateChanged: () => void = () => undefined,
): Server {
  return createServer(credentials, (request, response) => {
    let pathname: string;

    try {
      pathname = new URL(request.url ?? "/", "https://worker.local").pathname;
    } catch {
      sendJson(response, 404, { error: "route_not_found" });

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

    if (request.method !== "POST" || !isWorkerCallbackPath(pathname)) {
      sendJson(response, 404, { error: "route_not_found" });

      return;
    }

    void handleRequest(request, response, store, randomUUID, undefined, undefined, stateChanged);
  });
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
