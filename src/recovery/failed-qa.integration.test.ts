import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, expect, it } from "vitest";
import Database from "better-sqlite3";
import * as v from "valibot";
import { digestAttemptCredential } from "../attempt-credential.ts";
import { WORKER_LAUNCH_REQUEST_SCHEMA } from "../dispatcher/local-software-process-launcher.ts";
import { openFactoryDatabase } from "../persistence/database.ts";
import { TaskStore } from "../persistence/workflow-store.ts";
import {
  attempts,
  conversationSessions,
  qaSessionBindings,
  qaSessionLeases,
  queueEntries,
  reusableWorkers,
  slackThreads,
  tasks,
  workOrders,
} from "../persistence/schema.ts";
import { recoverFailedQa, type RecoveryPorts } from "./failed-qa.ts";
import { inspectFailedQa, finalizeFailedQa } from "./offline-finalizer.ts";

// Failure inventory (written before production): stale slot/lease/checkpoint,
// live attempts/queues, unfetched or running leases, coordinator fence uncertainty,
// active native host, Stop without Describe proof, mailbox ownership/readback,
// duplicate inactive versions, CAS/commit interruptions, and private error bodies.
// The owner + real SQLite cover ordering/storage; the process CLI covers delivery.
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

const identity = {
  coordinatorInstanceId: "i-0123456789abcdef0",
  workerInstanceId: "i-0aaaaaaaaaaaaaaaa",
  workerId: "slot-1",
  generation: 27,
  leaseId: "c41264ad-f561-4f7f-bb0b-c29fccdf7e40",
  attemptId: "45d90000-0000-4000-8000-000000000001",
  taskId: "task-1",
  taskVersion: 8,
  bootstrapVersion: 53,
  bootId: "native-boot-1",
  conversationId: "75d20000-0000-4000-8000-000000000001",
  expectedOsBootId: "70a26324-d299-4138-8081-f924ff662df3",
  conversationVersion: 4,
  threadId: "01a10700-0000-0000-0000-000000000001",
  image: `example/factory@sha256:${"a".repeat(64)}`,
  region: "us-east-1",
  agentRunRoot: "/var/lib/product-factory/agent-runs",
};

const commandId = "12345678-1234-1234-1234-123456789abc";

const token = "test_only_credential";

async function failWithPrivateBody(): Promise<never> {
  throw new Error("PRIVATE_TOKEN_ENV_BODY");
}

