import { createHash } from "node:crypto";
import { chmodSync, readdirSync, readFileSync } from "node:fs";
import { serialize } from "node:v8";
import Database from "better-sqlite3";
import { MIGRATIONS, openFactoryDatabase } from "../persistence/database.ts";

// One reviewed transition, not an alternate migration framework. No runtime env,
// network, worker bootstrap, coordinator startup, or model turns are involved.
const livePath = "/var/lib/factory/factory.sqlite";

const backupPath = "/factory-backup/factory.sqlite";

const migrationName = "030_qa_idle_stop.sql";

// Reviewed SQL bytes: changing a filename alone cannot opt another migration in.
const migrationSha256 = "a10c9808515d4e4192f6807dfa7638fb2acefdb1ea347bb2f06d5e218e579c57";

const migrations: readonly { version: number; filename: string }[] = MIGRATIONS;

function inventory(): void {
  if (
    migrations.length !== 30 ||
    migrations.some((migration, index) => migration.version !== index + 1) ||
    migrations[29]?.filename !== migrationName ||
    createHash("sha256")
      .update(readFileSync(new URL(`../persistence/migrations/${migrationName}`, import.meta.url)))
      .digest("hex") !== migrationSha256 ||
    JSON.stringify(
      readdirSync(new URL("../persistence/migrations", import.meta.url)).toSorted(),
    ) !== JSON.stringify(migrations.map((migration) => migration.filename).toSorted())
  ) {
    throw new Error("Unsupported inventory");
  }
}

function validate(database: Database.Database, version: 29 | 30): void {
  const rows = database
    .prepare("SELECT version, filename FROM schema_migrations ORDER BY version")
    .all();

  if (
    JSON.stringify(rows) !== JSON.stringify(MIGRATIONS.slice(0, version)) ||
    database.pragma("integrity_check", { simple: true }) !== "ok" ||
    database.prepare("PRAGMA foreign_key_check").get()
  ) {
    throw new Error("Invalid database");
  }
}

function noLeases(database: Database.Database): void {
  if (
    database.prepare("SELECT 1 FROM attempts WHERE status = 'running'").get() ||
    database.prepare("SELECT 1 FROM conversation_sessions WHERE status = 'running'").get() ||
    database
      .prepare("SELECT 1 FROM cloud_conversation_turns WHERE status IN ('submitting', 'accepted')")
      .get() ||
    database
      .prepare("SELECT 1 FROM cloud_conversations WHERE status IN ('creating', 'running')")
      .get() ||
    database
      .prepare("SELECT 1 FROM qa_session_leases WHERE status IN ('reserved', 'running')")
      .get() ||
    database
      .prepare(
        `SELECT 1 FROM reusable_workers WHERE state NOT IN ('stopped', 'idle')
         OR attempt_id IS NOT NULL OR qa_session_lease_id IS NOT NULL
         OR boot_id IS NOT NULL OR bootstrap_version IS NOT NULL`,
      )
      .get()
  ) {
    throw new Error("Active or uncertain lease");
  }
}

// Compare every stored value, including private config snapshots and old history
// timestamps, without writing them to artifacts or diagnostic output.
function contents(database: Database.Database): string {
  const digest = createHash("sha256");

  const tables = database
    .prepare<[], { name: string }>(
      "SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name",
    )
    .all();

  for (const { name } of tables) {
    const quoted = `"${name.replaceAll('"', '""')}"`;

    const columns = database
      .prepare<[string], { name: string }>("SELECT name FROM pragma_table_info(?) ORDER BY cid")
      .all(name);

    const order = columns.map((column) => `"${column.name.replaceAll('"', '""')}"`).join(", ");

    const statement = database
      .prepare(
        `SELECT * FROM ${quoted}${name === "schema_migrations" ? " WHERE version <= 29" : ""} ORDER BY ${order}`,
      )
      .safeIntegers();

    digest.update(JSON.stringify({ name, columns: columns.map((column) => column.name) }));

    for (const row of statement.iterate()) {
      const bytes = serialize(row);

      digest.update(`${bytes.length}:`);
      digest.update(bytes);
    }
  }

  return digest.digest("hex");
}

function openReadonly(path: string): Database.Database {
  return new Database(path, { readonly: true, fileMustExist: true });
}

try {
  inventory();
  const mode = process.argv[2];

  if (mode === "prefix") {
    const digest = createHash("sha256");

    for (const migration of MIGRATIONS.slice(0, 29)) {
      digest.update(JSON.stringify(migration));
      digest.update(
        readFileSync(new URL(`../persistence/migrations/${migration.filename}`, import.meta.url)),
      );
    }

    process.stdout.write(`${digest.digest("hex")}\n`);
  } else if (mode === "preflight") {
    const database = openReadonly(livePath);

    try {
      validate(database, 29);
      noLeases(database);
    } finally {
      database.close();
    }
  } else if (mode === "backup") {
    const database = openReadonly(livePath);

    try {
      validate(database, 29);
      noLeases(database);
      await database.backup(backupPath);
    } finally {
      database.close();
    }

    chmodSync(backupPath, 0o600);
    const backup = new Database(backupPath, { fileMustExist: true });

    try {
      // A standalone backup, not a DB-file-only copy of a possibly WAL-backed DB.
      backup.pragma("journal_mode = DELETE");
      validate(backup, 29);
      noLeases(backup);
    } finally {
      backup.close();
    }
  } else if (mode === "migrate") {
    const backup = openReadonly(backupPath);
    let expected: string;

    try {
      validate(backup, 29);
      noLeases(backup);
      expected = contents(backup);
    } finally {
      backup.close();
    }

    const before = openReadonly(livePath);

    try {
      validate(before, 29);
      noLeases(before);

      if (contents(before) !== expected) {
        throw new Error("Changed database");
      }
    } finally {
      before.close();
    }

    const database = openFactoryDatabase(livePath).$client;

    try {
      validate(database, 30);
      noLeases(database);

      if (contents(database) !== expected) {
        throw new Error("Changed rows");
      }

      database.pragma("wal_checkpoint(TRUNCATE)");
      // The next gate mounts this offline DB read-only. A WAL-mode DB without
      // sidecars cannot be opened there: SQLite would need to create WAL/SHM.
      // Publish a standalone DB; normal coordinator startup restores WAL mode.
      database.pragma("journal_mode = DELETE");
    } finally {
      database.close();
    }
  } else if (mode === "restored") {
    const backup = openReadonly(backupPath);
    const database = openReadonly(livePath);

    try {
      validate(backup, 29);
      validate(database, 29);
      noLeases(database);

      if (contents(database) !== contents(backup)) {
        throw new Error("Restore mismatch");
      }
    } finally {
      database.close();
      backup.close();
    }
  } else {
    throw new Error("Unsupported mode");
  }
} catch {
  process.stderr.write("Factory QA idle-stop migration refused\n");
  process.exitCode = 1;
}
