import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import * as v from "valibot";
import type { FactoryDatabase } from "../persistence/database.ts";
import type { TaskStore } from "../persistence/task-store.ts";
import type { DeploymentDrain } from "../coordinator/deployment-drain.ts";
import type { NotionTaskSource } from "../notion/notion-task-source.ts";
import type { Task } from "../task.ts";
import {
  CONTROL_ACTION_SCHEMA,
  type ControlAgent,
  type ControlSnapshot,
  type ControlTask,
  type ControlDetail,
} from "./contracts.ts";
import { serveEvidence, type QaEvidenceFiles } from "./evidence.ts";
import { isOperatorEmail } from "../organization-settings.ts";

export interface ControlPlaneOptions {
  readonly database: FactoryDatabase;
  readonly store: TaskStore;
  readonly drain: DeploymentDrain;
  readonly token: string;
  readonly preview?: boolean;
  readonly agents: () => Promise<ControlAgent[]>;
  readonly connections: () => ControlSnapshot["connections"];
  readonly changed: () => void;
  readonly pause?: () => void;
  readonly resume?: () => void;
  readonly notion?: NotionTaskSource;
  readonly syncEvidence?: () => Promise<void>;
  readonly evidenceFiles?: QaEvidenceFiles;
}

export function createControlPlaneHandler(options: ControlPlaneOptions) {
  if (options.token.length < 32) {
    throw new Error("Control-plane token must contain at least 32 characters");
  }

  const expected = createHash("sha256").update(`Bearer ${options.token}`).digest();

  return async function handleControlPlane(
    request: IncomingMessage,
    response: ServerResponse,
    pathname: string,
  ): Promise<boolean> {
    if (!pathname.startsWith("/control-plane/v1/")) {
      return false;
    }

    response.setHeader("cache-control", "no-store");

    const received = createHash("sha256")
      .update(request.headers.authorization ?? "")
      .digest();

    if (!timingSafeEqual(received, expected)) {
      reply(response, 401, { error: "unauthorized" });

      return true;
    }

    try {
      if (request.method === "GET" && pathname === "/control-plane/v1/snapshot") {
        reply(response, 200, await snapshot(options));

        return true;
      }

      const match = /^\/control-plane\/v1\/tasks\/([A-Za-z0-9_-]{1,128})$/u.exec(pathname);

      if (request.method === "GET" && match) {
        const task = options.store.getTask(match[1]);
        reply(
          response,
          task ? 200 : 404,
          task ? detail(options, task) : { error: "task_not_found" },
        );

        return true;
      }

      const evidence =
        /^\/control-plane\/v1\/evidence\/([A-Za-z0-9_-]{1,128})\/([A-Za-z0-9_-]{1,128})(?:\/(files\/report\.json|files\/report\.md|artifacts\/[^/]{1,384}))?$/u.exec(
          pathname,
        );

      if (request.method === "GET" && evidence) {
        await serveEvidence(options.store, options.evidenceFiles, request, response, {
          taskId: evidence[1],
          attemptId: evidence[2],
          file: evidence[3],
        });

        return true;
      }

      if (request.method !== "POST" || pathname !== "/control-plane/v1/actions") {
        reply(response, 404, { error: "route_not_found" });

        return true;
      }

      const actor = v.safeParse(
        v.pipe(v.string(), v.email(), v.check(isOperatorEmail)),
        request.headers["x-factory-actor"],
      );

      if (!actor.success) {
        reply(response, 401, { error: "operator_required" });

        return true;
      }

      if (!request.headers["content-type"]?.startsWith("application/json")) {
        reply(response, 415, { error: "json_required" });

        return true;
      }

      let size = 0;
      const chunks: Buffer[] = [];

      // SAFETY: Node emits Buffer chunks here; this handler never changes the stream encoding.
      for await (const chunk of request as AsyncIterable<Buffer>) {
        size += chunk.length;

        if (size > 16_384) {
          reply(response, 413, { error: "request_too_large" });

          return true;
        }

        chunks.push(chunk);
      }

      const parsed = v.safeParse(
        CONTROL_ACTION_SCHEMA,
        JSON.parse(Buffer.concat(chunks).toString("utf8")),
      );

      if (!parsed.success) {
        reply(response, 400, { error: "invalid_action" });

        return true;
      }

      const action = parsed.output;

      switch (action.action) {
        case "pause":
          options.pause?.();
          options.drain.begin();
          break;
        case "resume":
          options.drain.cancel();
          options.resume?.();
          options.changed();
          break;
        case "sync-evidence":
          if (!options.syncEvidence) {
            reply(response, 409, { error: "evidence_delivery_unavailable" });

            return true;
          }

          await options.syncEvidence();
          break;
        case "import-notion": {
          if (!options.notion) {
            reply(response, 409, { error: "notion_unavailable" });

            return true;
          }

          const input = await options.notion.fetchTask(action.url);
          const created = options.store.createTask(randomUUID(), input);

          if (!created.created) {
            reply(response, 409, { error: "task_already_imported" });

            return true;
          }

          options.changed();
          break;
        }

        case "retry-qa": {
          const retried = options.store.retryQa(action.taskId, action.expectedVersion);

          if (!retried.accepted) {
            reply(response, 409, { error: "task_changed" });

            return true;
          }

          options.changed();
          break;
        }

        case "retry-software": {
          const retried = options.database.$client
            .transaction(() => {
              const task = options.store.getTask(action.taskId);

              if (
                !task ||
                task.version !== action.expectedVersion ||
                !retryAllowed(options, task)
              ) {
                return { accepted: false, reason: "task_changed" };
              }

              return options.store.retrySoftware(action.taskId);
            })
            .immediate();

          if (!retried.accepted) {
            reply(response, 409, { error: retried.reason });

            return true;
          }

          options.changed();
          break;
        }
      }

      console.info(
        JSON.stringify({
          component: "factory-control-plane",
          actor: actor.output,
          action: action.action,
          at: new Date().toISOString(),
          status: "accepted",
        }),
      );
      reply(response, 200, { ok: true });

      return true;
    } catch {
      reply(response, 503, { error: "control_plane_unavailable" });

      return true;
    }
  };
}

