import { createHash, randomUUID } from "node:crypto";
import * as v from "valibot";
import type { FactoryDatabase } from "../persistence/database.ts";

export interface SlackThreadKey {
  workspaceId: string;
  channelId: string;
  threadTs: string;
}

export interface SlackUserMessage extends SlackThreadKey {
  ts: string;
  userId: string;
  text: string;
  eventId: string;
  initialMention: boolean;
}

export interface SlackThreadBinding extends SlackThreadKey {
  id: string;
  initialText: string;
  agentName: string | null;
  sessionRef: string | null;
  incorporatedTs: string | null;
  state: "idle" | "selecting" | "executing" | "waiting" | "posting" | "blocked";
  claimId: string | null;
  capturedTs: string | null;
  issue: string | null;
  /** Its place in the QA slot's first-come line, from its first deferral until admission. */
  waitingSince: string | null;
}

export interface SlackLinePosition {
  sourceRef: string;
  since: string;
  state: "waiting" | "executing";
}

export interface SlackTurnClaim {
  binding: SlackThreadBinding;
  claimId: string;
  capturedTs: string;
  messages: SlackUserMessage[];
}

export interface SlackSelectionRetryPins {
  key: SlackThreadKey;
  claimId: string;
  capturedTs: string;
  issue: string;
  receipts: {
    eventId: string;
    ts: string;
    userId: string;
    initialMention: boolean;
    textSha256: string;
  }[];
}

const SELECT = `SELECT id, workspace_id AS workspaceId, channel_id AS channelId,
  thread_ts AS threadTs, initial_text AS initialText, agent_name AS agentName,
  session_ref AS sessionRef, incorporated_ts AS incorporatedTs, state,
  claim_id AS claimId, captured_ts AS capturedTs, issue, waiting_since AS waitingSince
  FROM slack_threads`;

const RETRY_IDENTIFIER = v.pipe(v.string(), v.regex(/\S/u));

const RETRY_TIMESTAMP = v.pipe(v.string(), v.regex(/^(0|[1-9]\d*)\.\d{6}$/));

const RETRY_PINS = v.object({
  key: v.object({
    workspaceId: RETRY_IDENTIFIER,
    channelId: RETRY_IDENTIFIER,
    threadTs: RETRY_TIMESTAMP,
  }),
  claimId: v.pipe(
    v.string(),
    v.regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
  ),
  capturedTs: RETRY_TIMESTAMP,
  issue: RETRY_IDENTIFIER,
  receipts: v.pipe(
    v.array(
      v.object({
        eventId: RETRY_IDENTIFIER,
        ts: RETRY_TIMESTAMP,
        userId: RETRY_IDENTIFIER,
        initialMention: v.boolean(),
        textSha256: v.pipe(v.string(), v.regex(/^[0-9a-f]{64}$/)),
      }),
    ),
    v.minLength(1),
  ),
});

// Slack timestamps are decimal strings, not IEEE-754 numbers. The integer part
// can grow without changing ordering and the six fractional digits are exact.
function compareSlackTs(left: string, right: string): number {
  const a = BigInt(left.replace(".", ""));
  const b = BigInt(right.replace(".", ""));

  return a < b ? -1 : a > b ? 1 : 0;
}

function keyId(key: SlackThreadKey): string {
  return JSON.stringify([key.workspaceId, key.channelId, key.threadTs]);
}

export class SlackThreadStore {
  private readonly database: FactoryDatabase;

  constructor(database: FactoryDatabase) {
    this.database = database;
  }

  get(key: SlackThreadKey): SlackThreadBinding | undefined {
    return this.database.$client
      .prepare<[string], SlackThreadBinding>(`${SELECT} WHERE id = ?`)
      .get(keyId(key));
  }

  list(): SlackThreadBinding[] {
    return this.database.$client.prepare<[], SlackThreadBinding>(SELECT).all();
  }

  /** Claimed turns that may be running work. Waiting turns hold nothing. */
  activeTurns(): number {
    return (
      this.database.$client
        .prepare<[], { count: number }>(
          "SELECT count(*) AS count FROM slack_threads WHERE state IN ('selecting', 'executing', 'posting')",
        )
        .get()?.count ?? 0
    );
  }