const snapshot = {
  key: "checkpoint-key",
  relativePath: "checkpoint.zip",
  sha256: "b".repeat(64),
  bytes: 10,
};

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "factory-recovery-"));
  roots.push(root);
  const path = join(root, "factory.sqlite");
  const db = openFactoryDatabase(path);
  db.insert(tasks)
    .values({
      id: identity.taskId,
      source: "cli",
      title: "Fixture",
      description: "fixture",
      complexity: "S",
      taskTypes: [],
      state: "qa_queued",
      version: 6,
      createdAt: "2026-01-01",
      updatedAt: "2026-01-01",
    })
    .run();
  db.insert(queueEntries)
    .values({
      id: "queue-1",
      taskId: identity.taskId,
      workType: "qa",
      status: "queued",
      claimId: null,
      createdAt: "2026-01-01",
      claimedAt: null,
      consumedAt: null,
    })
    .run();
  const store = new TaskStore(db);
  expect(
    store.reserveNextWorkOrder(identity.attemptId, digestAttemptCredential(token), "qa")?.task
      .state,
  ).toBe("qa_queued");
  expect(store.quarantineWorkOrder(identity.attemptId)).toBe(true);
  db.update(attempts).set({ status: "blocked", finishedAt: "2026-01-01" }).run();
  db.update(tasks).set({ state: "blocked", version: identity.taskVersion }).run();
  db.insert(qaSessionBindings)
    .values({
      conversationId: identity.conversationId,
      sourceRef: "qa",
      configSnapshot: "{}",
      agentName: "qa",
    })
    .run();
  db.insert(conversationSessions)
    .values({
      id: identity.conversationId,
      agentName: "qa",
      threadId: identity.threadId,
      configSnapshot: "{}",
      version: 4,
      status: "blocked",
      claimId: identity.leaseId,
      snapshotKey: snapshot.key,
      snapshotRelativePath: snapshot.relativePath,
      snapshotSha256: snapshot.sha256,
      snapshotBytes: snapshot.bytes,
    })
    .run();
  db.insert(reusableWorkers)
    .values({
      workerId: identity.workerId,
      instanceId: identity.workerInstanceId,
      generation: 27,
      state: "quarantined",
      bootId: identity.bootId,
      bootstrapVersion: 53,
      updatedAt: "2026-01-01",
    })
    .run();
  db.insert(qaSessionLeases)
    .values({
      id: identity.leaseId,
      workerId: identity.workerId,
      generation: 27,
      kind: "structured-qa",
      taskAttemptId: identity.attemptId,
      conversationId: identity.conversationId,
      sourceRef: "qa",
      configSnapshot: "{}",
      expectedVersion: 4,
      expectedThreadId: identity.threadId,
      expectedSnapshotJson: JSON.stringify(snapshot),
      credentialDigest: digestAttemptCredential(token),
      status: "blocked",
      fetched: true,
      warmBoot: true,
      createdAt: "2026-01-01",
    })
    .run();
  db.update(reusableWorkers).set({ qaSessionLeaseId: identity.leaseId }).run();
  const events: string[] = [];

  let mailbox:
    | { inactive: true; version: number }
    | { leaseId: string; bearerToken: string; version: number } = {
    leaseId: identity.leaseId,
    bearerToken: token,
    version: 53,
  };

  let stopped = false;

  const ports: RecoveryPorts = {
    fence: async () => {
      events.push("fence");

      return { commandId };
    },
    inspect: async () => {
      events.push("inspect");

      return inspectFailedQa(db, identity);
    },
    nativeCleanup: async () => {
      events.push("native");

      return { commandId, source: stopped ? "replayed" : "fresh" };
    },
    describeWorker: async () => {
      events.push("describe");

      return { instanceId: identity.workerInstanceId, state: stopped ? "stopped" : "running" };
    },
    stopWorker: async () => {
      events.push("stop");
      stopped = true;
    },
    observeMailbox: async () => {
      events.push("observe");

      return mailbox;
    },
    clearMailbox: async () => {
      events.push("clear");
      mailbox = { inactive: true, version: 54 };

      return 54;
    },
    finalize: async (version, proof) => {
      events.push("finalize");

      return finalizeFailedQa(db, identity, version, proof);
    },
  };

  const preserved = () => ({
    tasks: db.select().from(tasks).all(),
    attempts: db.select().from(attempts).all(),
    orders: db.select().from(workOrders).all(),
  });

  return {
    root,
    path,
    db,
    events,
    ports,
    preserved,
    setMailbox: (value: typeof mailbox) => {
      mailbox = value;
    },
  };
}

// These cases bypass provider ports: the immediate SQLite guard itself must deny
// malformed historical ownership and unrelated work, with no row changed.
it.each([
  "implementing task",
  "in_qa task",
  "running conversation",
  "blocked foreign claim",
  "target claim alias",
])("SQL guard refuses %s without changing any rows", (kind) => {
  const f = fixture();

  try {
    if (kind.endsWith("task")) {
      const original = f.db.select().from(tasks).get();

      if (!original) {
        throw new Error("Missing fixture task");
      }

      f.db
        .insert(tasks)
        .values({
          ...original,
          id: "foreign-task",
          state: kind === "implementing task" ? "implementing" : "in_qa",
        })
        .run();
    } else {
      const original = f.db.select().from(conversationSessions).get();

      if (!original) {
        throw new Error("Missing fixture conversation");
      }

      f.db
        .insert(conversationSessions)
        .values({
          ...original,
          id: "foreign-conversation",
          threadId: "foreign-thread",
          status: kind === "running conversation" ? "running" : "blocked",
          claimId: kind === "target claim alias" ? identity.leaseId : "new-foreign-claim",
        })
        .run();
    }

    const before = f.db.$client.serialize();
    expect.soft(() => inspectFailedQa(f.db, identity)).toThrow("Recovery requires no live work");
    expect
      .soft(() =>
        finalizeFailedQa(f.db, identity, 54, {
          nativeCommandId: commandId,
          fenceCommandId: commandId,
        }),
      )
      .toThrow("Recovery requires no live work");
    expect(f.db.$client.serialize().equals(before)).toBe(true);
  } finally {
    f.db.$client.close();
  }
});

