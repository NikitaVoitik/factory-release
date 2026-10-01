import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createAttemptCredential, digestAttemptCredential } from "../attempt-credential.ts";
import { ConversationStore, type SessionSnapshot } from "./conversation-store.ts";
import { openFactoryDatabase, type FactoryDatabase } from "./database.ts";

const SESSION_ID = "7c1e0010-caf0-4aaa-8aaa-000000000001";

const THREAD_ID = "7c1e0010-caf0-4aaa-8aaa-000000000002";

const FIRST_CLAIM = "7c1e0010-caf0-4aaa-8aaa-000000000003";

const SECOND_CLAIM = "7c1e0010-caf0-4aaa-8aaa-000000000004";

const FIRST_OBJECT = "7c1e0010-caf0-4aaa-8aaa-000000000005";

const SECOND_OBJECT = "7c1e0010-caf0-4aaa-8aaa-000000000006";

const SNAPSHOT: SessionSnapshot = {
  key: `sessions/${SESSION_ID}/v1/${THREAD_ID}-${FIRST_OBJECT}.jsonl`,
  relativePath: `sessions/2026/04/20/rollout-2026-04-20T10-00-00-${THREAD_ID}.jsonl`,
  sha256: "a".repeat(64),
  bytes: 123,
};

const NEXT_SNAPSHOT: SessionSnapshot = {
  ...SNAPSHOT,
  key: `sessions/${SESSION_ID}/v2/${THREAD_ID}-${SECOND_OBJECT}.jsonl`,
  relativePath: `sessions/2026/04/21/rollout-2026-04-21T10-00-00-${THREAD_ID}.jsonl`,
  sha256: "b".repeat(64),
  bytes: 456,
};

const CONFIG = '{"model":"o3","sandbox":"workspace-write"}';

function withDatabase(run: (database: FactoryDatabase, path: string) => void): void {
  const directory = mkdtempSync(join(tmpdir(), "factory-conversation-"));
  const path = join(directory, "factory.sqlite");
  const database = openFactoryDatabase(path);

  try {
    run(database, path);
  } finally {
    if (database.$client.open) {
      database.$client.close();
    }

    rmSync(directory, { recursive: true, force: true });
  }
}

