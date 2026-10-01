// Runtime checks here are the persistence trust boundary for caller-supplied JSON and S3 metadata.
// oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters
import { and, eq, inArray } from "drizzle-orm";
import { verifyAttemptCredential } from "../attempt-credential.ts";
import { SESSION_SNAPSHOT_BYTES } from "../payload-limits.ts";
import type { FactoryDatabase } from "./database.ts";
import { conversationSessions } from "./schema.ts";

export interface SessionSnapshot {
  readonly key: string;
  readonly relativePath: string;
  readonly sha256: string;
  readonly bytes: number;
}

export interface ConversationRecord {
  readonly id: string;
  readonly agentName: string;
  readonly threadId: string;
  readonly configSnapshot: string;
  readonly version: number;
  readonly status: "idle" | "running" | "blocked";
  readonly snapshot: SessionSnapshot;
  readonly claimId: string | null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const KEY = /^sessions\/([0-9a-f-]{36})\/v([1-9]\d*)\/([0-9a-f-]{36})-([0-9a-f-]{36})\.jsonl$/i;

const ROLLOUT_PATH =
  /^sessions\/(\d{4})\/(0[1-9]|1[0-2])\/(0[1-9]|[12]\d|3[01])\/rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}(?:\.\d+)?-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;

const SHA256 = /^[0-9a-f]{64}$/;

const CREDENTIAL_KEYS = new Set([
  "auth",
  "authorization",
  "credential",
  "credentials",
  "apikey",
  "secret",
  "clientsecret",
  "token",
  "accesstoken",
  "refreshtoken",
  "password",
  "privatekey",
  "accesskey",
]);

function validateUuid(value: string, name: string): void {
  if (typeof value !== "string" || !UUID.test(value)) {
    throw new Error(`Invalid ${name}: expected UUID`);
  }
}

function validateSnapshot(
  snapshot: SessionSnapshot,
  conversationId: string,
  threadId: string,
  version: number,
): void {
  const key = snapshot && typeof snapshot.key === "string" && KEY.exec(snapshot.key);

  if (
    !key ||
    key[1] !== conversationId ||
    Number(key[2]) !== version ||
    key[3] !== threadId ||
    !UUID.test(key[4] ?? "")
  ) {
    throw new Error("Invalid session snapshot key");
  }

  const path =
    typeof snapshot.relativePath === "string" && ROLLOUT_PATH.exec(snapshot.relativePath);

  if (!path || path[4] !== threadId) {
    throw new Error("Invalid session snapshot relative path");
  }

  const [, year, month, day] = path;

  const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));

  if (
    date.getUTCFullYear() !== Number(year) ||
    date.getUTCMonth() + 1 !== Number(month) ||
    date.getUTCDate() !== Number(day)
  ) {
    throw new Error("Invalid session snapshot date");
  }

  if (typeof snapshot.sha256 !== "string" || !SHA256.test(snapshot.sha256)) {
    throw new Error("Invalid session snapshot SHA-256");
  }

  if (
    !Number.isSafeInteger(snapshot.bytes) ||
    snapshot.bytes < 1 ||
    snapshot.bytes > SESSION_SNAPSHOT_BYTES
  ) {
    throw new Error("Invalid session snapshot byte count");
  }
}

function validateConfigSnapshot(configSnapshot: string): void {
  let config: unknown;

  try {
    config = JSON.parse(configSnapshot);
  } catch {
    throw new Error("Config snapshot must be JSON");
  }

  if (config === null || typeof config !== "object" || Array.isArray(config)) {
    throw new Error("Config snapshot must be a JSON object");
  }

  const inspect = (value: unknown): void => {
    if (value === null || typeof value !== "object") {
      return;
    }

    for (const [key, entry] of Object.entries(value)) {
      if (CREDENTIAL_KEYS.has(key.replace(/[_-]/g, "").toLowerCase())) {
        throw new Error("Config snapshot must not contain credentials");
      }

      inspect(entry);
    }
  };

  inspect(config);
}

type SessionRow = typeof conversationSessions.$inferSelect;

function toRecord(row: SessionRow): ConversationRecord {
  return {
    id: row.id,
    agentName: row.agentName,
    threadId: row.threadId,
    configSnapshot: row.configSnapshot,
    version: row.version,
    status: row.status,
    snapshot: {
      key: row.snapshotKey,
      relativePath: row.snapshotRelativePath,
      sha256: row.snapshotSha256,
      bytes: row.snapshotBytes,
    },
    claimId: row.claimId,
  };
}

export class ConversationStore {
  private readonly database: FactoryDatabase;

  constructor(database: FactoryDatabase) {
    this.database = database;
  }

  create(
    id: string,
    agentName: string,
    threadId: string,
    configSnapshot: string,
    snapshot: SessionSnapshot,
  ): void {
    validateUuid(id, "session ID");
    validateUuid(threadId, "thread ID");

    if (typeof agentName !== "string" || !agentName.trim()) {
      throw new Error("Agent name is required");
    }

    validateConfigSnapshot(configSnapshot);
    validateSnapshot(snapshot, id, threadId, 1);

    this.database.$client
      .transaction(() => {
        this.database
          .insert(conversationSessions)
          .values({
            id,
            agentName,
            threadId,
            configSnapshot,
            version: 1,
            status: "idle",
            snapshotKey: snapshot.key,
            snapshotRelativePath: snapshot.relativePath,
            snapshotSha256: snapshot.sha256,
            snapshotBytes: snapshot.bytes,
            claimId: null,
          })
          .run();
      })
      .immediate();
  }