it.each([
  "attempt",
  "task",
  "claim task",
  "claim id",
  "claim token",
  "work type",
  "schema",
  "JSON null",
  "expected state",
  "snapshot version",
  "snapshot queue",
  "snapshot active attempt",
  "queue claim metadata",
])("SQL guard refuses corrupt reservation %s without changing any rows", (kind) => {
  const f = fixture();

  try {
    const original = f.db.select().from(workOrders).get();

    if (!original) {
      throw new Error("Missing fixture work order");
    }

    const reservation = v.parse(WORKER_LAUNCH_REQUEST_SCHEMA, JSON.parse(original.snapshotJson));

    switch (kind) {
      case "attempt":
        reservation.attemptId = "foreign-attempt";
        break;
      case "task":
        reservation.task.id = "foreign-task";
        break;
      case "claim task":
        reservation.claim.taskId = "foreign-task";
        break;
      case "claim id":
        reservation.claim.id = "foreign-queue";
        break;
      case "claim token":
        reservation.claim.claimId = "foreign-claim";
        break;
      case "work type":
        reservation.claim.workType = "software";
        break;
      case "expected state":
        reservation.task.state = "in_qa";
        break;
      case "snapshot version":
        reservation.claim.taskVersion++;
        break;
      case "snapshot queue":
        if (!reservation.task.queueEntry) {
          throw new Error("Missing fixture snapshot queue");
        }

        reservation.task.queueEntry.id = "foreign-queue";
        break;
      case "snapshot active attempt":
        reservation.task.activeAttempt = {
          id: identity.attemptId,
          workType: "qa",
          queueEntryId: "queue-1",
        };
        break;
      case "queue claim metadata":
        reservation.claim.claimedAt = "foreign-time";
        break;
    }

    // Model an already-stored bad reservation without bypassing the immutable
    // UPDATE trigger: only test setup replaces the historical row.
    f.db.delete(workOrders).run();
    f.db
      .insert(workOrders)
      .values({
        ...original,
        snapshotJson:
          kind === "JSON null"
            ? "null"
            : JSON.stringify(
                kind === "schema"
                  ? { ...reservation, task: { ...reservation.task, description: undefined } }
                  : reservation,
              ),
      })
      .run();
    const before = f.db.$client.serialize();
    expect
      .soft(() => inspectFailedQa(f.db, identity))
      .toThrow("Recovery reservation guards failed");
    expect
      .soft(() =>
        finalizeFailedQa(f.db, identity, 54, {
          nativeCommandId: commandId,
          fenceCommandId: commandId,
        }),
      )
      .toThrow("Recovery reservation guards failed");
    expect(f.db.$client.serialize().equals(before)).toBe(true);
  } finally {
    f.db.$client.close();
  }
});

