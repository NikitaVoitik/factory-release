import { randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import * as v from "valibot";
import { createCoordinatorServer } from "../api/coordinator-server.ts";
import { CodexCloudDispatcher } from "../dispatcher/codex-cloud-dispatcher.ts";
import { QaReusableWorkerDispatcher } from "../dispatcher/qa-reusable-worker-dispatcher.ts";
import { ReusableWorkerStartCoordinator } from "../dispatcher/reusable-worker-start-coordinator.ts";
import { ReusableWorkerStopCoordinator } from "../dispatcher/reusable-worker-stop-coordinator.ts";
import { CloudConversationStore } from "../persistence/cloud-conversation-store.ts";
import { openFactoryDatabase } from "../persistence/database.ts";
import { attempts, conversationSessions } from "../persistence/schema.ts";
import { TaskStore } from "../persistence/task-store.ts";
import { CoordinatorRunner } from "./coordinator-runner.ts";
import { DeploymentDrain } from "./deployment-drain.ts";

// Recover the stopped worker's tests-first regression at the coordinator's
// real SQLite / Cloud CLI / QA control-plane boundary, not an admission mock.
test("drain completes owned QA cleanup and submitted Cloud work without new admission", async () => {
  const f = await createFixture();
  const api = createCoordinatorServer(f.store, undefined, f.drain);

  try {
    await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
    const address = v.parse(v.object({ port: v.number() }), api.address());

    f.store.createTask("cloud", software);
    const started = await f.cloud.dispatchNext();

    if (started.type !== "started") {
      throw new Error("No Cloud submission");
    }

    const qaTask = queueQa(f.store, "first");
    await f.runner.runOnce();
    const worker = f.store.getReusableWorker("qa");

    if (!worker?.attemptId) {
      throw new Error("No QA submission");
    }

    const lease = {
      workerId: "qa",
      attemptId: worker.attemptId,
      generation: worker.generation,
      bootId: "boot",
    };

    expect(
      f.store.acknowledgeReusableWorkerBoot("qa", worker.attemptId, worker.generation, "boot", 1),
    ).toBe(true);
    expect(
      f.store.finishQaAttempt(qaTask, worker.attemptId, {
        outcome: "failed",
        summary: "Synthetic cleanup regression",
        blockingReason: null,
        checks: [],
        repositories: [],
        evidencePackage: { status: "unavailable", warnings: [] },
      }).accepted,
    ).toBe(true);
    expect(
      f.store.acknowledgeReusableWorkerCleanup("qa", worker.attemptId, worker.generation, "boot"),
    ).toBe(true);
    await f.qa.onCleanupAcknowledged(lease);
    expect(f.store.getReusableWorker("qa")?.state).toBe("stopping");
    f.store.createTask("queued-software", software);
    const queuedQa = queueQa(f.store, "next");
    f.drain.begin();
    f.physicalState = "stopped";
    await writeFile(join(f.root, "cloud-status"), "ready");
    const branch = f.store.getCloudSnapshot(started.attemptId)?.softwareBranch;

    if (!branch) {
      throw new Error("Cloud task branch was not pinned");
    }

    await writeFile(join(f.root, "branch"), branch);
    // Manual dispatch must settle existing work just like runner cycles,
    // even when its admission result is still correctly paused.
    const response = await fetch(`http://127.0.0.1:${address.port}/dispatch`, { method: "POST" });
    expect(response.status).toBe(503);
    await response.body?.cancel();
    expect(f.errors).toEqual([]);
    expect(f.store.getTask("cloud")).toMatchObject({ state: "prepped", activeAttempt: null });
    expect(f.store.getReusableWorker("qa")).toMatchObject({ state: "stopped", clearedVersion: 2 });
    expect(f.store.getTask("queued-software")?.state).toBe("software_queued");
    expect(f.store.getTask(queuedQa)?.state).toBe("qa_queued");
    expect(f.events.filter((event) => event === "Start")).toHaveLength(1);
    expect(f.events.filter((event) => event === "Stop")).toHaveLength(1);
    expect(f.events.filter((event) => event === "clear")).toHaveLength(1);
    expect(f.drain.status()).toMatchObject({
      draining: true,
      ready: true,
      activeAttempts: 0,
      activeWorkers: 0,
    });
    await receipt("remote", {
      events: f.events,
      status: f.drain.status(),
    });
  } finally {
    await new Promise<void>((resolve) => api.close(() => resolve()));
    await f.close();
  }
});

test("a quarantined Cloud work order is fenced history, not activity that blocks drain", async () => {
  const f = await createFixture();

  try {
    f.store.createTask("cloud", software);
    const started = await f.cloud.dispatchNext();

    if (started.type !== "started") {
      throw new Error("No Cloud submission");
    }

    f.drain.begin();
    expect(f.drain.status()).toMatchObject({ ready: false, activeAttempts: 1 });
    expect(f.store.quarantineCloudAttempt(started.attemptId)).toBe(true);
    expect(f.drain.status()).toMatchObject({ ready: true, activeAttempts: 0 });
    expect(f.store.getTask("cloud")?.state).toBe("implementing");
  } finally {
    await f.close();
  }
});

test("drain begun during QA preflight prevents reservation, bootstrap and Start", async () => {
  const f = await createFixture();
  const entered = barrier();
  const observation = barrier();
  const taskId = queueQa(f.store, "preflight");
  f.beforeDescribe = async () => {
    entered.resolve();
    await observation.promise;
  };

  const cycle = f.runner.runOnce();

  try {
    await entered.promise;
    f.drain.begin();
    expect(f.drain.status()).toMatchObject({ ready: false, activeAttempts: 0, activeWorkers: 0 });
    observation.resolve();
    await cycle;
    expect(f.errors).toEqual([]);
    expect(f.store.getTask(taskId)).toMatchObject({ state: "qa_queued", activeAttempt: null });
    expect(f.events).toEqual(["Describe"]);
    expect(f.drain.status().ready).toBe(true);
    await receipt("preflight", { events: f.events, status: f.drain.status() });
  } finally {
    observation.resolve();
    await cycle;
    await f.close();
  }
});

test("readiness waits for in-flight reconciliation even with zero durable work", async () => {
  const f = await createFixture();
  const entered = barrier();
  const release = barrier();
  let admissions = 0;
  let reconciliations = 0;

  const drain = new DeploymentDrain(f.database, {
    async reconcile() {
      reconciliations += 1;
      entered.resolve();
      await release.promise;
    },
    async dispatchNext() {
      admissions += 1;

      return { type: "queue_empty" as const };
    },
  });

  const runner = new CoordinatorRunner(f.store, drain);
  const cycle = runner.runOnce();

  try {
    // Race entry with completion so the pre-fix runner fails instead of hangs.
    await Promise.race([entered.promise, cycle]);
    expect(admissions).toBe(0);
    drain.begin();
    expect(drain.status()).toMatchObject({ ready: false, activeAttempts: 0, activeWorkers: 0 });
    // The management API and runner share this owner; simultaneous callers
    // must join the active reconciliation instead of racing a mailbox clear.
    const concurrent = drain.reconcile();
    expect(reconciliations).toBe(1);
    release.resolve();
    await concurrent;
    await cycle;
    expect(admissions).toBe(0);
    expect(drain.status().ready).toBe(true);
    await receipt("reconciliation", { admissions, status: drain.status() });
  } finally {
    release.resolve();
    await cycle;
    await f.close();
  }
});

test("drain observes local quiescence without changing blocked Cloud history or bypassing activity", async () => {
  const f = await createFixture();
  const cloud = new CloudConversationStore(f.database);
  const creationId = randomUUID();
  const acceptedId = randomUUID();
  const turnId = randomUUID();
  const pending = barrier();
  const reconciliationPending = barrier();
  const calls: string[] = [];
  let workers: number | null = 0;

  const drain = new DeploymentDrain(
    f.database,
    {
      async dispatchNext() {
        calls.push("dispatch");
        await pending.promise;

        return { type: "queue_empty" as const };
      },
      async reconcile() {
        calls.push("reconcile");
        await reconciliationPending.promise;
      },
    },
    () => workers,
  );

  const config = JSON.stringify({
    instructions: "Synthetic drain role",
    codex: {
      executable: "codex",
      model: null,
      reasoningEffort: null,
      mcps: { enabled: [], disabled: [] },
      plugins: { enabled: [], disabled: [] },
    },
    workspace: "product-software",
    invocations: { conversation: { input: "message", completion: "reply" } },
  });

  // The public status boundary must be read-only, including while not ready.
  const observe = (expected: Partial<ReturnType<DeploymentDrain["status"]>>) => {
    const changes = f.database.$client.prepare("SELECT total_changes() AS count").get();
    const beforeCalls = [...calls];
    expect(drain.status()).toMatchObject(expected);
    expect(drain.status()).toMatchObject(expected);
    expect(f.database.$client.prepare("SELECT total_changes() AS count").get()).toEqual(changes);
    expect(calls).toEqual(beforeCalls);
    expect(f.events).toEqual([]);
  };

  try {
    cloud.create(creationId, "creation-blocked", "qa", config, "env-synthetic", "a".repeat(64));
    cloud.block(creationId);
    const creationBlocked = cloud.get(creationId);
    expect(creationBlocked).toMatchObject({ status: "blocked", cloudThreadId: null, version: 0 });
    observe({ draining: false, ready: false, activeConversations: 0 });
    drain.begin();
    observe({ ready: true, activeConversations: 0 });

    cloud.create(acceptedId, "accepted-blocked", "qa", config, "env-synthetic", "a".repeat(64));
    observe({ ready: false, activeConversations: 1 });
    cloud.created(acceptedId, "accepted-thread");
    cloud.beginTurn(acceptedId, turnId);
    cloud.accepted(acceptedId, turnId, "accepted-turn");
    observe({ ready: false, activeConversations: 1 });
    cloud.complete(acceptedId, turnId, "Synthetic reply");
    observe({ ready: true, activeConversations: 0 });
    const blockedTurnId = randomUUID();
    cloud.beginTurn(acceptedId, blockedTurnId);
    cloud.accepted(acceptedId, blockedTurnId, "blocked-turn");
    cloud.block(acceptedId, blockedTurnId);
    const acceptedBlocked = cloud.get(acceptedId);
    const blockedTurn = cloud.getTurn(blockedTurnId);
    expect(acceptedBlocked).toMatchObject({ status: "blocked", cloudThreadId: "accepted-thread" });
    expect(blockedTurn).toMatchObject({ status: "blocked", cloudTurnId: "blocked-turn" });
    observe({ ready: true, activeConversations: 0 });

    f.database
      .insert(conversationSessions)
      .values({
        id: "local",
        agentName: "qa",
        threadId: "local-thread",
        configSnapshot: config,
        version: 1,
        status: "running",
        snapshotKey: "synthetic",
        snapshotRelativePath: "synthetic",
        snapshotSha256: "a".repeat(64),
        snapshotBytes: 1,
        claimId: "local-claim",
      })
      .run();
    observe({ ready: false, activeConversations: 1 });
    f.database.update(conversationSessions).set({ status: "idle", claimId: null }).run();
    observe({ ready: true, activeConversations: 0 });

    f.store.createTask("running-attempt", software);
    expect(f.store.reserveNextWorkOrder("attempt", "a".repeat(64))).not.toBeNull();
    observe({ ready: false, activeAttempts: 1 });
    f.database.update(attempts).set({ status: "failed" }).run();
    observe({ ready: true, activeAttempts: 0 });

    for (const count of [1, null, 0]) {
      workers = count;
      observe({ ready: count === 0, activeWorkers: count });
    }

    drain.cancel();
    const launch = drain.dispatchNext();
    drain.begin();
    observe({ ready: false, launching: 1, reconciling: 0 });
    const reconciliation = drain.reconcile();
    await Promise.resolve();
    observe({ ready: false, launching: 1, reconciling: 1 });
    pending.resolve();
    await launch;
    observe({ ready: false, launching: 0, reconciling: 1 });
    reconciliationPending.resolve();
    await reconciliation;
    observe({ ready: true, launching: 0, reconciling: 0 });
    expect(await drain.dispatchNext()).toEqual({ type: "paused" });
    expect(calls).toEqual(["dispatch", "reconcile"]);
    expect(cloud.get(creationId)).toEqual(creationBlocked);
    expect(cloud.get(acceptedId)).toEqual(acceptedBlocked);
    expect(cloud.getTurn(blockedTurnId)).toEqual(blockedTurn);
    await receipt("blocked-local-quiescence", { admissions: 1, status: drain.status() });
  } finally {
    pending.resolve();
    reconciliationPending.resolve();
    await f.close();
  }
});

const software = {
  source: "cli" as const,
  title: "Synthetic software",
  description: "Local-only drain regression",
  complexity: "S" as const,
  taskTypes: [],
};

function queueQa(store: TaskStore, sourceId: string): string {
  store.acceptNotionTrigger(
    { ...software, source: "notion", sourceId },
    "In QA",
    "2026-01-01T00:00:00.000Z",
  );

  const entry = store
    .getQueuedEntries()
    .find((queued) => store.getTask(queued.taskId)?.sourceId === sourceId);

  if (!entry) {
    throw new Error("QA trigger was not queued");
  }

  return entry.taskId;
}

async function createFixture() {
  const root = await mkdtemp(join(tmpdir(), "factory-drain-boundary-"));
  const database = openFactoryDatabase(join(root, "factory.sqlite"));
  const store = new TaskStore(database);
  const events: string[] = [];
  const errors: Error[] = [];

  const state: QaControlState = {
    physicalState: "stopped",
  };

  const control = {
    async describeInstance(instanceId: string) {
      events.push("Describe");
      await state.beforeDescribe?.();

      return { instanceId, state: state.physicalState };
    },
    async startInstance(instanceId: string) {
      events.push("Start");
      state.physicalState = "running";

      return { instanceId };
    },
    async stopInstance(instanceId: string) {
      events.push("Stop");
      state.physicalState = "stopping";

      return { instanceId, state: "stopping" };
    },
  };

  const mailbox = {
    async publish() {
      events.push("publish");

      return 1;
    },
    async clear() {
      events.push("clear");

      return 2;
    },
  };

  const qa = new QaReusableWorkerDispatcher(
    store,
    "qa",
    "i-synthetic",
    new ReusableWorkerStartCoordinator(store, mailbox, control, "synthetic-key"),
    new ReusableWorkerStopCoordinator(store, { ...control, mailbox, keyArn: "synthetic-key" }),
    control,
  );

  const cli = join(root, "codex");
  const gh = join(root, "gh");
  await writeFile(join(root, "cloud-status"), "pending");
  await writeFile(
    cli,
    `#!/usr/bin/env node
const fs = require("node:fs");
if (process.argv[3] === "list") {
  process.stdout.write(JSON.stringify({ tasks: [{ id: "drain-task", url: "https://chatgpt.com/codex/tasks/drain-task", environment_id: "env-synthetic", status: fs.readFileSync(${JSON.stringify(join(root, "cloud-status"))}, "utf8") }], cursor: null }));
} else {
  process.stdin.resume();
  process.stdin.on("end", () => process.stdout.write("https://chatgpt.com/codex/tasks/drain-task\\n"));
}
`,
  );
  await writeFile(
    gh,
    `#!/usr/bin/env node
const fs = require("node:fs");
const path = ${JSON.stringify(join(root, "branch"))};
if (!fs.existsSync(path)) {
  process.stdout.write("[]");
  process.exit(0);
}
const branch = fs.readFileSync(path, "utf8");
const repo = process.argv.at(-1).split("/")[2];
process.stdout.write(JSON.stringify([[{ html_url: "https://github.com/example-org/" + repo + "/pull/1", state: "open", body: "Factory task: cloud", head: { ref: branch, sha: "${"a".repeat(40)}", repo: { full_name: "example-org/" + repo } }, base: { repo: { full_name: "example-org/" + repo } } }]]));
`,
  );
  await chmod(cli, 0o700);
  await chmod(gh, 0o700);

  const cloud = new CodexCloudDispatcher(store, {
    environmentId: "env-synthetic",
    baseBranch: "main",
    qaDispatcher: qa,
    codexExecutable: cli,
    githubExecutable: gh,
  });

  const drain = new DeploymentDrain(database, cloud, () => qa.activeWorkerCount());
  const runner = new CoordinatorRunner(store, drain, undefined, (error) => errors.push(error));

  return Object.assign(state, {
    root,
    database,
    store,
    qa,
    cloud,
    drain,
    runner,
    events,
    errors,
    async close() {
      runner.stop();
      database.$client.close();
      await rm(root, { recursive: true, force: true });
    },
  });
}

interface DrainReceipt {
  readonly events?: readonly string[];
  readonly admissions?: number;
  readonly status: ReturnType<DeploymentDrain["status"]>;
}

interface QaControlState {
  physicalState: string;
  beforeDescribe?: () => Promise<void>;
}

function barrier() {
  // Promise executors run synchronously, before this resolver can be called.
  let resolve: () => void;

  const promise = new Promise<void>((complete) => {
    resolve = complete;
  });

  return { promise, resolve: () => resolve() };
}

async function receipt(name: string, result: DrainReceipt): Promise<void> {
  const directory = join(process.cwd(), "test-results", "deployment-drain");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await writeFile(join(directory, `${name}-${randomUUID()}.json`), JSON.stringify(result), {
    mode: 0o600,
  });
}