  get(id: string): ConversationRecord | null {
    validateUuid(id, "session ID");

    const row = this.database
      .select()
      .from(conversationSessions)
      .where(eq(conversationSessions.id, id))
      .get();

    return row ? toRecord(row) : null;
  }

  claim(id: string, claimId: string): ConversationRecord {
    validateUuid(id, "session ID");
    validateUuid(claimId, "claim ID");

    return this.claimIdle(id, claimId, null);
  }

  claimForWorker(id: string, claimId: string, credentialDigest: string): ConversationRecord {
    validateUuid(id, "session ID");
    validateUuid(claimId, "claim ID");

    if (typeof credentialDigest !== "string" || !SHA256.test(credentialDigest)) {
      throw new Error("Invalid worker credential digest");
    }

    return this.claimIdle(id, claimId, credentialDigest);
  }

  private claimIdle(
    id: string,
    claimId: string,
    credentialDigest: string | null,
  ): ConversationRecord {
    return this.database.$client
      .transaction(() => {
        const row = this.database
          .update(conversationSessions)
          .set({ status: "running", claimId, credentialDigest })
          .where(and(eq(conversationSessions.id, id), eq(conversationSessions.status, "idle")))
          .returning()
          .get();

        if (!row) {
          throw new Error("Session is not idle or does not exist");
        }

        return toRecord(row);
      })
      .immediate();
  }

  authenticateWorkerClaim(id: string, claimId: string, credential: string): boolean {
    validateUuid(id, "session ID");
    validateUuid(claimId, "claim ID");

    if (typeof credential !== "string") {
      return false;
    }

    const row = this.database
      .select({ credentialDigest: conversationSessions.credentialDigest })
      .from(conversationSessions)
      .where(
        and(
          eq(conversationSessions.id, id),
          eq(conversationSessions.status, "running"),
          eq(conversationSessions.claimId, claimId),
        ),
      )
      .get();

    return (
      row?.credentialDigest !== null &&
      row?.credentialDigest !== undefined &&
      verifyAttemptCredential(credential, row.credentialDigest)
    );
  }

  complete(id: string, claimId: string, snapshot: SessionSnapshot): ConversationRecord {
    validateUuid(id, "session ID");
    validateUuid(claimId, "claim ID");

    return this.database.$client
      .transaction(() => {
        const current = this.database
          .select()
          .from(conversationSessions)
          .where(eq(conversationSessions.id, id))
          .get();

        if (!current || current.status !== "running" || current.claimId !== claimId) {
          throw new Error("Session claim does not match a running session");
        }

        validateSnapshot(snapshot, id, current.threadId, current.version + 1);

        const updated = this.database
          .update(conversationSessions)
          .set({
            version: current.version + 1,
            status: "idle",
            claimId: null,
            credentialDigest: null,
            snapshotKey: snapshot.key,
            snapshotRelativePath: snapshot.relativePath,
            snapshotSha256: snapshot.sha256,
            snapshotBytes: snapshot.bytes,
          })
          .where(
            and(
              eq(conversationSessions.id, id),
              eq(conversationSessions.status, "running"),
              eq(conversationSessions.claimId, claimId),
              eq(conversationSessions.version, current.version),
            ),
          )
          .returning()
          .get();

        if (!updated) {
          throw new Error("Session claim or version changed");
        }

        return toRecord(updated);
      })
      .immediate();
  }

  block(id: string, claimId: string): void {
    validateUuid(id, "session ID");
    validateUuid(claimId, "claim ID");

    this.database.$client
      .transaction(() => {
        const updated = this.database
          .update(conversationSessions)
          .set({ status: "blocked", credentialDigest: null })
          .where(
            and(
              eq(conversationSessions.id, id),
              eq(conversationSessions.status, "running"),
              eq(conversationSessions.claimId, claimId),
            ),
          )
          .returning({ id: conversationSessions.id })
          .get();

        if (!updated) {
          throw new Error("Session claim does not match a running session");
        }
      })
      .immediate();
  }

  /**
   * Explicit operator action after confirming the former worker is no longer
   * active. Keep the last committed S3 pointer: an interrupted turn may have
   * externally visible effects and must never be replayed automatically.
   */
  recover(id: string, expectedVersion: number, expectedClaimId: string): ConversationRecord {
    validateUuid(id, "session ID");
    validateUuid(expectedClaimId, "claim ID");

    if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1) {
      throw new Error("Invalid expected session version");
    }

    return this.database.$client
      .transaction(() => {
        const updated = this.database
          .update(conversationSessions)
          .set({ status: "idle", claimId: null, credentialDigest: null })
          .where(
            and(
              eq(conversationSessions.id, id),
              eq(conversationSessions.version, expectedVersion),
              eq(conversationSessions.claimId, expectedClaimId),
              inArray(conversationSessions.status, ["running", "blocked"]),
            ),
          )
          .returning()
          .get();

        if (!updated) {
          throw new Error("Session version or claim does not match an interrupted turn");
        }

        return toRecord(updated);
      })
      .immediate();
  }
}