it("recovers physical capacity, preserves historical work and repeats without another mailbox write", async () => {
  const f = fixture();

  try {
    const before = f.preserved();
    const receipt = await recoverFailedQa(identity, f.ports);
    expect(receipt).toMatchObject({
      stage: "complete",
      mailboxClearedVersion: 54,
      maintenanceHeld: true,
    });
    expect(f.events).toEqual([
      "fence",
      "inspect",
      "native",
      "describe",
      "stop",
      "describe",
      "observe",
      "clear",
      "observe",
      "describe",
      "finalize",
    ]);
    expect(f.preserved()).toEqual(before);
    expect(f.db.select().from(reusableWorkers).get()).toMatchObject({
      state: "stopped",
      generation: 27,
      lastBootId: identity.bootId,
      bootId: null,
      attemptId: null,
      qaSessionLeaseId: null,
      bootstrapVersion: null,
      clearedVersion: 54,
    });
    expect(f.db.select().from(qaSessionLeases).get()).toMatchObject({
      status: "completed",
      fetched: true,
    });
    expect(f.db.select().from(conversationSessions).get()).toMatchObject({
      version: 4,
      threadId: identity.threadId,
      snapshotKey: snapshot.key,
      status: "idle",
      claimId: null,
    });
    f.events.length = 0;
    await recoverFailedQa(identity, f.ports);
    expect(f.events).not.toContain("clear");
    expect(f.events).not.toContain("stop");
  } finally {
    f.db.$client.close();
  }
});

it.each([
  ["generation", { generation: 28 }],
  ["lease", { leaseId: "ffffffff-ffff-ffff-ffff-ffffffffffff" }],
  ["instance", { workerInstanceId: "i-00000000000000000" }],
  ["checkpoint", { conversationVersion: 5 }],
  ["task-version", { taskVersion: 9 }],
  ["boot", { bootId: "other" }],
])("refuses stale %s before native/mailbox mutation", async (_name, changes) => {
  const f = fixture();
  const changed = { ...identity, ...changes };

  try {
    f.ports.inspect = async () => inspectFailedQa(f.db, changed);
    await expect(recoverFailedQa(changed, f.ports)).rejects.toThrow("inspect");
    expect(f.events).toEqual(["fence"]);
    expect(f.db.select().from(reusableWorkers).get()?.state).toBe("quarantined");
  } finally {
    f.db.$client.close();
  }
});

it.each([
  "running-attempt",
  "active-queue",
  "unfetched",
  "running-lease",
  "active-slack",
  "other-quarantine",
] as const)("refuses live/mismatched work: %s", async (kind) => {
  const f = fixture();

  try {
    if (kind === "running-attempt") {
      f.db.update(attempts).set({ status: "running", finishedAt: null }).run();
    }

    if (kind === "active-queue") {
      f.db.update(queueEntries).set({ status: "claimed" }).run();
    }

    if (kind === "unfetched") {
      f.db.update(qaSessionLeases).set({ fetched: false }).run();
    }

    if (kind === "running-lease") {
      f.db.update(qaSessionLeases).set({ status: "running" }).run();
    }

    if (kind === "active-slack") {
      f.db
        .insert(slackThreads)
        .values({
          id: "thread-live",
          workspaceId: "workspace",
          channelId: "channel",
          threadTs: "1",
          initialText: "private",
          state: "executing",
          claimId: "live-claim",
          capturedTs: "1",
        })
        .run();
    }

    if (kind === "other-quarantine") {
      f.db
        .insert(reusableWorkers)
        .values({
          workerId: "slot-2",
          instanceId: "i-00000000000000002",
          generation: 2,
          state: "quarantined",
          updatedAt: "2026-01-01",
        })
        .run();
    }

    await expect(recoverFailedQa(identity, f.ports)).rejects.toThrow("inspect");
    expect(f.events).not.toContain("native");
  } finally {
    f.db.$client.close();
  }
});

