import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAttemptCredential, digestAttemptCredential } from "../attempt-credential.ts";
import type { S3SessionStore, StoredSessionFile } from "../conversation/s3-session-store.ts";
import type { Dispatcher } from "../dispatcher/local-dispatcher.ts";
import type { NotionTaskSource } from "../notion/notion-task-source.ts";
import { CONVERSATION_BODY_BYTES, CONVERSATION_TEXT_BYTES } from "../payload-limits.ts";
import type { ConversationStore } from "../persistence/conversation-store.ts";
import type { TaskStore } from "../persistence/task-store.ts";
import type { QaEvidenceVerifier } from "../worker/qa-evidence-verifier.ts";
import * as v from "valibot";
import { handleRequest } from "./coordinator-server.ts";

const CLAIM_PATH =
  /^\/conversations\/([0-9a-f-]{36})\/claims\/([0-9a-f-]{36})(?:\/(complete|blocked))?$/iu;

const VALID_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

const RESULT_SCHEMA = v.strictObject({
  snapshot: v.strictObject({
    key: v.string(),
    relativePath: v.string(),
    sha256: v.string(),
    bytes: v.number(),
  }),
  reply: v.pipe(
    v.string(),
    v.trim(),
    v.nonEmpty(),
    v.check(
      (value) => Buffer.byteLength(value, "utf8") <= CONVERSATION_TEXT_BYTES,
      "Conversation reply exceeds byte limit",
    ),
  ),
});

interface PendingTurn {
  readonly message: string;
  readonly conversationId: string;
}

interface RemoteTurnClaim {
  readonly claimId: string;
  readonly bearerToken: string;
}

interface WorkOrder {
  readonly conversationId: string;
  readonly claimId: string;
  readonly agentName: string;
  readonly threadId: string;
  readonly configSnapshot: string;
  readonly version: number;
  readonly snapshot: StoredSessionFile;
  readonly message: string;
}

type WorkerResponse =
  | WorkOrder
  | { readonly error: string }
  | { readonly blocked: boolean }
  | { readonly version: number };

/** Compose the existing task API with the authenticated conversation routes. */
export function createConversationCoordinatorServer(
  store: TaskStore,
  turns: ConversationTurnCoordinator,
  createId: () => string = randomUUID,
  dispatcher?: Dispatcher,
  notionTaskSource?: NotionTaskSource,
  stateChanged: () => void = () => undefined,
  qaEvidenceVerifier?: QaEvidenceVerifier,
): Server {
  return createServer((request, response) => {
    void (async () => {
      try {
        const pathname = new URL(request.url ?? "/", "http://coordinator.local").pathname;

        if (await turns.handle(request, response, pathname)) {
          return;
        }

        await handleRequest(
          request,
          response,
          store,
          createId,
          dispatcher,
          notionTaskSource,
          stateChanged,
          qaEvidenceVerifier,
        );
      } catch {
        send(response, 500, { error: "internal_error" });
      }
    })();
  });
}

/**
 * The coordinator, not an HTTP caller, chooses when to claim an idle turn.
 * The message remains in memory for that claim only; a coordinator crash
 * requires deliberate recovery rather than replaying an interrupted turn.
 */
export class ConversationTurnCoordinator {
  private readonly pending = new Map<string, PendingTurn>();
  private readonly completed = new Map<string, string>();
  private readonly store: ConversationStore;
  private readonly objects: S3SessionStore;

  constructor(store: ConversationStore, objects: S3SessionStore) {
    this.store = store;
    this.objects = objects;
  }

  begin(conversationId: string, message: string): RemoteTurnClaim {
    if (!message.trim() || Buffer.byteLength(message, "utf8") > CONVERSATION_TEXT_BYTES) {
      throw new Error("Conversation message must be non-empty and bounded");
    }

    const claimId = randomUUID();
    const bearerToken = createAttemptCredential();
    this.store.claimForWorker(conversationId, claimId, digestAttemptCredential(bearerToken));
    this.pending.set(claimId, { conversationId, message });

    return { claimId, bearerToken };
  }

  takeResult(claimId: string): string | null {
    const reply = this.completed.get(claimId) ?? null;
    this.completed.delete(claimId);

    return reply;
  }

