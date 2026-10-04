// Runtime validation is the persistence boundary; never include private snapshots or replies in errors.
// oxlint-disable anti-slop/no-runtime-typeof
import { and, eq, inArray, isNull } from "drizzle-orm";
import { CONVERSATION_TEXT_BYTES } from "../payload-limits.ts";
import { parseAgentConfigSnapshot, requireAgentInvocation } from "../worker/agent-config.ts";
import type { FactoryDatabase } from "./database.ts";
import { cloudConversations, cloudConversationTurns } from "./schema.ts";

export type CloudConversationRecord = Readonly<typeof cloudConversations.$inferSelect>;

export type CloudConversationTurn = Readonly<typeof cloudConversationTurns.$inferSelect>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

// Same opaque, URL-unreserved boundary as the native Cloud CLI, not provider naming assumptions.
const CLOUD_ID = /^(?!-)(?!\.{1,2}$)[A-Za-z0-9_.~-]{1,512}$/u;

const ACTOR = /^[a-f0-9]{64}$/u;

function uuid(value: string): void {
  if (typeof value !== "string" || !UUID.test(value)) {
    throw new Error("Invalid factory Cloud conversation or logical turn UUID");
  }
}

function cloudId(value: string): void {
  if (typeof value !== "string" || !CLOUD_ID.test(value)) {
    throw new Error("Invalid Cloud identity");
  }
}

function sourceRef(value: string): void {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error("Cloud conversation source reference is required");
  }
}

export class CloudConversationStore {
  private readonly database: FactoryDatabase;

  constructor(database: FactoryDatabase) {
    this.database = database;
  }

  get(id: string): CloudConversationRecord | undefined {
    uuid(id);

    return this.database
      .select()
      .from(cloudConversations)
      .where(eq(cloudConversations.id, id))
      .get();
  }

  getBySourceRef(ref: string): CloudConversationRecord | undefined {
    sourceRef(ref);

    return this.database
      .select()
      .from(cloudConversations)
      .where(eq(cloudConversations.sourceRef, ref))
      .get();
  }

  create(
    id: string,
    ref: string,
    agentName: string,
    configSnapshot: string,
    environmentId: string,
    authActor: string,
  ): CloudConversationRecord {
    uuid(id);
    sourceRef(ref);
    cloudId(environmentId);

    if (typeof authActor !== "string" || !ACTOR.test(authActor)) {
      throw new Error("Invalid Cloud authentication actor");
    }

    try {
      requireAgentInvocation(parseAgentConfigSnapshot(agentName, configSnapshot), "conversation");
    } catch {
      throw new Error("Invalid Cloud conversation agent snapshot");
    }

    return this.database
      .insert(cloudConversations)
      .values({
        id,
        sourceRef: ref,
        agentName,
        configSnapshot,
        environmentId,
        authActor,
        cloudThreadId: null,
        status: "creating",
        version: 0,
      })
      .returning()
      .get();
  }

  created(id: string, cloudThreadId: string): CloudConversationRecord {
    uuid(id);
    cloudId(cloudThreadId);

    // Keep creating until the first turn begins: corroboration failure can still block creation.
    const updated = this.database
      .update(cloudConversations)
      .set({ cloudThreadId })
      .where(
        and(
          eq(cloudConversations.id, id),
          eq(cloudConversations.status, "creating"),
          isNull(cloudConversations.cloudThreadId),
          eq(cloudConversations.version, 0),
        ),
      )
      .returning()
      .get();

    if (!updated) {
      throw new Error("Cloud conversation is not awaiting a creation receipt");
    }

    return updated;
  }

  beginTurn(id: string, turnId: string): CloudConversationTurn {
    uuid(id);
    uuid(turnId);

    return this.database.$client
      .transaction(() => {
        const current = this.get(id);

        if (
          !current?.cloudThreadId ||
          !(current.status === "idle" || (current.status === "creating" && current.version === 0))
        ) {
          throw new Error("Cloud conversation is not ready for a turn");
        }

        this.database
          .update(cloudConversations)
          .set({ status: "running" })
          .where(eq(cloudConversations.id, id))
          .run();

        return this.database
          .insert(cloudConversationTurns)
          .values({
            id: turnId,
            conversationId: id,
            version: current.version + 1,
            status: "submitting",
            cloudTurnId: null,
            reply: null,
          })
          .returning()
          .get();
      })
      .immediate();
  }

  accepted(id: string, turnId: string, cloudTurnId: string): CloudConversationTurn {
    uuid(id);
    uuid(turnId);
    cloudId(cloudTurnId);

    return this.database.$client
      .transaction(() => {
        const turn = this.currentTurn(id, turnId, "submitting");

        return this.database
          .update(cloudConversationTurns)
          .set({ status: "accepted", cloudTurnId })
          .where(eq(cloudConversationTurns.id, turn.id))
          .returning()
          .get();
      })
      .immediate();
  }

  complete(id: string, turnId: string, reply: string): CloudConversationRecord {
    uuid(id);
    uuid(turnId);

    if (
      typeof reply !== "string" ||
      !reply.trim() ||
      Buffer.byteLength(reply, "utf8") > CONVERSATION_TEXT_BYTES
    ) {
      throw new Error("Cloud conversation reply must be nonempty and within the text byte limit");
    }

    return this.database.$client
      .transaction(() => {
        const turn = this.currentTurn(id, turnId, "accepted");

        this.database
          .update(cloudConversationTurns)
          .set({ status: "completed", reply })
          .where(eq(cloudConversationTurns.id, turn.id))
          .run();

        return this.database
          .update(cloudConversations)
          .set({ status: "idle", version: turn.version })
          .where(eq(cloudConversations.id, id))
          .returning()
          .get();
      })
      .immediate();
  }

  block(id: string, turnId?: string): void {
    uuid(id);

    if (turnId !== undefined) {
      uuid(turnId);
    }

    this.database.$client
      .transaction(() => {
        const current = this.get(id);

        // A late failure must not poison an already completed/idle conversation.
        if (!current || !["creating", "running"].includes(current.status)) {
          return;
        }

        if (turnId !== undefined) {
          const turn = this.getTurn(turnId);

          if (
            !turn ||
            turn.conversationId !== id ||
            turn.version !== current.version + 1 ||
            !["submitting", "accepted"].includes(turn.status)
          ) {
            return;
          }
        }

        this.database
          .update(cloudConversations)
          .set({ status: "blocked" })
          .where(eq(cloudConversations.id, id))
          .run();

        this.database
          .update(cloudConversationTurns)
          .set({ status: "blocked" })
          .where(
            and(
              eq(cloudConversationTurns.conversationId, id),
              eq(cloudConversationTurns.version, current.version + 1),
              inArray(cloudConversationTurns.status, ["submitting", "accepted"]),
            ),
          )
          .run();
      })
      .immediate();
  }

  getTurn(turnId: string): CloudConversationTurn | undefined {
    uuid(turnId);

    return this.database
      .select()
      .from(cloudConversationTurns)
      .where(eq(cloudConversationTurns.id, turnId))
      .get();
  }

  private currentTurn(
    id: string,
    turnId: string,
    status: "submitting" | "accepted",
  ): CloudConversationTurn {
    const conversation = this.get(id);
    const turn = this.getTurn(turnId);

    if (
      conversation?.status !== "running" ||
      !conversation.cloudThreadId ||
      turn?.conversationId !== id ||
      turn.version !== conversation.version + 1 ||
      turn.status !== status
    ) {
      throw new Error("Cloud receipt does not match the current running conversation turn");
    }

    return turn;
  }
}