it.each(["fence", "native", "stop", "clear", "readback", "commit"] as const)(
  "holds quarantine on %s interruption without provider-body leaks",
  async (stage) => {
    const f = fixture();

    try {
      const fail = failWithPrivateBody;

      if (stage === "fence") {
        f.ports.fence = fail;
      }

      if (stage === "native") {
        f.ports.nativeCleanup = fail;
      }

      if (stage === "stop") {
        f.ports.stopWorker = fail;
      }

      if (stage === "clear") {
        f.ports.clearMailbox = fail;
      }

      if (stage === "readback") {
        f.ports.clearMailbox = async () => 54;
      }

      if (stage === "commit") {
        f.db.$client.exec(
          "CREATE TRIGGER refuse_slot BEFORE UPDATE ON reusable_workers BEGIN SELECT RAISE(ABORT, 'PRIVATE_TOKEN_ENV_BODY'); END",
        );
      }

      const before = f.preserved();
      await expect(recoverFailedQa(identity, f.ports)).rejects.toThrow(/Recovery .*maintenance/u);
      expect(f.preserved()).toEqual(before);
      expect(f.db.select().from(reusableWorkers).get()?.state).toBe("quarantined");
      expect(f.db.select().from(qaSessionLeases).get()?.status).toBe("blocked");
      expect(f.events.filter((event) => event === "clear").length).toBeLessThanOrEqual(1);
    } finally {
      f.db.$client.close();
    }
  },
);

it("requires Describe stopped, rejects mismatched mailboxes, adopts newer inactive marker", async () => {
  const f = fixture();

  try {
    f.ports.stopWorker = async () => {
      f.events.push("stop");
    };

    await expect(recoverFailedQa(identity, f.ports)).rejects.toThrow("stop");
    expect(f.events).not.toContain("observe");
    f.ports.describeWorker = async () => ({
      instanceId: identity.workerInstanceId,
      state: "stopped",
    });
    f.setMailbox({ leaseId: identity.leaseId, bearerToken: "wrong", version: 53 });
    await expect(recoverFailedQa(identity, f.ports)).rejects.toThrow("mailbox");
    f.setMailbox({ inactive: true, version: 53 });
    await expect(recoverFailedQa(identity, f.ports)).rejects.toThrow("mailbox");
    f.setMailbox({ inactive: true, version: 55 });
    expect((await recoverFailedQa(identity, f.ports)).mailboxClearedVersion).toBe(55);
    expect(f.events).not.toContain("clear");
  } finally {
    f.db.$client.close();
  }
});

it("waits for independent stopped Describe after asynchronous Stop, submitting Stop only once", async () => {
  const f = fixture();
  let reads = 0;

  try {
    f.ports.describeWorker = async () => {
      f.events.push("describe");
      reads += 1;

      return {
        instanceId: identity.workerInstanceId,
        state: reads === 1 ? "running" : reads === 2 ? "stopping" : "stopped",
      };
    };

    const receipt = await recoverFailedQa(identity, f.ports);
    expect(receipt.stage).toBe("complete");
    expect(f.events.filter((event) => event === "stop")).toHaveLength(1);
    expect(f.events.indexOf("observe")).toBeGreaterThan(f.events.indexOf("stop") + 2);
  } finally {
    f.db.$client.close();
  }
});

it("revalidates generation at commit and rolls back lease/checkpoint release", async () => {
  const f = fixture();

  try {
    const clear = f.ports.clearMailbox.bind(f.ports);
    f.ports.clearMailbox = async () => {
      const result = await clear();
      f.db.update(reusableWorkers).set({ generation: 28 }).run();

      return result;
    };

    await expect(recoverFailedQa(identity, f.ports)).rejects.toThrow("finalize");
    expect(f.db.select().from(qaSessionLeases).get()?.status).toBe("blocked");
    expect(f.db.select().from(conversationSessions).get()?.status).toBe("blocked");
  } finally {
    f.db.$client.close();
  }
});

