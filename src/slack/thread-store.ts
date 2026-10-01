import { randomUUID } from "node:crypto";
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
  state: "idle" | "selecting" | "executing" | "posting" | "blocked";
  claimId: string | null;
  capturedTs: string | null;
  issue: string | null;
}

export interface SlackTurnClaim {
  binding: SlackThreadBinding;
  claimId: string;
  capturedTs: string;
  messages: SlackUserMessage[];
}

const SELECT = `SELECT id, workspace_id AS workspaceId, channel_id AS channelId,
  thread_ts AS threadTs, initial_text AS initialText, agent_name AS agentName,
  session_ref AS sessionRef, incorporated_ts AS incorporatedTs, state,
  claim_id AS claimId, captured_ts AS capturedTs, issue FROM slack_threads`;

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

        if (!binding || binding.state !== "idle") {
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
            "UPDATE slack_threads SET state = ?, claim_id = ?, captured_ts = ? WHERE id = ? AND state = 'idle'",
          )
          .run(state, claimId, capturedTs, binding.id);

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
          "session_ref = ?, incorporated_ts = ?, state = 'posting'",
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

  block(claim: SlackTurnClaim, issue: string): void {
    const result = this.database.$client
      .prepare(
        "UPDATE slack_threads SET state = 'blocked', issue = ? WHERE id = ? AND claim_id = ? AND state IN ('selecting', 'executing', 'posting')",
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