  /**
   * Returns true only for a recognized worker route. Existing task routes
   * continue through the normal coordinator server unchanged.
   */
  async handle(
    request: IncomingMessage,
    response: ServerResponse,
    pathname: string,
  ): Promise<boolean> {
    const match = CLAIM_PATH.exec(pathname);

    if (!match) {
      return false;
    }

    const [, conversationId, claimId, action] = match;

    if (!conversationId || !claimId || !VALID_ID.test(conversationId) || !VALID_ID.test(claimId)) {
      send(response, 401, { error: "worker_unauthorized" });

      return true;
    }

    const authorization = request.headers.authorization;
    const credential = authorization ? /^Bearer ([^\s]+)$/iu.exec(authorization)?.[1] : undefined;

    if (!credential || !this.store.authenticateWorkerClaim(conversationId, claimId, credential)) {
      send(response, 401, { error: "worker_unauthorized" });

      return true;
    }

    if (request.method === "GET" && !action) {
      const pending = this.pending.get(claimId);

      if (!pending || pending.conversationId !== conversationId) {
        send(response, 409, { error: "work_order_unavailable" });

        return true;
      }

      const record = this.store.get(conversationId);

      if (!record || record.claimId !== claimId || record.status !== "running") {
        send(response, 409, { error: "claim_changed" });

        return true;
      }

      send(response, 200, {
        conversationId,
        claimId,
        agentName: record.agentName,
        threadId: record.threadId,
        configSnapshot: record.configSnapshot,
        version: record.version,
        snapshot: record.snapshot,
        message: pending.message,
      });

      return true;
    }

    if (request.method === "POST" && action === "blocked") {
      try {
        this.store.block(conversationId, claimId);
        this.pending.delete(claimId);
        send(response, 200, { blocked: true });
      } catch {
        send(response, 409, { error: "claim_changed" });
      }

      return true;
    }

    if (request.method === "POST" && action === "complete") {
      let parsed: v.InferOutput<typeof RESULT_SCHEMA>;

      try {
        const body = await readBoundedBody(request);
        parsed = v.parse(RESULT_SCHEMA, JSON.parse(body));
      } catch {
        send(response, 400, { error: "invalid_turn_result" });

        return true;
      }

      if (!this.pending.has(claimId)) {
        send(response, 409, { error: "work_order_unavailable" });

        return true;
      }

      const current = this.store.get(conversationId);

      if (
        !current ||
        current.status !== "running" ||
        current.claimId !== claimId ||
        !parsed.snapshot.key.startsWith(`sessions/${conversationId}/v${current.version + 1}/`)
      ) {
        send(response, 409, { error: "claim_or_checkpoint_mismatch" });

        return true;
      }

      let version: number;

      try {
        const privateHome = await mkdtemp(join(tmpdir(), "factory-verify-session-"));

        try {
          // The worker's manifest is untrusted: independently download and
          // verify the exact bytes, SHA-256, and Codex thread metadata.
          await this.objects.restore(parsed.snapshot, current.threadId, privateHome);
        } finally {
          await rm(privateHome, { recursive: true, force: true });
        }

        this.completed.set(claimId, parsed.reply);
        version = this.store.complete(conversationId, claimId, parsed.snapshot).version;
        this.pending.delete(claimId);
      } catch {
        this.completed.delete(claimId);
        send(response, 409, { error: "claim_or_checkpoint_mismatch" });

        return true;
      }

      // A failed network acknowledgement must not revoke a committed receipt.
      send(response, 200, { version });

      return true;
    }

    send(response, 405, { error: "method_not_allowed" });

    return true;
  }
}

async function readBoundedBody(request: IncomingMessage): Promise<string> {
  const chunks: Uint8Array[] = [];
  let length = 0;

  for await (const chunk of request) {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    length += data.length;

    if (length > CONVERSATION_BODY_BYTES) {
      throw new Error("Turn result exceeds limit");
    }

    chunks.push(data);
  }

  return Buffer.concat(chunks).toString("utf8");
}

function send(response: ServerResponse, status: number, body: WorkerResponse): void {
  response.statusCode = status;
  response.setHeader("content-type", "application/json; charset=utf-8");
  response.end(JSON.stringify(body));
}