// Failure inventory: a stopped WAL database has no sidecars; a read-only directory
// prevents SQLite from creating them; allowing sidecars must not allow DB writes.
// This executes the host's delivery function, not a copied set of mount options.
// Directory mode bits model the filesystem denial locally (not a Docker RO bind).
it.skipIf(process.getuid?.() === 0)(
  "delivers stopped WAL inspection and backup with sidecar access but no database writes",
  () => {
    const f = fixture();
    f.db.$client.close();
    expect(existsSync(`${f.path}-wal`)).toBe(false);
    expect(existsSync(`${f.path}-shm`)).toBe(false);
    const original = readFileSync(f.path);
    const input = join(f.root, "input.json");
    writeFileSync(input, JSON.stringify({ identity }), { mode: 0o600 });
    const backup = join(f.root, "backup");
    mkdirSync(backup, { mode: 0o700 });
    const backupPath = join(backup, "factory.sqlite");
    const host = readFileSync("src/recovery/coordinator-host.sh", "utf8");
    const offline = host.slice(host.indexOf("offline() {"), host.indexOf("\nstopped() {"));
    const adapter = join(f.root, "docker-adapter.mjs");

    writeFileSync(
      adapter,
      `
import { chmodSync } from "node:fs";
import { spawnSync } from "node:child_process";
const args = process.argv.slice(2);
const mount = args.find(value => value.startsWith("type=bind,source=/var/lib/factory,"));
if (!mount) throw new Error("Missing database directory mount");
const root = process.env.RECOVERY_TEST_ROOT;
chmodSync(root, mount.split(",").includes("readonly") ? 0o500 : 0o700);
try {
  const action = args[args.indexOf("src/recovery/offline-cli.ts") + 1];
  const result = spawnSync(process.execPath, [
    "src/recovery/offline-cli.ts", action, root + "/factory.sqlite",
    root + "/input.json", root + "/backup/factory.sqlite"
  ], { encoding: "utf8", timeout: 10000 });
  process.stdout.write(result.stdout ?? "");
  process.stderr.write(result.stderr ?? "");
  process.exitCode = result.status ?? 1;
} finally {
  chmodSync(root, 0o700);
}
`,
      { mode: 0o600 },
    );
    // Negative control: real SQLite cannot read a sidecar-less WAL database in a
    // non-writable directory. Keep the DB file itself read-only in both cases.
    chmodSync(f.path, 0o400);
    chmodSync(f.root, 0o500);

    try {
      const denied = new Database(f.path, { readonly: true, fileMustExist: true });

      try {
        let deniedCode = "";

        try {
          denied.prepare("SELECT count(*) FROM tasks").get();
        } catch (error) {
          deniedCode = v.parse(v.object({ code: v.string() }), error).code;
        }

        // SQLite reports mount denial as CANTOPEN on the old Linux image;
        // this newer local build reports its extended READONLY_DIRECTORY code.
        expect(["SQLITE_CANTOPEN", "SQLITE_READONLY_DIRECTORY"]).toContain(deniedCode);
      } finally {
        denied.close();
      }
    } finally {
      chmodSync(f.root, 0o700);
    }

    const results: { action: string; exit: number | null }[] = [];

    for (const action of ["inspect", "backup"]) {
      // Model the same no-sidecar state both after shutdown and on a backup clone.
      rmSync(`${f.path}-wal`, { force: true });
      rmSync(`${f.path}-shm`, { force: true });

      const result = spawnSync(
        "bash",
        [
          "-c",
          `set -e
source="$1"; backup="$2"; image="$3"; node="$4"; adapter="$5"
docker() { "$node" "$adapter" "$@"; }
${offline}
offline "$6"`,
          "recovery-delivery",
          f.root,
          backup,
          identity.image,
          process.execPath,
          adapter,
          action,
        ],
        {
          encoding: "utf8",
          timeout: 15_000,
          env: { ...process.env, RECOVERY_TEST_ROOT: f.root },
        },
      );

      results.push({ action, exit: result.status });
      expect({ exit: result.status, stderr: result.stderr }).toEqual({ exit: 0, stderr: "" });
      expect(JSON.parse(result.stdout)).toMatchObject(
        action === "inspect" ? { alreadyRecovered: false } : { backupVerified: true },
      );
      expect(readFileSync(f.path)).toEqual(original);
    }

    // With filesystem writes permitted, the connection must still reject SQL writes.
    chmodSync(f.path, 0o600);
    const inspected = new Database(f.path, { readonly: true, fileMustExist: true });
    const copied = new Database(backupPath, { readonly: true, fileMustExist: true });

    try {
      expect(inspected.pragma("journal_mode", { simple: true })).toBe("wal");
      expect(() => inspected.prepare("DELETE FROM tasks").run()).toThrow(
        expect.objectContaining({ code: "SQLITE_READONLY" }),
      );
      expect(copied.pragma("integrity_check", { simple: true })).toBe("ok");
      expect(copied.prepare("SELECT * FROM tasks").all()).toEqual(
        inspected.prepare("SELECT * FROM tasks").all(),
      );
    } finally {
      inspected.close();
      copied.close();
    }

    const artifacts = "test-results/operator-recovery";
    mkdirSync(artifacts, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(artifacts, "wal-delivery.json"),
      JSON.stringify(
        { case: "stopped-wal-delivery", results, databaseUnchanged: true, backupIntegrity: "ok" },
        null,
        2,
      ),
      { mode: 0o600 },
    );
  },
  30_000,
);