describe("ConversationStore", () => {
  it("upgrades an existing database and preserves a live claim while accepting a larger checkpoint", () => {
    withDatabase((database, path) => {
      const store = new ConversationStore(database);
      store.create(SESSION_ID, "builder", THREAD_ID, CONFIG, SNAPSHOT);
      const credential = createAttemptCredential();
      store.claimForWorker(SESSION_ID, FIRST_CLAIM, digestAttemptCredential(credential));

      // Recreate the previous size constraint to exercise an actual upgrade,
      // not merely a database created with the new schema.
      const definition = database.$client
        .prepare<[], { sql: string }>(
          "SELECT sql FROM sqlite_master WHERE name = 'conversation_sessions'",
        )
        .get();

      if (!definition) {
        throw new Error("Missing conversation schema");
      }

      database.$client.exec("ALTER TABLE conversation_sessions RENAME TO previous_sessions");
      database.$client.exec(definition.sql.replace("268435456", "67108864"));
      database.$client.exec("INSERT INTO conversation_sessions SELECT * FROM previous_sessions");
      database.$client.exec("DROP TABLE previous_sessions");
      database.$client.exec("DELETE FROM schema_migrations WHERE version = 26");
      database.$client.close();
      const upgraded = openFactoryDatabase(path);

      try {
        const coordinator = new ConversationStore(upgraded);
        expect(coordinator.get(SESSION_ID)).toMatchObject({
          status: "running",
          claimId: FIRST_CLAIM,
        });
        coordinator.complete(SESSION_ID, FIRST_CLAIM, {
          ...NEXT_SNAPSHOT,
          bytes: 65 * 1024 * 1024,
        });
        expect(coordinator.get(SESSION_ID)?.snapshot.bytes).toBe(65 * 1024 * 1024);
      } finally {
        upgraded.$client.close();
      }
    });
  });

  it("migrates a version-16 session and retains a worker claim across reopen", () => {
    withDatabase((database, path) => {
      const store = new ConversationStore(database);
      store.create(SESSION_ID, "builder", THREAD_ID, CONFIG, SNAPSHOT);
      database.$client.exec("ALTER TABLE conversation_sessions DROP COLUMN credential_digest");
      database.$client.exec("DELETE FROM schema_migrations WHERE version = 17");
      database.$client.close();

      const migrated = openFactoryDatabase(path);
      const credential = createAttemptCredential();
      const digest = digestAttemptCredential(credential);

      try {
        const coordinator = new ConversationStore(migrated);
        expect(coordinator.get(SESSION_ID)?.status).toBe("idle");
        const claimed = coordinator.claimForWorker(SESSION_ID, FIRST_CLAIM, digest);
        expect(claimed).toMatchObject({ status: "running", claimId: FIRST_CLAIM });
        expect(JSON.stringify(claimed)).not.toContain(digest);
        expect(JSON.stringify(claimed)).not.toContain(credential);
        expect(
          migrated.$client.prepare("SELECT credential_digest FROM conversation_sessions").get(),
        ).toEqual({
          credential_digest: digest,
        });
        expect(
          migrated.$client
            .prepare("SELECT version FROM schema_migrations WHERE version = 17")
            .get(),
        ).toEqual({
          version: 17,
        });
      } finally {
        migrated.$client.close();
      }

      const reopened = openFactoryDatabase(path);

      try {
        const coordinator = new ConversationStore(reopened);
        expect(coordinator.authenticateWorkerClaim(SESSION_ID, FIRST_CLAIM, credential)).toBe(true);
        coordinator.complete(SESSION_ID, FIRST_CLAIM, NEXT_SNAPSHOT);
        expect(
          reopened.$client.prepare("SELECT credential_digest FROM conversation_sessions").get(),
        ).toEqual({
          credential_digest: null,
        });
        expect(coordinator.authenticateWorkerClaim(SESSION_ID, FIRST_CLAIM, credential)).toBe(
          false,
        );
      } finally {
        reopened.$client.close();
      }
    });
  });

  it("authenticates only the matching running worker claim on another database connection", () => {
    withDatabase((database, path) => {
      const first = new ConversationStore(database);
      first.create(SESSION_ID, "builder", THREAD_ID, CONFIG, SNAPSHOT);
      const secondDatabase = openFactoryDatabase(path);

      try {
        const second = new ConversationStore(secondDatabase);
        const credential = createAttemptCredential();
        const digest = digestAttemptCredential(credential);
        expect(first.claimForWorker(SESSION_ID, FIRST_CLAIM, digest)).toMatchObject({
          status: "running",
          claimId: FIRST_CLAIM,
        });
        expect(second.authenticateWorkerClaim(SESSION_ID, FIRST_CLAIM, credential)).toBe(true);
        expect(
          second.authenticateWorkerClaim(SESSION_ID, FIRST_CLAIM, createAttemptCredential()),
        ).toBe(false);
        expect(second.authenticateWorkerClaim(SESSION_ID, SECOND_CLAIM, credential)).toBe(false);
        expect(second.authenticateWorkerClaim(randomUUID(), FIRST_CLAIM, credential)).toBe(false);
        expect(() => second.claimForWorker(SESSION_ID, SECOND_CLAIM, digest)).toThrow("not idle");
        expect(() => second.complete(SESSION_ID, SECOND_CLAIM, NEXT_SNAPSHOT)).toThrow("claim");
        expect(
          database.$client.prepare("SELECT credential_digest FROM conversation_sessions").get(),
        ).toEqual({
          credential_digest: digest,
        });
        expect(JSON.stringify(second.get(SESSION_ID))).not.toContain(digest);
      } finally {
        secondDatabase.$client.close();
      }
    });
  });

  it("revokes worker credentials on block and recovery, even if the claim ID is reused", () => {
    withDatabase((database) => {
      const store = new ConversationStore(database);
      store.create(SESSION_ID, "builder", THREAD_ID, CONFIG, SNAPSHOT);
      const oldCredential = createAttemptCredential();
      store.claimForWorker(SESSION_ID, FIRST_CLAIM, digestAttemptCredential(oldCredential));
      expect(() => store.block(SESSION_ID, SECOND_CLAIM)).toThrow("claim");
      expect(store.authenticateWorkerClaim(SESSION_ID, FIRST_CLAIM, oldCredential)).toBe(true);
      store.block(SESSION_ID, FIRST_CLAIM);
      expect(store.authenticateWorkerClaim(SESSION_ID, FIRST_CLAIM, oldCredential)).toBe(false);
      expect(
        database.$client.prepare("SELECT credential_digest FROM conversation_sessions").get(),
      ).toEqual({
        credential_digest: null,
      });
      expect(() => store.complete(SESSION_ID, FIRST_CLAIM, NEXT_SNAPSHOT)).toThrow("claim");
      store.recover(SESSION_ID, 1, FIRST_CLAIM);
      expect(store.authenticateWorkerClaim(SESSION_ID, FIRST_CLAIM, oldCredential)).toBe(false);
      const newCredential = createAttemptCredential();
      store.claimForWorker(SESSION_ID, FIRST_CLAIM, digestAttemptCredential(newCredential));
      expect(store.authenticateWorkerClaim(SESSION_ID, FIRST_CLAIM, oldCredential)).toBe(false);
      expect(store.authenticateWorkerClaim(SESSION_ID, FIRST_CLAIM, newCredential)).toBe(true);
      store.recover(SESSION_ID, 1, FIRST_CLAIM);
      expect(store.authenticateWorkerClaim(SESSION_ID, FIRST_CLAIM, newCredential)).toBe(false);
      expect(
        database.$client.prepare("SELECT credential_digest FROM conversation_sessions").get(),
      ).toEqual({
        credential_digest: null,
      });
      store.claim(SESSION_ID, SECOND_CLAIM);
      expect(store.authenticateWorkerClaim(SESSION_ID, SECOND_CLAIM, newCredential)).toBe(false);
    });
  });

  it("rejects malformed worker credential digests without claiming the session", () => {
    withDatabase((database) => {
      const store = new ConversationStore(database);
      store.create(SESSION_ID, "builder", THREAD_ID, CONFIG, SNAPSHOT);

      for (const digest of ["raw-token", "A".repeat(64), "g".repeat(64), "a".repeat(63)]) {
        expect(() => store.claimForWorker(SESSION_ID, FIRST_CLAIM, digest)).toThrow("digest");
        expect(store.get(SESSION_ID)?.status).toBe("idle");
      }
    });
  });

  it("migrates a version-15 database and preserves a session across reopen without resetting its claim", () => {
    withDatabase((database, path) => {
      database.$client.exec("DROP TABLE conversation_sessions");
      database.$client.exec("DELETE FROM schema_migrations WHERE version = 16");
      database.$client.exec("DELETE FROM schema_migrations WHERE version = 17");
      database.$client.close();

      const migrated = openFactoryDatabase(path);
      const store = new ConversationStore(migrated);
      store.create(SESSION_ID, "builder", THREAD_ID, CONFIG, SNAPSHOT);
      const running = store.claim(SESSION_ID, FIRST_CLAIM);
      expect(running).toMatchObject({ version: 1, status: "running", claimId: FIRST_CLAIM });
      migrated.$client.close();

      const reopened = openFactoryDatabase(path);

      try {
        const otherCoordinator = new ConversationStore(reopened);
        expect(otherCoordinator.get(SESSION_ID)).toEqual(running);
        expect(() => otherCoordinator.claim(SESSION_ID, SECOND_CLAIM)).toThrow("not idle");
        expect(otherCoordinator.complete(SESSION_ID, FIRST_CLAIM, NEXT_SNAPSHOT)).toMatchObject({
          status: "idle",
          version: 2,
          claimId: null,
          snapshot: NEXT_SNAPSHOT,
        });
        expect(
          reopened.$client
            .prepare("SELECT version FROM schema_migrations WHERE version = 16")
            .get(),
        ).toEqual({ version: 16 });
      } finally {
        reopened.$client.close();
      }
    });
  });

  it("allows only one coordinator to claim an idle session and does not advance the pointer until completion", () => {
    withDatabase((database, path) => {
      const first = new ConversationStore(database);
      first.create(SESSION_ID, "builder", THREAD_ID, CONFIG, SNAPSHOT);
      const secondDatabase = openFactoryDatabase(path);

      try {
        const second = new ConversationStore(secondDatabase);
        expect(first.get(SESSION_ID)).toEqual({
          id: SESSION_ID,
          agentName: "builder",
          threadId: THREAD_ID,
          configSnapshot: CONFIG,
          version: 1,
          status: "idle",
          snapshot: SNAPSHOT,
          claimId: null,
        });
        first.claim(SESSION_ID, FIRST_CLAIM);
        expect(() => second.claim(SESSION_ID, SECOND_CLAIM)).toThrow("not idle");
        expect(second.get(SESSION_ID)).toMatchObject({
          version: 1,
          status: "running",
          snapshot: SNAPSHOT,
          claimId: FIRST_CLAIM,
        });
        expect(first.complete(SESSION_ID, FIRST_CLAIM, NEXT_SNAPSHOT)).toMatchObject({
          version: 2,
          status: "idle",
          snapshot: NEXT_SNAPSHOT,
          claimId: null,
        });
        expect(second.claim(SESSION_ID, SECOND_CLAIM)).toMatchObject({
          version: 2,
          status: "running",
          claimId: SECOND_CLAIM,
        });
      } finally {
        secondDatabase.$client.close();
      }
    });
  });

  it("requires explicit recovery of a process-lost claim while preserving the last committed snapshot", () => {
    withDatabase((database, path) => {
      const store = new ConversationStore(database);
      store.create(SESSION_ID, "builder", THREAD_ID, CONFIG, SNAPSHOT);
      store.claim(SESSION_ID, FIRST_CLAIM);
      database.$client.close();

      const reopened = openFactoryDatabase(path);

      try {
        const recovered = new ConversationStore(reopened);
        expect(() => recovered.claim(SESSION_ID, SECOND_CLAIM)).toThrow("not idle");
        expect(() => recovered.recover(SESSION_ID, 2, FIRST_CLAIM)).toThrow("version");
        expect(() => recovered.recover(SESSION_ID, 1, SECOND_CLAIM)).toThrow("claim");
        expect(recovered.recover(SESSION_ID, 1, FIRST_CLAIM)).toMatchObject({
          status: "idle",
          version: 1,
          snapshot: SNAPSHOT,
          claimId: null,
        });
        recovered.claim(SESSION_ID, SECOND_CLAIM);
        expect(() => recovered.complete(SESSION_ID, FIRST_CLAIM, NEXT_SNAPSHOT)).toThrow("claim");
        expect(recovered.complete(SESSION_ID, SECOND_CLAIM, NEXT_SNAPSHOT)).toMatchObject({
          status: "idle",
          version: 2,
          snapshot: NEXT_SNAPSHOT,
        });
      } finally {
        reopened.$client.close();
      }
    });
  });

  it("rejects stale completion even when the previous claim owned the prior version", () => {
    withDatabase((database) => {
      const store = new ConversationStore(database);
      store.create(SESSION_ID, "builder", THREAD_ID, CONFIG, SNAPSHOT);
      store.claim(SESSION_ID, FIRST_CLAIM);
      store.complete(SESSION_ID, FIRST_CLAIM, NEXT_SNAPSHOT);
      store.claim(SESSION_ID, SECOND_CLAIM);
      expect(() => store.complete(SESSION_ID, FIRST_CLAIM, SNAPSHOT)).toThrow("claim");
      expect(store.get(SESSION_ID)).toMatchObject({
        version: 2,
        status: "running",
        claimId: SECOND_CLAIM,
        snapshot: NEXT_SNAPSHOT,
      });
    });
  });

  it("blocks a matching claim terminally; neither another claim nor completion can resume it", () => {
    withDatabase((database) => {
      const store = new ConversationStore(database);
      store.create(SESSION_ID, "builder", THREAD_ID, CONFIG, SNAPSHOT);
      store.claim(SESSION_ID, FIRST_CLAIM);
      expect(() => store.block(SESSION_ID, SECOND_CLAIM)).toThrow("claim");
      store.block(SESSION_ID, FIRST_CLAIM);
      expect(store.get(SESSION_ID)).toMatchObject({
        version: 1,
        status: "blocked",
        claimId: FIRST_CLAIM,
        snapshot: SNAPSHOT,
      });
      expect(() => store.claim(SESSION_ID, SECOND_CLAIM)).toThrow("not idle");
      expect(() => store.complete(SESSION_ID, FIRST_CLAIM, NEXT_SNAPSHOT)).toThrow("claim");
      expect(() => store.block(SESSION_ID, FIRST_CLAIM)).toThrow("claim");
    });
  });

  it("enforces unique IDs and thread ownership without overwriting the original", () => {
    withDatabase((database) => {
      const store = new ConversationStore(database);
      store.create(SESSION_ID, "builder", THREAD_ID, CONFIG, SNAPSHOT);
      const differentThread = randomUUID();
      const differentSession = randomUUID();
      expect(() =>
        store.create(SESSION_ID, "other", differentThread, CONFIG, {
          ...SNAPSHOT,
          key: `sessions/${SESSION_ID}/v1/${differentThread}-${FIRST_OBJECT}.jsonl`,
          relativePath: `sessions/2026/04/20/rollout-2026-04-20T10-00-00-${differentThread}.jsonl`,
        }),
      ).toThrow("UNIQUE");
      expect(() =>
        store.create(differentSession, "other", THREAD_ID, CONFIG, {
          ...SNAPSHOT,
          key: `sessions/${differentSession}/v1/${THREAD_ID}-${FIRST_OBJECT}.jsonl`,
        }),
      ).toThrow("UNIQUE");
      expect(store.get(SESSION_ID)).toMatchObject({ threadId: THREAD_ID, agentName: "builder" });
      expect(store.get(randomUUID())).toBeNull();
    });
  });

  it("rejects malformed identifiers, snapshots and credential-bearing config without writing metadata", () => {
    withDatabase((database) => {
      const store = new ConversationStore(database);

      const invalidSnapshots: SessionSnapshot[] = [
        { ...SNAPSHOT, key: "../sessions/escape" },
        { ...SNAPSHOT, key: "sessions/../escape" },
        {
          ...SNAPSHOT,
          relativePath: `sessions/2026/13/20/rollout-2026-04-20T10-00-00-${THREAD_ID}.jsonl`,
        },
        {
          ...SNAPSHOT,
          relativePath: `sessions/2026/04/20/../rollout-2026-04-20T10-00-00-${THREAD_ID}.jsonl`,
        },
        { ...SNAPSHOT, key: `sessions/${SESSION_ID}/v2/${THREAD_ID}-${FIRST_OBJECT}.jsonl` },
        { ...SNAPSHOT, key: `sessions/${SESSION_ID}/v1/${randomUUID()}-${FIRST_OBJECT}.jsonl` },
        { ...SNAPSHOT, sha256: "A".repeat(64) },
        { ...SNAPSHOT, bytes: 0 },
        { ...SNAPSHOT, bytes: 1.5 },
        { ...SNAPSHOT, bytes: 256 * 1024 * 1024 + 1 },
      ];

      for (const snapshot of invalidSnapshots) {
        expect(() => store.create(SESSION_ID, "builder", THREAD_ID, CONFIG, snapshot)).toThrow(
          "snapshot",
        );
      }

      expect(() => store.create("not-uuid", "builder", THREAD_ID, CONFIG, SNAPSHOT)).toThrow(
        "UUID",
      );
      expect(() => store.create(SESSION_ID, "builder", "not-uuid", CONFIG, SNAPSHOT)).toThrow(
        "UUID",
      );
      expect(() =>
        store.create(SESSION_ID, "builder", THREAD_ID, '{"auth":{"apiKey":"secret"}}', SNAPSHOT),
      ).toThrow("credentials");
      expect(() =>
        store.create(SESSION_ID, "builder", THREAD_ID, "invalid json", SNAPSHOT),
      ).toThrow("JSON");
      store.create(SESSION_ID, "builder", THREAD_ID, CONFIG, SNAPSHOT);
      expect(() => store.claim(SESSION_ID, "not-uuid")).toThrow("UUID");
      store.claim(SESSION_ID, FIRST_CLAIM);
      expect(() => store.complete(SESSION_ID, FIRST_CLAIM, invalidSnapshots[0])).toThrow(
        "snapshot",
      );
      expect(store.get(SESSION_ID)).toMatchObject({
        version: 1,
        status: "running",
        snapshot: SNAPSHOT,
      });
    });
  });
});
