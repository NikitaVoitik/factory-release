import { createServer, type Server } from "node:http";
import { eq, sql } from "drizzle-orm";
import type { Dispatcher, DispatchResult } from "../dispatcher/local-dispatcher.ts";
import type { FactoryDatabase } from "../persistence/database.ts";
import { attempts, conversationSessions } from "../persistence/schema.ts";

/** The coordinator owns admission; the deployer only observes its durable work. */
export class DeploymentDrain implements Dispatcher {
  private draining = false;
  private launching = 0;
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

  async dispatchNext(): Promise<DispatchResult> {
    if (this.draining || !this.dispatcher) {
      return { type: "paused" };
    }

    // Include work that has claimed a task but has not yet recorded its attempt.
    this.launching += 1;

    try {
      return await this.dispatcher.dispatchNext();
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
        .where(eq(attempts.status, "running"))
        .get()?.count ?? 0;

    const activeConversations =
      this.database
        .select({ count: sql<number>`count(*)` })
        .from(conversationSessions)
        .where(eq(conversationSessions.status, "running"))
        .get()?.count ?? 0;

    const activeWorkers = this.activeWorkers();

    return {
      draining: this.draining,
      ready:
        this.draining &&
        this.launching === 0 &&
        activeAttempts === 0 &&
        activeConversations === 0 &&
        activeWorkers === 0,
      launching: this.launching,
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
): Server {
  return createServer((request, response) => {
    if (request.url !== "/drain") {
      response.writeHead(404).end();

      return;
    }

    if (request.method === "POST") {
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
