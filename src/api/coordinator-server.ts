import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { text } from "node:stream/consumers";
import * as v from "valibot";
import type { CreateTaskResult, TaskStore } from "../persistence/task-store.ts";
import type { Task } from "../task.ts";
import { TASK_INPUT_SCHEMA } from "../tasks/task-input.ts";

type CreateId = () => string;

type ApiResponse =
  | CreateTaskResult
  | { readonly task: Task }
  | { readonly error: string; readonly issues?: readonly string[] };

export function createCoordinatorServer(store: TaskStore, createId: CreateId = randomUUID): Server {
  return createServer((request, response) => {
    void handleRequest(request, response, store, createId);
  });
}

async function handleRequest(
  request: IncomingMessage,
  response: ServerResponse,
  store: TaskStore,
  createId: CreateId,
): Promise<void> {
  try {
    const url = new URL(request.url ?? "/", "http://coordinator.local");

    if (request.method === "POST" && url.pathname === "/tasks") {
      await createTask(request, response, store, createId);

      return;
    }

    const taskId = taskIdFromPath(url.pathname);

    if (request.method === "GET" && taskId !== null) {
      const task = store.getTask(taskId);

      if (!task) {
        sendJson(response, 404, { error: "task_not_found" });

        return;
      }

      sendJson(response, 200, { task });

      return;
    }

    sendJson(response, 404, { error: "route_not_found" });
  } catch {
    sendJson(response, 500, { error: "internal_error" });
  }
}

async function createTask(
  request: IncomingMessage,
  response: ServerResponse,
  store: TaskStore,
  createId: CreateId,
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
}

function taskIdFromPath(pathname: string): string | null {
  const match = /^\/tasks\/([^/]+)$/u.exec(pathname);

  return match?.[1] ? decodeURIComponent(match[1]) : null;
}

function decodeTaskBody(body: string) {
  return v.safeParse(TASK_INPUT_SCHEMA, JSON.parse(body));
}

function sendJson(response: ServerResponse, status: number, body: ApiResponse): void {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}