it("runs offline finalizer through real CLI without migrating or exposing private rows", () => {
  const f = fixture();
  const before = f.preserved();
  f.db.$client.close();
  const input = join(f.root, "input.json");
  writeFileSync(
    input,
    JSON.stringify({
      identity,
      clearedVersion: 54,
      proof: { nativeCommandId: commandId, fenceCommandId: commandId },
    }),
    { mode: 0o600 },
  );

  const inspect = spawnSync(
    process.execPath,
    ["src/recovery/offline-cli.ts", "inspect", f.path, input],
    { encoding: "utf8", timeout: 10_000 },
  );

  expect(inspect.status).toBe(0);
  const backupDirectory = join(f.root, "backup");
  mkdirSync(backupDirectory, { mode: 0o700 });
  const backupPath = join(backupDirectory, "factory.sqlite");

  const backup = spawnSync(
    process.execPath,
    ["src/recovery/offline-cli.ts", "backup", f.path, input, backupPath],
    { encoding: "utf8", timeout: 10_000 },
  );

  expect(backup.status).toBe(0);

  for (const action of ["stop-intent", "clear-intent"]) {
    const first = spawnSync(
      process.execPath,
      ["src/recovery/offline-cli.ts", action, f.path, input, backupPath],
      { encoding: "utf8", timeout: 10_000 },
    );

    expect(first.status).toBe(0);
    const marker = readFileSync(join(backupDirectory, action));

    const second = spawnSync(
      process.execPath,
      ["src/recovery/offline-cli.ts", action, f.path, input, backupPath],
      { encoding: "utf8", timeout: 10_000 },
    );

    expect(second.status).toBe(1);
    expect(second.stdout).toBe("");
    expect(readFileSync(join(backupDirectory, action))).toEqual(marker);
  }

  const result = spawnSync(
    process.execPath,
    ["src/recovery/offline-cli.ts", "finalize", f.path, input],
    { encoding: "utf8", timeout: 10_000 },
  );

  expect(result.status).toBe(0);
  const receipt: unknown = JSON.parse(result.stdout);
  expect(receipt).toMatchObject({ alreadyRecovered: false, mailboxClearedVersion: 54 });
  expect(result.stdout + result.stderr).not.toMatch(/private|test_only_credential|PRIVATE_TOKEN/u);
  const artifacts = "test-results/operator-recovery";
  mkdirSync(artifacts, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(artifacts, "offline-cli.json"),
    JSON.stringify({ case: "offline-cli", exit: result.status, receipt }, null, 2),
    { mode: 0o600 },
  );
  const db = openFactoryDatabase(f.path);

  try {
    expect({
      tasks: db.select().from(tasks).all(),
      attempts: db.select().from(attempts).all(),
      orders: db.select().from(workOrders).all(),
    }).toEqual(before);
    expect(db.select().from(reusableWorkers).get()?.state).toBe("stopped");
  } finally {
    db.$client.close();
  }
  // Seven serial Node startups + SQLite operations need a cumulative budget under full-suite load.
}, 20_000);