async function snapshot(options: ControlPlaneOptions): Promise<ControlSnapshot> {
  const db = options.database.$client;

  const ids = db
    .prepare<[], { id: string }>("SELECT id FROM tasks ORDER BY updated_at DESC LIMIT 200")
    .all();

  const tasks = ids
    .map((row) => taskSummary(options, options.store.getTask(row.id)))
    .filter((task) => task !== null);

  const count = (query: string) => db.prepare<[], { n: number }>(query).get()?.n ?? 0;

  return {
    mode: options.preview ? "preview" : "live",
    observedAt: new Date().toISOString(),
    totalTasks: count("SELECT count(*) AS n FROM tasks"),
    counts: {
      active: count(
        "SELECT count(*) AS n FROM attempts a WHERE a.status='running' AND NOT EXISTS(SELECT 1 FROM work_orders w WHERE w.attempt_id=a.id AND w.status='quarantined')",
      ),
      queued: count("SELECT count(*) AS n FROM queue_entries WHERE status IN ('queued','claimed')"),
      attention: count(
        "SELECT count(*) AS n FROM tasks t WHERE t.state IN ('blocked','qa_failed') OR EXISTS(SELECT 1 FROM attempts a JOIN work_orders w ON w.attempt_id=a.id WHERE a.task_id=t.id AND a.status='running' AND w.status='quarantined')",
      ),
      passed: count("SELECT count(*) AS n FROM tasks WHERE state='qa_passed'"),
    },
    admission: options.drain.status(),
    capabilities: {
      importNotion: Boolean(options.notion),
      syncEvidence: Boolean(options.syncEvidence),
    },
    connections: options.connections(),
    tasks,
    agents: await options.agents(),
    workers: db
      .prepare<[], ControlSnapshot["workers"][number]>(
        "SELECT worker_id AS workerId,instance_id AS instanceId,state,generation,updated_at AS updatedAt FROM reusable_workers ORDER BY worker_id",
      )
      .all(),
    conversations: db
      .prepare<[], ControlSnapshot["conversations"][number]>(
        "SELECT id,agentName,status,runtime FROM (SELECT id,agent_name AS agentName,status,'worker' AS runtime,version FROM conversation_sessions UNION ALL SELECT id,agent_name AS agentName,status,'cloud' AS runtime,version FROM cloud_conversations) ORDER BY CASE WHEN status IN ('creating','running','blocked') THEN 0 ELSE 1 END,version DESC LIMIT 50",
      )
      .all(),
  };
}

