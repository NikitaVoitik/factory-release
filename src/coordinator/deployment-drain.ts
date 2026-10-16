import { createServer, type Server } from "node:http";
import { and, eq, inArray, notExists, sql } from "drizzle-orm";
import type { Dispatcher, DispatchResult } from "../dispatcher/local-dispatcher.ts";
import type { FactoryDatabase } from "../persistence/database.ts";
import {
  attempts,
  cloudConversations,
  conversationSessions,
  workOrders,
} from "../persistence/schema.ts";

/** The coordinator owns admission; the deployer only observes its durable work. */
export class DeploymentDrain implements Dispatcher {
  private draining = false;
  private launching = 0;
  private reconciliation: Promise<void> | undefined;
  private readonly database: FactoryDatabase;
  private readonly dispatcher: Dispatcher | undefined;
  private readonly activeWorkers: () => number | null;

  constructor(
    database: FactoryDatabase,
    dispatcher: Dispatcher | undefined,
    activeWorkers: () => number | null = () => 0,
  ) {
    this.database = database;
    this.dispatcher = dispatcher;
    this.activeWorkers = activeWorkers;
  }

  reconcile(): Promise<void> {
    const dispatcher = this.dispatcher;

    if (!dispatcher?.reconcile) {
      return Promise.resolve();
    }

    // Runner and management requests share one reconciliation owner. In
    // particular, two observers must not race the non-idempotent mailbox clear.
    if (!this.reconciliation) {
      const pending = Promise.resolve()
        .then(() => dispatcher.reconcile?.())
        .finally(() => {
          this.reconciliation = undefined;
        });

      this.reconciliation = pending;
    }

    return this.reconciliation;
  }

  async dispatchNext(): Promise<DispatchResult> {
    if (this.draining || !this.dispatcher) {
      return { type: "paused" };
    }

    // Include work that has claimed a task but has not yet recorded its attempt.
    this.launching += 1;

    try {
      return await this.dispatcher.dispatchNext(() => !this.draining);
    } finally {
      this.launching -= 1;
    }
  }

  begin(): void {
    this.draining = true;
  }

  cancel(): void {
    this.draining = false;
  }

  status() {
    const activeAttempts =
      this.database
        .select({ count: sql<number>`count(*)` })
        .from(attempts)
        .where(
          and(
            eq(attempts.status, "running"),
            // A quarantined work order is fenced for recovery, not live work;
            // a new coordinator observes it exactly as the old one left it.
            notExists(
              this.database
                .select({ attemptId: workOrders.attemptId })
                .from(workOrders)
                .where(
                  and(eq(workOrders.attemptId, attempts.id), eq(workOrders.status, "quarantined")),
                ),
            ),
          ),
        )
        .get()?.count ?? 0;

    const localConversations =
      this.database
        .select({ count: sql<number>`count(*)` })
        .from(conversationSessions)
        .where(eq(conversationSessions.status, "running"))
        .get()?.count ?? 0;

    // Drain measures local quiescence: preserve blocked Cloud history without
    // counting it as activity. This does not prove remote execution has stopped.
    const cloudPending =
      this.database
        .select({ count: sql<number>`count(*)` })
        .from(cloudConversations)
        .where(inArray(cloudConversations.status, ["creating", "running"]))
        .get()?.count ?? 0;

    const activeConversations = localConversations + cloudPending;
    const activeWorkers = this.activeWorkers();

    return {
      draining: this.draining,
      ready:
        this.draining &&
        this.launching === 0 &&
        this.reconciliation === undefined &&
        activeAttempts === 0 &&
        activeConversations === 0 &&
        activeWorkers === 0,
      launching: this.launching,
      reconciling: this.reconciliation === undefined ? 0 : 1,
      activeAttempts,
      activeConversations,
      activeWorkers,
    };
  }
}

/** Listen only on loopback. Never route this unauthenticated control API to workers. */
export function createDeploymentControlServer(
  drain: DeploymentDrain,
  onResume: () => void,
  onDrain: () => void = () => undefined,
): Server {
  return createServer((request, response) => {
    if (request.url !== "/drain") {
      response.writeHead(404).end();

      return;
    }

    if (request.method === "POST") {
      onDrain();
      drain.begin();
    } else if (request.method === "DELETE") {
      drain.cancel();
      onResume();
    } else if (request.method !== "GET") {
      response.writeHead(405).end();

      return;
    }

    response
      .writeHead(200, { "content-type": "application/json; charset=utf-8" })
      .end(JSON.stringify(drain.status()));
  });
}
