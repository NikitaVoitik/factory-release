import Database from "better-sqlite3";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MIGRATIONS, openFactoryDatabase } from "./database.ts";

const APPLIED_AT = "2026-09-30T12:00:00.000Z";

function legacyDatabase(path: string, history: string): void {
  const database = new Database(path);

  try {
    database.exec(`
      CREATE TABLE schema_migrations (
        version INTEGER PRIMARY KEY,
        filename TEXT NOT NULL UNIQUE,
        applied_at TEXT NOT NULL
      ) STRICT;
    `);

    const apply = (version: number, filename: string, sql: string) => {
      database.exec(sql);
      database
        .prepare("INSERT INTO schema_migrations VALUES (?, ?, ?)")
        .run(version, filename, APPLIED_AT);
    };

    for (const migration of MIGRATIONS.filter((entry) => entry.version <= 24)) {
      apply(
        migration.version,
        migration.filename,
        readFileSync(new URL(`./migrations/${migration.filename}`, import.meta.url), "utf8"),
      );
    }

    if (history.startsWith("CLI")) {
      // This identity was used by the pre-merge CLI deployment, not by main.
      apply(
        25,
        "025_cloud_auth_actor.sql",
        "ALTER TABLE codex_cloud_attempts ADD COLUMN auth_actor TEXT;",
      );
    }

    if (history === "CLI with larger checkpoints") {
      apply(
        26,
        "026_larger_conversation_snapshots.sql",
        readFileSync(
          new URL("./migrations/026_larger_conversation_snapshots.sql", import.meta.url),
          "utf8",
        ),
      );
    }

    if (history === "Slack") {
      apply(
        25,
        "025_slack_threads.sql",
        readFileSync(new URL("./migrations/025_slack_threads.sql", import.meta.url), "utf8"),
      );
      database.exec(`
        INSERT INTO slack_threads
          (id, workspace_id, channel_id, thread_ts, initial_text, state)
          VALUES ('saved-thread', 'workspace', 'channel', '1.0', 'saved message', 'idle');
        INSERT INTO slack_messages
          (thread_id, workspace_id, event_id, ts, user_id, text, initial_mention)
          VALUES ('saved-thread', 'workspace', 'event', '1.0', 'user', 'saved message', 1);
      `);
    }

    database.exec(`
      INSERT INTO tasks (id, complexity, state, version, created_at, updated_at)
        VALUES ('saved-task', 'XS', 'blocked', 3, '${APPLIED_AT}', '${APPLIED_AT}');
      INSERT INTO conversation_sessions
        (id, agent_name, thread_id, config_snapshot, version, status,
         snapshot_key, snapshot_relative_path, snapshot_sha256, snapshot_bytes,
         claim_id, credential_digest)
        VALUES ('saved-session', 'builder', 'codex-thread', '{}', 2, 'running',
          'saved-key', 'saved-path', '${"a".repeat(64)}',
          ${history === "CLI with larger checkpoints" ? 80 * 1024 * 1024 : 123},
          'saved-claim', '${"b".repeat(64)}');
    `);
  } finally {
    database.close();
  }
}

