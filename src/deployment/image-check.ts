import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import Database from "better-sqlite3";
import { MIGRATIONS } from "../persistence/database.ts";

// No runtime config or network access: execute in a network-none image-user container.
try {
  if (process.argv[2] === "fingerprint") {
    const digest = createHash("sha256");

    for (const migration of MIGRATIONS) {
      digest.update(JSON.stringify(migration));
      digest.update(
        readFileSync(new URL(`../persistence/migrations/${migration.filename}`, import.meta.url)),
      );
    }

    process.stdout.write(`${digest.digest("hex")}\n`);
  } else if (process.argv[2] === "database") {
    const database = new Database("/var/lib/factory/factory.sqlite", {
      readonly: true,
      fileMustExist: true,
    });

    try {
      const rows = database
        .prepare("SELECT version, filename FROM schema_migrations ORDER BY version")
        .all();

      if (
        JSON.stringify(rows) !== JSON.stringify(MIGRATIONS) ||
        database.pragma("quick_check", { simple: true }) !== "ok"
      ) {
        throw new Error("Incompatible database");
      }
    } finally {
      database.close();
    }
  } else {
    throw new Error("Unsupported image check");
  }
} catch {
  process.stderr.write("Factory image/database preflight refused\n");
  process.exitCode = 1;
}
