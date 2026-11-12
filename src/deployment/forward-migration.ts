import { createHash } from "node:crypto";
import { chmodSync, readdirSync, readFileSync } from "node:fs";
import { serialize } from "node:v8";
import Database from "better-sqlite3";
import { MIGRATIONS, openFactoryDatabase } from "../persistence/database.ts";

// Offline forward migration for the host deployment protocol. Runs in a network-none
// container of the candidate image while the coordinator is stopped. No runtime env,
// network, worker bootstrap, coordinator startup or model turns are involved.
const livePath = "/var/lib/factory/factory.sqlite";

const backupPath = "/factory-backup/factory.sqlite";

const migrations: readonly { version: number; filename: string }[] = MIGRATIONS;

function inventory(): void {
  if (
    migrations.some((migration, index) => migration.version !== index + 1) ||
    JSON.stringify(
      readdirSync(new URL("../persistence/migrations", import.meta.url)).toSorted(),
    ) !== JSON.stringify(migrations.map((migration) => migration.filename).toSorted())
  ) {
    throw new Error("Unsupported inventory");
  }
}

// Same digest as image-check.ts `fingerprint`, over only the first `count` migrations.
function fingerprint(count: number): string {
  const digest = createHash("sha256");

  for (const migration of migrations.slice(0, count)) {
    digest.update(JSON.stringify(migration));
    digest.update(
      readFileSync(new URL(`../persistence/migrations/${migration.filename}`, import.meta.url)),
    );
  }

  return digest.digest("hex");
}

function validate(database: Database.Database, version: number): void {
  const rows = database
    .prepare("SELECT version, filename FROM schema_migrations ORDER BY version")
    .all();

  if (
    JSON.stringify(rows) !== JSON.stringify(migrations.slice(0, version)) ||
    database.pragma("integrity_check", { simple: true }) !== "ok" ||
    database.prepare("PRAGMA foreign_key_check").get()
  ) {
    throw new Error("Invalid database");
  }
}

function noLeases(database: Database.Database): void {
  if (
    // Same as the deployment drain: a quarantined work order is fenced for recovery,
    // not live work, and a new coordinator observes it exactly as the old one left it.
    database
      .prepare(
        `SELECT 1 FROM attempts WHERE status = 'running' AND NOT EXISTS (
           SELECT 1 FROM work_orders
           WHERE work_orders.attempt_id = attempts.id AND work_orders.status = 'quarantined')`,
      )
      .get() ||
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

// Compare every stored value, including private config snapshots and history
// timestamps, without writing them to artifacts or diagnostic output.
function contents(database: Database.Database, version: number): string {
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
        `SELECT * FROM ${quoted}${name === "schema_migrations" ? ` WHERE version <= ${version}` : ""} ORDER BY ${order}`,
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

function withReadonly<Result>(path: string, run: (database: Database.Database) => Result): Result {
  const database = openReadonly(path);

  try {
    return run(database);
  } finally {
    database.close();
  }
}

// The running image's inventory must be a strict prefix of this candidate's.
function previousVersion(argument: string | undefined): number {
  const version = Number(argument);

  if (!Number.isInteger(version) || version < 1 || version >= migrations.length) {
    throw new Error("Not a forward migration");
  }

  return version;
}

try {
  inventory();
  const [mode, argument] = process.argv.slice(2);

  if (mode === "forward-from") {
    // Print the applied version whose inventory matches the running image's fingerprint.
    const version = migrations.findIndex((_, index) => fingerprint(index + 1) === argument) + 1;

    process.stdout.write(`${previousVersion(String(version))}\n`);
  } else if (mode === "preflight") {
    const version = previousVersion(argument);

    withReadonly(livePath, (database) => {
      validate(database, version);
      noLeases(database);
    });
  } else if (mode === "backup") {
    const version = previousVersion(argument);

    const live = openReadonly(livePath);

    try {
      validate(live, version);
      noLeases(live);
      // Await the backup before closing its source.
      await live.backup(backupPath);
    } finally {
      live.close();
    }

    chmodSync(backupPath, 0o600);
    const backup = new Database(backupPath, { fileMustExist: true });

    try {
      // A standalone backup, not a DB-file-only copy of a possibly WAL-backed DB.
      backup.pragma("journal_mode = DELETE");
      validate(backup, version);
      noLeases(backup);
    } finally {
      backup.close();
    }
  } else if (mode === "migrate") {
    const version = previousVersion(argument);

    const expected = withReadonly(backupPath, (backup) => {
      validate(backup, version);
      noLeases(backup);

      return contents(backup, version);
    });

    withReadonly(livePath, (before) => {
      validate(before, version);
      noLeases(before);

      if (contents(before, version) !== expected) {
        throw new Error("Changed database");
      }
    });

    const database = openFactoryDatabase(livePath).$client;

    try {
      validate(database, migrations.length);
      noLeases(database);
      database.pragma("wal_checkpoint(TRUNCATE)");
      // The next gate mounts this offline DB read-only. A WAL-mode DB without
      // sidecars cannot be opened there: SQLite would need to create WAL/SHM.
      // Publish a standalone DB; normal coordinator startup restores WAL mode.
      database.pragma("journal_mode = DELETE");
    } finally {
      database.close();
    }
  } else if (mode === "restored") {
    const version = previousVersion(argument);

    withReadonly(backupPath, (backup) =>
      withReadonly(livePath, (database) => {
        validate(backup, version);
        validate(database, version);
        noLeases(database);

        if (contents(database, version) !== contents(backup, version)) {
          throw new Error("Restore mismatch");
        }
      }),
    );
  } else {
    throw new Error("Unsupported mode");
  }
} catch {
  process.stderr.write("Factory forward migration refused\n");
  process.exitCode = 1;
}