describe("migration history reconciliation", () => {
  it.each(["pre-fork", "CLI", "CLI with larger checkpoints", "Slack"])(
    "upgrades %s without losing tasks, sessions, or existing Slack messages",
    (history) => {
      const directory = mkdtempSync(join(tmpdir(), "factory-migration-history-"));
      const path = join(directory, "factory.sqlite");

      try {
        legacyDatabase(path, history);
        const database = openFactoryDatabase(path);
        let recorded: unknown;

        try {
          const client = database.$client;
          expect(
            client.prepare("SELECT state, version FROM tasks WHERE id = 'saved-task'").get(),
          ).toEqual({ state: "blocked", version: 3 });
          expect(
            client
              .prepare("SELECT name FROM pragma_table_info('tasks') WHERE name = 'complexity'")
              .all(),
          ).toEqual([]);
          expect(
            client
              .prepare(
                "SELECT status, claim_id, credential_digest, snapshot_bytes FROM conversation_sessions",
              )
              .get(),
          ).toEqual({
            status: "running",
            claim_id: "saved-claim",
            credential_digest: "b".repeat(64),
            snapshot_bytes: history === "CLI with larger checkpoints" ? 80 * 1024 * 1024 : 123,
          });
          expect(() =>
            client.prepare("SELECT auth_actor FROM codex_cloud_attempts").all(),
          ).not.toThrow();
          client.exec(`
            INSERT INTO tasks (id, state, version, created_at, updated_at, source)
              VALUES ('new-slack-task', 'blocked', 1, '${APPLIED_AT}', '${APPLIED_AT}', 'slack');
          `);
          expect(client.prepare("SELECT text FROM slack_messages").all()).toEqual(
            history === "Slack" ? [{ text: "saved message" }] : [],
          );
          // Rebuilding slack_threads for the waiting state keeps every binding.
          expect(
            client
              .prepare("SELECT id, state, initial_text, waiting_since FROM slack_threads")
              .all(),
          ).toEqual(
            history === "Slack"
              ? [
                  {
                    id: "saved-thread",
                    state: "idle",
                    initial_text: "saved message",
                    waiting_since: null,
                  },
                ]
              : [],
          );
          expect(client.pragma("foreign_key_check")).toEqual([]);
          expect(client.pragma("foreign_keys", { simple: true })).toBe(1);
          expect(
            client
              .prepare(
                "SELECT version, filename FROM schema_migrations WHERE version >= 25 ORDER BY version",
              )
              .all(),
          ).toEqual([
            { version: 25, filename: "025_slack_threads.sql" },
            { version: 26, filename: "026_larger_conversation_snapshots.sql" },
            { version: 27, filename: "027_cloud_auth_actor.sql" },
            { version: 28, filename: "028_cloud_conversations.sql" },
            { version: 29, filename: "029_warm_qa_sessions.sql" },
            { version: 30, filename: "030_qa_idle_stop.sql" },
            { version: 31, filename: "031_product_landing_repository.sql" },
            { version: 32, filename: "032_drop_task_complexity.sql" },
            { version: 33, filename: "033_slack_qa_slot_wait.sql" },
          ]);

          const newTimestamp: unknown = expect.any(String);

          expect(
            client.prepare("SELECT applied_at FROM schema_migrations WHERE version = 27").get(),
          ).toEqual({
            applied_at: history.startsWith("CLI") ? APPLIED_AT : newTimestamp,
          });

          recorded = client.prepare("SELECT * FROM schema_migrations ORDER BY version").all();
        } finally {
          database.$client.close();
        }

        const reopened = openFactoryDatabase(path);

        try {
          expect(
            reopened.$client.prepare("SELECT * FROM schema_migrations ORDER BY version").all(),
          ).toEqual(recorded);
        } finally {
          reopened.$client.close();
        }
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );

  it.each(["unknown version-25 identity", "conflicting auth-actor history"])(
    "rejects %s without partially changing migration history",
    (history) => {
      const directory = mkdtempSync(join(tmpdir(), "factory-migration-history-"));
      const path = join(directory, "factory.sqlite");

      try {
        legacyDatabase(path, "CLI");
        const legacy = new Database(path);

        if (history === "unknown version-25 identity") {
          legacy.exec(
            "UPDATE schema_migrations SET filename = '025_unknown.sql' WHERE version = 25",
          );
        } else {
          legacy
            .prepare("INSERT INTO schema_migrations VALUES (27, '027_cloud_auth_actor.sql', ?)")
            .run(APPLIED_AT);
        }

        const recorded = legacy.prepare("SELECT * FROM schema_migrations ORDER BY version").all();
        legacy.close();
        expect(() => openFactoryDatabase(path)).toThrow(/migration history/iu);
        const unchanged = new Database(path);

        try {
          expect(
            unchanged.prepare("SELECT * FROM schema_migrations ORDER BY version").all(),
          ).toEqual(recorded);
        } finally {
          unchanged.close();
        }
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );
});
