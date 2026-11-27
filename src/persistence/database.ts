import Database from "better-sqlite3";
import { drizzle, type BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import * as schema from "./schema.ts";
import { TaskStore } from "./workflow-store.ts";

const MIGRATIONS_DIRECTORY = fileURLToPath(new URL("./migrations", import.meta.url));

export const MIGRATIONS = [
  { version: 1, filename: "001_initial.sql" },
  { version: 2, filename: "002_queue_claims.sql" },
  { version: 3, filename: "003_task_snapshots.sql" },
  { version: 4, filename: "004_pull_request_branch.sql" },
  { version: 5, filename: "005_pull_request_url.sql" },
  { version: 6, filename: "006_notion_status_outbox.sql" },
  { version: 7, filename: "007_qa_reports.sql" },
  { version: 8, filename: "008_multi_repository_publications.sql" },
  { version: 9, filename: "009_notion_trigger_events.sql" },
  { version: 10, filename: "010_notion_poll_watermark.sql" },
  { version: 11, filename: "011_notion_qa_status_semantics.sql" },
  { version: 12, filename: "012_notion_qa_failed_trigger.sql" },
  { version: 13, filename: "013_task_external_id.sql" },
  { version: 14, filename: "014_attempt_credentials.sql" },
  { version: 15, filename: "015_attempt_result_digest.sql" },
  { version: 16, filename: "016_conversation_sessions.sql" },
  { version: 17, filename: "017_conversation_claim_credentials.sql" },
  { version: 18, filename: "018_work_orders.sql" },
  { version: 19, filename: "019_notion_review_status.sql" },
  { version: 20, filename: "020_reusable_workers.sql" },
  { version: 21, filename: "021_codex_cloud_attempts.sql" },
  { version: 22, filename: "022_notion_qa_evidence_comments.sql" },
  { version: 23, filename: "023_cloud_publication_observation.sql" },
  { version: 24, filename: "024_cloud_cli_backend.sql" },
  { version: 25, filename: "025_slack_threads.sql" },
  { version: 26, filename: "026_larger_conversation_snapshots.sql" },
  { version: 27, filename: "027_cloud_auth_actor.sql" },
  { version: 28, filename: "028_cloud_conversations.sql" },
  { version: 29, filename: "029_warm_qa_sessions.sql" },
  { version: 30, filename: "030_qa_idle_stop.sql" },
  { version: 31, filename: "031_product_landing_repository.sql" },
  { version: 32, filename: "032_drop_task_complexity.sql" },
  { version: 33, filename: "033_slack_qa_slot_wait.sql" },
] as const;

export type FactoryDatabase = BetterSQLite3Database<typeof schema> & {
  readonly $client: Database.Database;
};

export function openFactoryDatabase(path: string): FactoryDatabase {
  const database = new Database(path);
  database.pragma("foreign_keys = ON");
  database.pragma("busy_timeout = 5000");
  database.pragma("journal_mode = WAL");

  try {
    migrate(database);
    const storeDatabase = drizzle(database, { schema });
    // Repeat on every open: a crash after migration but before retirement must not strand work.
    new TaskStore(storeDatabase).retirePreAuthAttempts();

    return storeDatabase;
  } catch (error) {
    database.close();
    throw error;
  }
}

function migrate(database: Database.Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      filename TEXT NOT NULL UNIQUE,
      applied_at TEXT NOT NULL
    ) STRICT;
  `);

  const reconcileHistory = database.transaction(() => {
    const history = database
      .prepare<[], { version: number; filename: string }>(
        "SELECT version, filename FROM schema_migrations",
      )
      .all();

    const legacyAuth = history.find(
      (row) => row.version === 25 && row.filename === "025_cloud_auth_actor.sql",
    );

    if (legacyAuth) {
      if (
        history.some((row) => row.version === 27 || row.filename === "027_cloud_auth_actor.sql")
      ) {
        throw new Error("Conflicting migration history for the legacy Cloud auth actor");
      }

      // main published Slack as 025 while the CLI deployment used 025 for auth.
      // Move only that known receipt: preserve its timestamp and never replay SQL.
      database
        .prepare(
          "UPDATE schema_migrations SET version = 27, filename = '027_cloud_auth_actor.sql' WHERE version = 25",
        )
        .run();
      legacyAuth.version = 27;
      legacyAuth.filename = "027_cloud_auth_actor.sql";
    }

    for (const row of history) {
      const expected = MIGRATIONS.find((migration) => migration.version === row.version);

      if (expected && row.filename !== expected.filename) {
        throw new Error(`Migration history mismatch at version ${row.version}`);
      }
    }

    return new Set(history.map((row) => row.version));
  });

  const appliedVersions = reconcileHistory.immediate();

  for (const { version, filename } of MIGRATIONS) {
    if (appliedVersions.has(version)) {
      continue;
    }

    const sql = readFileSync(`${MIGRATIONS_DIRECTORY}/${filename}`, "utf8");
    database.pragma("foreign_keys = OFF");

    try {
      const applyMigration = database.transaction(() => {
        // Another coordinator may have applied it since the initial snapshot.
        const alreadyApplied = database
          .prepare<[number], { filename: string }>(
            "SELECT filename FROM schema_migrations WHERE version = ?",
          )
          .get(version);

        if (alreadyApplied) {
          if (alreadyApplied.filename !== filename) {
            throw new Error(`Migration history mismatch at version ${version}`);
          }

          return;
        }

        database.exec(sql);
        database
          .prepare<[number, string, string]>(
            "INSERT INTO schema_migrations (version, filename, applied_at) VALUES (?, ?, ?)",
          )
          .run(version, filename, new Date().toISOString());
      });

      applyMigration.immediate();
    } finally {
      database.pragma("foreign_keys = ON");
    }
  }
}