function attemptSummaries(options: ControlPlaneOptions, taskId: string): ControlDetail["attempts"] {
  return options.database.$client
    .prepare<
      [string],
      Omit<ControlDetail["attempts"][number], "quarantined"> & { quarantined: number }
    >(
      "SELECT a.id,a.work_type AS workType,a.status,a.started_at AS startedAt,a.finished_at AS finishedAt,coalesce(w.status='quarantined',0) AS quarantined,c.quarantine_reason AS quarantineReason FROM attempts a LEFT JOIN work_orders w ON w.attempt_id=a.id LEFT JOIN codex_cloud_attempts c ON c.attempt_id=a.id WHERE a.task_id=? ORDER BY a.started_at DESC",
    )
    .all(taskId)
    .map((row) => ({ ...row, quarantined: row.quarantined === 1 }));
}

function taskSummary(options: ControlPlaneOptions, task: Task | null): ControlTask | null {
  if (!task) {
    return null;
  }

  return {
    canRetrySoftware: retryAllowed(options, task),
    canRetryQa: options.store.canRetryQa(task.id),
    id: task.id,
    externalId: task.externalId,
    title: task.title,
    state: task.state,
    source: task.source,
    sourceUrl:
      task.source === "notion" && task.sourceId
        ? `https://www.notion.so/${task.sourceId.replaceAll("-", "")}`
        : null,
    version: task.version,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    pullRequests: task.pullRequests.map((pr) => ({
      repository: pr.repository,
      branch: pr.branch,
      url: pr.url,
    })),
    latestAttempt: attemptSummaries(options, task.id)[0] ?? null,
    reportOutcome: options.store.getLatestQaReport(task.id)?.report.outcome ?? null,
  };
}

function retryAllowed(options: ControlPlaneOptions, task: Task): boolean {
  if (
    task.state !== "blocked" ||
    task.activeAttempt ||
    task.queueEntry ||
    !["notion", "cli"].includes(task.source)
  ) {
    return false;
  }

  const held =
    options.database.$client
      .prepare<[string], { n: number }>(
        "SELECT count(*) AS n FROM qa_session_leases q JOIN attempts a ON a.id=q.task_attempt_id WHERE a.task_id=? AND q.status IN ('reserved','running','blocked')",
      )
      .get(task.id)?.n ?? 0;

  const latest = attemptSummaries(options, task.id)[0];

  return held === 0 && !latest?.quarantined;
}

function detail(options: ControlPlaneOptions, task: Task): ControlDetail {
  const db = options.database.$client;
  const summary = taskSummary(options, task);

  if (!summary) {
    throw new Error("Task disappeared");
  }

  const ids = db
    .prepare<[string], { attemptId: string }>(
      "SELECT attempt_id AS attemptId FROM qa_reports WHERE task_id=? ORDER BY created_at DESC LIMIT 20",
    )
    .all(task.id);

  const reports: ControlDetail["reports"] = [];

  for (const row of ids) {
    const saved = options.store.getQaReport(task.id, row.attemptId);

    if (!saved) {
      continue;
    }

    const delivery = db
      .prepare<[string], { deliveredAt: string | null }>(
        "SELECT delivered_at AS deliveredAt FROM notion_qa_evidence_comments WHERE attempt_id=?",
      )
      .get(row.attemptId);

    reports.push({
      attemptId: row.attemptId,
      createdAt: saved.createdAt,
      outcome: saved.report.outcome,
      summary: saved.report.summary,
      blockingReason: saved.report.blockingReason,
      packageStatus: saved.report.evidencePackage.status,
      warnings: saved.report.evidencePackage.warnings,
      deliveredAt: delivery?.deliveredAt ?? null,
      checks: saved.report.checks.map((check) => ({
        name: check.name,
        status: check.status,
        expected: check.expected,
        observed: check.observed,
        evidence: check.evidence,
      })),
      repositories: saved.report.repositories.map((repo) => ({
        repository: repo.repository,
        commit: repo.commit,
        pullRequestUrl:
          task.pullRequests.find((pr) => pr.repository === repo.repository)?.url ?? null,
      })),
    });
  }

  return {
    task: summary,
    attempts: attemptSummaries(options, task.id),
    transitions: db
      .prepare<[string], ControlDetail["transitions"][number]>(
        "SELECT event_type AS eventType,from_state AS fromState,to_state AS toState,created_at AS createdAt FROM transitions WHERE task_id=? ORDER BY id DESC LIMIT 40",
      )
      .all(task.id),
    reports,
  };
}

function reply(
  response: ServerResponse,
  status: number,
  body: ControlSnapshot | ControlDetail | { error: string } | { ok: boolean },
) {
  response
    .writeHead(status, { "content-type": "application/json; charset=utf-8" })
    .end(JSON.stringify(body));
}