  /** Turns holding a place in the QA slot's line, oldest first. */
  line(): SlackLinePosition[] {
    return this.database.$client
      .prepare<[], SlackLinePosition>(
        `SELECT id AS sourceRef, waiting_since AS since, state FROM slack_threads
         WHERE waiting_since IS NOT NULL AND state IN ('waiting', 'executing')
         ORDER BY waiting_since, id`,
      )
      .all();
  }

  /**
   * Owner-authorized release of an untouched first selection only. This never
   * resumes execution or posts; claim() must acquire a fresh selection claim.
   * Pins cover the complete admitted receipt set, including later follow-ups.
   * Their order is irrelevant; values are exact, and the old issue is diagnostic.
   */
  retryBlockedSelection(pins: SlackSelectionRetryPins): "released" | "guard-mismatch" {
    const parsed = v.safeParse(RETRY_PINS, pins);

    if (!parsed.success) {
      return "guard-mismatch";
    }

    pins = parsed.output;

    return this.database.$client
      .transaction(() => {
        const binding = this.get(pins.key);

        if (
          !binding ||
          binding.state !== "blocked" ||
          binding.workspaceId !== pins.key.workspaceId ||
          binding.channelId !== pins.key.channelId ||
          binding.threadTs !== pins.key.threadTs ||
          binding.claimId !== pins.claimId ||
          binding.capturedTs !== pins.capturedTs ||
          binding.issue !== pins.issue ||
          binding.agentName !== null ||
          binding.sessionRef !== null ||
          binding.incorporatedTs !== null
        ) {
          return "guard-mismatch" as const;
        }

        // Router -> SlackTurnExecutor -> AgentTurnRunner passes binding.id unchanged
        // as Cloud source_ref. Every Cloud turn has a parent binding, so rejecting
        // the binding also excludes all associated turns, even creation uncertainty.
        // Local sessions have Codex thread UUIDs, not source identities; their normal
        // execution is excluded above by the persisted selected-agent boundary.
        if (
          this.database.$client
            .prepare("SELECT 1 FROM cloud_conversations WHERE source_ref = ?")
            .get(binding.id) ||
          this.database.$client
            .prepare("SELECT 1 FROM slack_pending_receipts WHERE thread_id = ?")
            .get(binding.id)
        ) {
          return "guard-mismatch" as const;
        }

        const messages = this.database.$client
          .prepare<
            [string],
            {
              workspaceId: string;
              eventId: string;
              ts: string;
              userId: string;
              text: string;
              initialMention: number;
              incorporated: number;
            }
          >(
            `SELECT workspace_id AS workspaceId, event_id AS eventId, ts,
        user_id AS userId, text, initial_mention AS initialMention, incorporated
        FROM slack_messages WHERE thread_id = ?`,
          )
          .all(binding.id);

        const expected = new Map(pins.receipts.map((receipt) => [receipt.eventId, receipt]));
        const timestamps = new Set(pins.receipts.map((receipt) => receipt.ts));
        const original = messages.find((message) => message.ts === binding.capturedTs);

        if (
          expected.size !== pins.receipts.length ||
          timestamps.size !== pins.receipts.length ||
          messages.length !== pins.receipts.length ||
          !original ||
          original.initialMention !== 1 ||
          original.text !== binding.initialText ||
          !messages.every((message) => {
            const receipt = expected.get(message.eventId);

            return (
              receipt &&
              message.workspaceId === pins.key.workspaceId &&
              message.ts === receipt.ts &&
              message.userId === receipt.userId &&
              message.initialMention === Number(receipt.initialMention) &&
              message.incorporated === 0 &&
              compareSlackTs(receipt.ts, pins.capturedTs) >= 0 &&
              createHash("sha256").update(message.text).digest("hex") === receipt.textSha256
            );
          })
        ) {
          return "guard-mismatch" as const;
        }

        this.database.$client
          .prepare(
            "UPDATE slack_threads SET state = 'idle', claim_id = NULL, captured_ts = NULL WHERE id = ?",
          )
          .run(binding.id);

        return "released" as const;
      })
      .immediate();
  }

