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
  { version: 25, filename: "025_cloud_auth_actor.sql" },
  { version: 26, filename: "026_larger_conversation_snapshots.sql" },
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

  const appliedVersions = new Set(
    database
      .prepare<[], { version: number }>("SELECT version FROM schema_migrations")
      .all()
      .map((row) => row.version),
  );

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
          .prepare<[number], { version: number }>(
            "SELECT version FROM schema_migrations WHERE version = ?",
          )
          .get(version);

        if (alreadyApplied) {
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
