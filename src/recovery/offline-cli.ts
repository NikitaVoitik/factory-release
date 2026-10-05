import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { closeSync, fsyncSync, lstatSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import * as v from "valibot";
import { MIGRATIONS, type FactoryDatabase } from "../persistence/database.ts";
import * as schema from "../persistence/schema.ts";
import { RECOVERY_IDENTITY } from "./failed-qa.ts";
import { finalizeFailedQa, inspectFailedQa } from "./offline-finalizer.ts";

// Never use openFactoryDatabase: an operator finalizer must not migrate/retire work.
const [action, path, inputPath, backupPath] = process.argv.slice(2);

let client: Database.Database | undefined;

function verifyBackup(file: string) {
  const backup = new Database(file, { readonly: true, fileMustExist: true });

  try {
    if (backup.pragma("integrity_check", { simple: true }) !== "ok") {
      throw new Error();
    }
  } finally {
    backup.close();
  }
}

try {
  if (
    !["inspect", "finalize", "backup", "stop-intent", "clear-intent"].includes(action ?? "") ||
    !path ||
    !inputPath
  ) {
    throw new Error();
  }

  const input = v.parse(
    v.strictObject({
      identity: RECOVERY_IDENTITY,
      clearedVersion: v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(1))),
      proof: v.optional(
        v.strictObject({
          nativeCommandId: v.pipe(
            v.string(),
            v.regex(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u),
          ),
          fenceCommandId: v.pipe(
            v.string(),
            v.regex(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u),
          ),
        }),
      ),
    }),
    JSON.parse(readFileSync(inputPath, "utf8")),
  );

  const identity = input.identity;
  client = new Database(path, { fileMustExist: true, readonly: action !== "finalize" });
  client.pragma("foreign_keys = ON");
  client.pragma("busy_timeout = 5000");

  const history = client
    .prepare("SELECT version, filename FROM schema_migrations ORDER BY version")
    .all();

  if (
    JSON.stringify(history) !==
    JSON.stringify(MIGRATIONS.map(({ version, filename }) => ({ version, filename })))
  ) {
    throw new Error();
  }

  const database: FactoryDatabase = drizzle(client, { schema });

  if (action === "backup") {
    if (!backupPath) {
      throw new Error();
    }

    inspectFailedQa(database, identity);
    await client.backup(backupPath);
    verifyBackup(backupPath);

    process.stdout.write(JSON.stringify({ backupVerified: true }) + "\n");
  } else if (action === "stop-intent" || action === "clear-intent") {
    if (!backupPath || !input.proof || inspectFailedQa(database, identity).alreadyRecovered) {
      throw new Error();
    }

    verifyBackup(backupPath);
    const directory = dirname(backupPath);
    const metadata = lstatSync(directory);

    if (
      !metadata.isDirectory() ||
      metadata.uid !== process.getuid?.() ||
      (metadata.mode & 0o777) !== 0o700
    ) {
      throw new Error();
    }

    // Exclusive creation is the single-attempt gate. Even partial/unsynced intents
    // remain reserved on uncertainty; an operator must observe, not repeat.
    const intent = openSync(join(directory, action), "wx", 0o600);

    try {
      writeFileSync(intent, JSON.stringify({ identity, proof: input.proof }) + "\n");
      fsyncSync(intent);
    } finally {
      closeSync(intent);
    }

    const parent = openSync(directory, "r");

    try {
      fsyncSync(parent);
    } finally {
      closeSync(parent);
    }

    process.stdout.write(JSON.stringify({ intentRecorded: true }) + "\n");
  } else if (action === "inspect") {
    process.stdout.write(JSON.stringify(inspectFailedQa(database, identity)) + "\n");
  } else {
    if (input.clearedVersion === undefined || !input.proof) {
      throw new Error();
    }

    const result = finalizeFailedQa(database, identity, input.clearedVersion, input.proof);

    process.stdout.write(JSON.stringify(result) + "\n");
  }
} catch {
  process.stderr.write("Recovery offline refused; keep quarantine and maintenance held\n");
  process.exitCode = 1;
} finally {
  client?.close();
}