  admit(message: SlackUserMessage): "accepted" | "duplicate" | "staged" {
    if (
      !/^(0|[1-9]\d*)\.\d{6}$/.test(message.ts) ||
      !/^(0|[1-9]\d*)\.\d{6}$/.test(message.threadTs)
    ) {
      throw new Error("Invalid Slack timestamp");
    }

    for (const value of [message.workspaceId, message.channelId, message.userId, message.eventId]) {
      if (!value.trim()) {
        throw new Error("Missing Slack message identifier");
      }
    }

    return this.database.$client
      .transaction(() => {
        const id = keyId(message);
        let binding = this.get(message);
        const now = Date.now();

        // Expiry is an eligibility bound, not permission to silently lose an ACKed
        // receipt. Retain it for operator reconciliation; never attach expired input.
        if (
          this.database.$client
            .prepare("SELECT 1 FROM slack_pending_receipts WHERE thread_id = ? AND expires_at <= ?")
            .get(id, now)
        ) {
          throw new Error(
            `Slack pending receipts expired for ${id}; reconcile and clear these receipts before retrying`,
          );
        }

        const duplicate = this.database.$client
          .prepare(
            `SELECT 1 FROM slack_messages WHERE (workspace_id = ? AND event_id = ?) OR (thread_id = ? AND ts = ?)
             UNION ALL SELECT 1 FROM slack_pending_receipts WHERE (workspace_id = ? AND event_id = ?) OR (thread_id = ? AND ts = ?)`,
          )
          .get(
            message.workspaceId,
            message.eventId,
            id,
            message.ts,
            message.workspaceId,
            message.eventId,
            id,
            message.ts,
          );

        if (duplicate) {
          return "duplicate" as const;
        }

        if (!binding) {
          if (!message.initialMention) {
            const counts = this.database.$client
              .prepare<[string], { total: number; thread: number }>(
                "SELECT count(*) AS total, coalesce(sum(thread_id = ?), 0) AS thread FROM slack_pending_receipts",
              )
              .get(id);

            if (!counts) {
              throw new Error("Slack pending receipt counts unavailable");
            }

            if (counts.thread >= 100) {
              throw new Error(
                `Slack pending receipts per-thread cap 100 reached for ${id}; reconcile pending receipts`,
              );
            }

            if (counts.total >= 1000) {
              throw new Error(
                "Slack pending receipts global cap 1000 reached; reconcile and clear orphan receipts (including expired receipts)",
              );
            }

            this.database.$client
              .prepare(
                `INSERT INTO slack_pending_receipts
               (thread_id, workspace_id, event_id, ts, user_id, text, received_at, expires_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
              )
              .run(
                id,
                message.workspaceId,
                message.eventId,
                message.ts,
                message.userId,
                message.text,
                now,
                now + 24 * 60 * 60 * 1000,
              );

            return "staged" as const;
          }

          this.database.$client
            .prepare(
              `INSERT INTO slack_threads (id, workspace_id, channel_id, thread_ts, initial_text, state)
           VALUES (?, ?, ?, ?, ?, 'idle')`,
            )
            .run(id, message.workspaceId, message.channelId, message.threadTs, message.text);
          // Attaching all eligible staged input and creating the binding are one
          // transaction, so no other connection can claim an incomplete first turn.
          this.database.$client
            .prepare(
              `INSERT INTO slack_messages (thread_id, workspace_id, event_id, ts, user_id, text, initial_mention)
             SELECT thread_id, workspace_id, event_id, ts, user_id, text, 0
             FROM slack_pending_receipts WHERE thread_id = ?`,
            )
            .run(id);
          this.database.$client
            .prepare("DELETE FROM slack_pending_receipts WHERE thread_id = ?")
            .run(id);
          binding = this.get(message);
        }

        if (!binding) {
          throw new Error("Slack thread binding was not persisted");
        }

        this.database.$client
          .prepare(
            `INSERT INTO slack_messages (thread_id, workspace_id, event_id, ts, user_id, text, initial_mention)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            id,
            message.workspaceId,
            message.eventId,
            message.ts,
            message.userId,
            message.text,
            Number(message.initialMention),
          );

        return "accepted" as const;
      })
      .immediate();
  }

  claim(key: SlackThreadKey): SlackTurnClaim | undefined {
    return this.database.$client
      .transaction(() => {
        const binding = this.get(key);

        // A waiting turn resumes through the same claim, with its input and any
        // follow-ups that arrived while it waited. Its line position is kept.
        if (!binding || (binding.state !== "idle" && binding.state !== "waiting")) {
          return undefined;
        }

        const rows = this.database.$client
          .prepare<
            [string],
            {
              ts: string;
              userId: string;
              text: string;
              eventId: string;
              initialMention: number;
            }
          >(
            `SELECT ts, user_id AS userId, text, event_id AS eventId, initial_mention AS initialMention
         FROM slack_messages WHERE thread_id = ? AND incorporated = 0`,
          )
          .all(binding.id);

        const messages = rows
          .toSorted((a, b) => compareSlackTs(a.ts, b.ts))
          .map((row) => ({
            workspaceId: binding.workspaceId,
            channelId: binding.channelId,
            threadTs: binding.threadTs,
            ...row,
            initialMention: Boolean(row.initialMention),
          }));

        const last = messages.at(-1);

        if (!last) {
          return undefined;
        }

        const claimId = randomUUID();

        // A delayed event can be older than the prior watermark. Capture it
        // using its own receipt without moving the thread watermark backwards.
        const capturedTs =
          binding.incorporatedTs !== null && compareSlackTs(binding.incorporatedTs, last.ts) > 0
            ? binding.incorporatedTs
            : last.ts;

        const state: SlackThreadBinding["state"] =
          binding.agentName === null ? "selecting" : "executing";

        this.database.$client
          .prepare(
            "UPDATE slack_threads SET state = ?, claim_id = ?, captured_ts = ? WHERE id = ? AND state = ?",
          )
          .run(state, claimId, capturedTs, binding.id, binding.state);

        return {
          binding: { ...binding, state, claimId, capturedTs },
          claimId,
          capturedTs,
          messages,
        };
      })
      .immediate();
  }

  selected(claim: SlackTurnClaim, agentName: string): void {
    if (!agentName.trim()) {
      throw new Error("Agent selection returned an empty name");
    }

    this.updateClaim(claim, "selecting", "agent_name = ?, state = 'executing'", [agentName]);
  }

  saved(claim: SlackTurnClaim, sessionRef: string): void {
    if (!sessionRef.trim()) {
      throw new Error("Saved execution returned an empty session reference");
    }

    this.database.$client
      .transaction(() => {
        this.updateClaim(
          claim,
          "executing",
          "session_ref = ?, incorporated_ts = ?, state = 'posting', waiting_since = NULL",
          [sessionRef, claim.capturedTs],
        );

        // Keep event/ts receipts for deduplication, not completed message bodies.
        for (const message of claim.messages) {
          this.database.$client
            .prepare(
              "UPDATE slack_messages SET text = '', incorporated = 1 WHERE thread_id = ? AND ts = ?",
            )
            .run(claim.binding.id, message.ts);
        }
      })
      .immediate();
  }

  posted(claim: SlackTurnClaim): void {
    this.updateClaim(claim, "posting", "state = 'idle', claim_id = NULL, captured_ts = NULL", []);
  }

  /**
   * Park a turn its agent backend deferred before running anything. The input
   * stays unincorporated, so follow-ups join it. A resumed turn keeps its place.
   */
  wait(claim: SlackTurnClaim, since: string): void {
    this.updateClaim(
      claim,
      "executing",
      "state = 'waiting', claim_id = NULL, captured_ts = NULL, waiting_since = coalesce(waiting_since, ?)",
      [since],
    );
  }

  block(claim: SlackTurnClaim, issue: string): void {
    const result = this.database.$client
      .prepare(
        "UPDATE slack_threads SET state = 'blocked', issue = ?, waiting_since = NULL WHERE id = ? AND claim_id = ? AND state IN ('selecting', 'executing', 'posting')",
      )
      .run(issue, claim.binding.id, claim.claimId);

    if (result.changes !== 1) {
      throw new Error("Slack turn claim no longer owned");
    }
  }

  private updateClaim(claim: SlackTurnClaim, state: string, set: string, values: string[]): void {
    const result = this.database.$client
      .prepare(`UPDATE slack_threads SET ${set} WHERE id = ? AND claim_id = ? AND state = ?`)
      .run(...values, claim.binding.id, claim.claimId, state);

    if (result.changes !== 1) {
      throw new Error("Slack turn claim no longer owned");
    }
  }
}
