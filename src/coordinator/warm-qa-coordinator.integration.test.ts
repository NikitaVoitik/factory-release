import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import * as v from "valibot";
import { expect, test, vi } from "vitest";
import { S3SessionStore } from "../conversation/s3-session-store.ts";
import { Ec2WorkerControlPlane } from "../dispatcher/ec2-worker-control-plane.ts";
import { openFactoryDatabase } from "../persistence/database.ts";
import { QaSessionStore, type QaSessionLease } from "../persistence/qa-session-store.ts";
import { qaSessionBindings } from "../persistence/schema.ts";
import { TaskStore } from "../persistence/task-store.ts";
import { loadAgentConfig } from "../worker/agent-config.ts";
import { WorkerBootstrapMailbox } from "../worker/ssm-bootstrap.ts";
import { TurnDeferredError } from "../worker/agent-turn-runner.ts";
import { QaTurnWorkflow } from "../worker/qa-turn-workflow.ts";
import { SlackThreadRouter } from "../slack/thread-router.ts";
import { SlackThreadStore } from "../slack/thread-store.ts";
import { CoordinatorRunner } from "./coordinator-runner.ts";
import { WarmQaCoordinator } from "./warm-qa-coordinator.ts";

function policySnapshot(id: string, thread: string, version = 1) {
  return {
    key: `sessions/${id}/v${version}/${thread}-${randomUUID()}.jsonl`,
    relativePath: `sessions/2026/10/01/rollout-2026-10-01T10-00-00-${thread}.jsonl`,
    sha256: "a".repeat(64),
    bytes: 123,
  };
}

async function unexpected(): Promise<never> {
  throw new Error("The router must not run a turn in this test");
}

function slackMention(threadTs: string, eventId: string) {
  return {
    workspaceId: "W",
    channelId: "C",
    threadTs,
    ts: threadTs,
    userId: "U",
    text: "Run the checkout checks",
    eventId,
    initialMention: true,
  };
}

/** Finish a reserved structured run as its worker would, through the real stores. */
function finishStructuredRun(
  sessions: QaSessionStore,
  store: TaskStore,
  lease: QaSessionLease,
  taskId: string,
  publishedVersion: number,
): void {
  if (!lease.taskAttemptId) {
    throw new Error("Expected a structured reservation");
  }

  sessions.boot(lease, lease.workerId, "synthetic-boot", publishedVersion);
  const running = sessions.get(lease.id);

  if (!running) {
    throw new Error("Expected running reservation");
  }

  sessions.fetchOnce(running);
  // A resumed conversation keeps its native thread; a new one gets its first.
  const thread = lease.expectedThreadId ?? randomUUID();
  sessions.complete(running, {
    threadId: thread,
    snapshot: policySnapshot(lease.conversationId, thread, lease.expectedVersion + 1),
    reply: "Synthetic completion",
  });
  expect(
    store.finishQaAttempt(taskId, lease.taskAttemptId, {
      outcome: "passed",
      summary: "Synthetic pass",
      blockingReason: null,
      checks: [],
      repositories: [],
      evidencePackage: {
        status: "complete",
        warnings: [],
        directory: "synthetic",
        report: "report.json",
        manifest: "manifest.json",
      },
    }).accepted,
  ).toBe(true);
  sessions.cleanup(running, lease.workerId, "synthetic-boot");
  sessions.release(running, publishedVersion + 1);
}

test("Notion QA admission isolates legacy policy context and reuses the current checkpoint", async () => {
  const root = await mkdtemp(join(tmpdir(), "factory-qa-policy-context-"));
  const database = openFactoryDatabase(join(root, "factory.sqlite"));
  const store = new TaskStore(database);
  const sessions = new QaSessionStore(database);
  const instanceId = "i-12345678";
  const control = new Ec2WorkerControlPlane(instanceId, { region: "us-east-1" });
  const mailbox = new WorkerBootstrapMailbox({ region: "us-east-1" });
  const objects = new S3SessionStore("synthetic-bucket", "us-east-1");
  const agentConfigRoot = fileURLToPath(new URL("../../agents/", import.meta.url));
  const configured = JSON.stringify(await loadAgentConfig("qa", agentConfigRoot));

  const legacyConfig = JSON.stringify({
    ...JSON.parse(configured),
    instructions: "Legacy context: QA checks with start_check, complete_check and backend_request.",
  });

  const legacyId = randomUUID();
  const legacyThread = randomUUID();

  const input = {
    source: "notion" as const,
    sourceId: "synthetic-policy-page",
    title: "Synthetic policy rerun",
    description: "Task-driven API-key QA",
    taskTypes: [],
  };

  const describe = vi.spyOn(control, "describeInstance").mockResolvedValue({
    instanceId,
    state: "stopped",
  });

  vi.spyOn(control, "startInstance").mockResolvedValue({ instanceId });
  const publish = vi.spyOn(mailbox, "publishWarm").mockResolvedValue(1);
  vi.spyOn(mailbox, "observeWarm").mockResolvedValue({ inactive: true, version: 2 });
  const restore = vi.spyOn(objects, "restore").mockRejectedValue(new Error("Unexpected restore"));

  const coordinator = new WarmQaCoordinator({
    database,
    store,
    objects,
    bucket: "synthetic-bucket",
    region: "us-east-1",
    workerId: "qa",
    instanceId,
    keyArn: "synthetic-key",
    origin: "https://qa.invalid",
    control,
    mailbox,
    agentConfigRoot,
  });

  try {
    const triggered = store.acceptNotionTrigger(input, "In QA", "2026-10-01T10:00:00.000Z");

    if (triggered.outcome !== "accepted") {
      throw new Error("Expected QA trigger");
    }

    const taskId = triggered.task.id;
    const legacySource = `task:${taskId}:structured-qa-policy:test-design-v1`;
    database
      .insert(qaSessionBindings)
      .values({
        conversationId: legacyId,
        sourceRef: legacySource,
        configSnapshot: legacyConfig,
        agentName: "qa",
      })
      .run();
    sessions.conversations.create(
      legacyId,
      "qa",
      legacyThread,
      legacyConfig,
      policySnapshot(legacyId, legacyThread),
    );
    const legacyBinding = sessions.binding(legacyId);
    const legacySession = sessions.conversations.get(legacyId);
    expect(await coordinator.dispatchNext(() => false)).toEqual({ type: "paused" });
    expect(describe).not.toHaveBeenCalled();

    const first = await coordinator.dispatchNext();
    expect(first.type).toBe("started");
    const firstId = sessions.slot("qa")?.qaSessionLeaseId;
    const lease = firstId && sessions.get(firstId);

    if (!lease || !lease.taskAttemptId) {
      throw new Error("Expected structured reservation");
    }

    expect(lease.conversationId).not.toBe(legacyId);
    expect(lease).toMatchObject({
      sourceRef: `task:${taskId}:structured-qa-policy:simple-checks-v1`,
      configSnapshot: configured,
      expectedVersion: 0,
      expectedThreadId: null,
      expectedSnapshotJson: null,
      kind: "structured-qa",
    });
    expect(sessions.binding(legacyId)).toEqual(legacyBinding);
    expect(sessions.conversations.get(legacyId)).toEqual(legacySession);
    const currentBinding = sessions.binding(lease.conversationId);
    expect(currentBinding).toMatchObject({
      sourceRef: `task:${taskId}:structured-qa-policy:simple-checks-v1`,
      configSnapshot: configured,
    });
    expect(await coordinator.dispatchNext()).toEqual({ type: "paused" });
    expect(publish).toHaveBeenCalledTimes(1);

    // Simulate the worker's acknowledged completion through the real stores;
    // no AWS, Notion or snapshot object is touched.
    sessions.boot(lease, "qa", "synthetic-boot", 1);
    const running = sessions.get(lease.id);

    if (!running) {
      throw new Error("Expected running reservation");
    }

    sessions.fetchOnce(running);
    const currentThread = randomUUID();
    const currentSnapshot = policySnapshot(lease.conversationId, currentThread);
    sessions.complete(running, {
      threadId: currentThread,
      snapshot: currentSnapshot,
      reply: "Synthetic completion",
    });
    expect(
      store.finishQaAttempt(taskId, lease.taskAttemptId, {
        outcome: "passed",
        summary: "Synthetic pass",
        blockingReason: null,
        checks: [],
        repositories: [],
        evidencePackage: {
          status: "complete",
          warnings: [],
          directory: "synthetic",
          report: "report.json",
          manifest: "manifest.json",
        },
      }).accepted,
    ).toBe(true);
    sessions.cleanup(running, "qa", "synthetic-boot");
    sessions.release(running, 2);
    expect(store.getTask(taskId)?.state).toBe("qa_passed");
    expect(store.acceptNotionTrigger(input, "In QA", "2026-10-01T11:00:00.000Z").outcome).toBe(
      "accepted",
    );
    describe.mockResolvedValue({ instanceId, state: "running" });
    publish.mockResolvedValue(3);

    expect((await coordinator.dispatchNext()).type).toBe("started");
    const nextId = sessions.slot("qa")?.qaSessionLeaseId;
    expect(nextId && sessions.get(nextId)).toMatchObject({
      conversationId: lease.conversationId,
      sourceRef: lease.sourceRef,
      configSnapshot: configured,
      expectedVersion: 1,
      expectedThreadId: currentThread,
      expectedSnapshotJson: JSON.stringify(currentSnapshot),
    });
    expect(sessions.binding(lease.conversationId)).toEqual(currentBinding);
    expect(sessions.binding(legacyId)).toEqual(legacyBinding);
    expect(sessions.conversations.get(legacyId)).toEqual(legacySession);
    expect(restore).not.toHaveBeenCalled();
  } finally {
    vi.restoreAllMocks();
    control.destroy();
    mailbox.destroy();
    database.$client.close();
    await rm(root, { recursive: true, force: true });
  }
});

// Failure inventory for the shared slot line: a Slack turn must not take the slot
// ahead of older queued Notion QA, Notion dispatch must not take it ahead of an
// older waiting Slack turn, a busy slot must defer rather than quarantine, and an
// admitted turn must leave the line so its own requested QA run can dispatch.
test("Slack QA turns and Notion QA take the slot in one first-come line", async () => {
  const root = await mkdtemp(join(tmpdir(), "factory-qa-line-"));
  const database = openFactoryDatabase(join(root, "factory.sqlite"));
  let clock = "2026-10-01T10:00:00.000Z";
  const store = new TaskStore(database, randomUUID, () => clock);
  const sessions = new QaSessionStore(database);
  const threads = new SlackThreadStore(database);
  const instanceId = "i-12345678";
  const control = new Ec2WorkerControlPlane(instanceId, { region: "us-east-1" });
  const mailbox = new WorkerBootstrapMailbox({ region: "us-east-1" });
  const objects = new S3SessionStore("synthetic-bucket", "us-east-1");

  const describe = vi.spyOn(control, "describeInstance").mockResolvedValue({
    instanceId,
    state: "stopped",
  });

  vi.spyOn(control, "startInstance").mockResolvedValue({ instanceId });
  const publish = vi.spyOn(mailbox, "publishWarm").mockResolvedValue(1);
  vi.spyOn(mailbox, "observeWarm").mockResolvedValue({ inactive: true, version: 2 });
  let ready = 0;

  // The production resume path: the slot owner decides, the router resumes.
  const router: SlackThreadRouter = new SlackThreadRouter({
    store: threads,
    selectAgent: unexpected,
    executeTurn: async (turn) => {
      const started = await coordinator.start("qa", turn.messages[0]?.text ?? "", turn.sourceRef);

      return { sessionRef: started.conversationId, reply: started.reply };
    },
    postReply: unexpected,
    resumable: (binding) => coordinator.admitsWaitingTurn(binding.id),
  });

  const coordinator: WarmQaCoordinator = new WarmQaCoordinator({
    database,
    store,
    objects,
    bucket: "synthetic-bucket",
    region: "us-east-1",
    workerId: "qa",
    instanceId,
    keyArn: "synthetic-key",
    origin: "https://qa.invalid",
    control,
    mailbox,
    agentConfigRoot: fileURLToPath(new URL("../../agents/", import.meta.url)),
    turns: {
      line: () => router.qaLine(),
      ready: () => {
        ready += 1;
        router.wake();
      },
    },
  });

  const notion = (page: string) => {
    const triggered = store.acceptNotionTrigger(
      {
        source: "notion",
        sourceId: page,
        title: `Synthetic ${page}`,
        description: "Synthetic line ordering",
        taskTypes: [],
      },
      "In QA",
      clock,
    );

    if (triggered.outcome !== "accepted") {
      throw new Error("Expected QA trigger");
    }

    return triggered.task.id;
  };

  const mention = {
    workspaceId: "W",
    channelId: "C",
    threadTs: "100.000001",
    ts: "100.000001",
    userId: "U",
    text: "Is checkout ready?",
    eventId: "E1",
    initialMention: true,
  };

  try {
    const older = notion("older-page");
    threads.admit(mention);
    const first = threads.claim(mention);

    if (!first) {
      throw new Error("Expected a Slack claim");
    }

    threads.selected(first, "qa");
    threads.wait(first, "2026-10-01T10:01:00.000Z");
    const source = threads.get(mention)?.id ?? "";
    router.start();
    expect(router.qaLine()).toEqual([{ sourceRef: source, since: "2026-10-01T10:01:00.000Z" }]);

    // Older Notion QA goes first even though the slot is free.
    await expect(coordinator.start("qa", mention.text, source)).rejects.toBeInstanceOf(
      TurnDeferredError,
    );
    expect(coordinator.admitsWaitingTurn(source)).toBe(false);
    expect(publish).not.toHaveBeenCalled();
    expect((await coordinator.dispatchNext()).type).toBe("started");
    const leaseId = sessions.slot("qa")?.qaSessionLeaseId;
    const lease = leaseId ? sessions.get(leaseId) : null;

    if (!lease?.taskAttemptId) {
      throw new Error("Expected the older Notion reservation");
    }

    expect(lease.kind).toBe("structured-qa");

    // A busy slot defers the turn; it is not a fault and quarantines nothing.
    await expect(coordinator.start("qa", mention.text, source)).rejects.toBeInstanceOf(
      TurnDeferredError,
    );
    expect(sessions.slot("qa")?.state).toBe("starting");

    finishStructuredRun(sessions, store, lease, older, 1);
    describe.mockResolvedValue({ instanceId, state: "running" });

    // Newer Notion QA waits behind the older Slack turn, which the router resumes.
    clock = "2026-10-01T10:02:00.000Z";
    const newer = notion("newer-page");
    expect(coordinator.admitsWaitingTurn(source)).toBe(true);
    // Observe the thread right after admission; failing the publication then
    // settles the turn deterministically.
    let atAdmission: unknown;
    publish.mockImplementationOnce(async () => {
      atAdmission = threads.get(mention);
      throw new Error("Synthetic publication failure");
    });
    expect(await coordinator.dispatchNext()).toEqual({ type: "paused" });
    expect(ready).toBe(1);
    await expect(router.drain()).rejects.toThrow("QA invocation is blocked");
    expect(publish).toHaveBeenCalledTimes(2);
    const admitted = sessions.get(sessions.slot("qa")?.qaSessionLeaseId ?? "");
    expect(admitted).toMatchObject({ kind: "conversation", sourceRef: source });
    expect(store.getQueuedEntries().map(({ taskId }) => taskId)).toEqual([newer]);

    // Admission took the executing turn out of the line in the reservation
    // itself, so a QA run it requests is never held behind its own turn.
    expect(atAdmission).toMatchObject({ state: "executing", waitingSince: null });
    expect(router.qaLine()).toEqual([]);
  } finally {
    router.stop();
    vi.restoreAllMocks();
    control.destroy();
    mailbox.destroy();
    database.$client.close();
    await rm(root, { recursive: true, force: true });
  }
});

// A conversation that asked for a QA run records the run's result right after it.
// Sending that recording to the back of the line would make it fail, because the
// turn cannot be retried once QA has run.
test("a QA conversation records its requested run's result ahead of waiting work", async () => {
  const root = await mkdtemp(join(tmpdir(), "factory-qa-recording-"));
  const database = openFactoryDatabase(join(root, "factory.sqlite"));
  let clock = "2026-10-01T10:00:00.000Z";
  const store = new TaskStore(database, randomUUID, () => clock);
  const sessions = new QaSessionStore(database);
  const threads = new SlackThreadStore(database);
  const instanceId = "i-12345678";
  const control = new Ec2WorkerControlPlane(instanceId, { region: "us-east-1" });
  const mailbox = new WorkerBootstrapMailbox({ region: "us-east-1" });
  const objects = new S3SessionStore("synthetic-bucket", "us-east-1");
  const agentConfigRoot = fileURLToPath(new URL("../../agents/", import.meta.url));
  const configured = JSON.stringify(await loadAgentConfig("qa", agentConfigRoot));

  const describe = vi.spyOn(control, "describeInstance").mockResolvedValue({
    instanceId,
    state: "stopped",
  });

  vi.spyOn(control, "startInstance").mockResolvedValue({ instanceId });
  const publish = vi.spyOn(mailbox, "publishWarm").mockResolvedValue(1);
  vi.spyOn(mailbox, "observeWarm").mockResolvedValue({ inactive: true, version: 2 });
  vi.spyOn(objects, "restore").mockRejectedValue(new Error("Unexpected restore"));

  const router = new SlackThreadRouter({
    store: threads,
    selectAgent: unexpected,
    executeTurn: unexpected,
    postReply: unexpected,
    resumable: () => false,
  });

  const coordinator = new WarmQaCoordinator({
    database,
    store,
    objects,
    bucket: "synthetic-bucket",
    region: "us-east-1",
    workerId: "qa",
    instanceId,
    keyArn: "synthetic-key",
    origin: "https://qa.invalid",
    control,
    mailbox,
    agentConfigRoot,
    turns: { line: () => router.qaLine(), ready: () => undefined },
  });

  try {
    // The requesting Slack turn owns a saved QA conversation and is executing.
    const requester = slackMention("100.000001", "E1");
    threads.admit(requester);
    const executing = threads.claim(requester);

    if (!executing) {
      throw new Error("Expected a Slack claim");
    }

    threads.selected(executing, "qa");
    const source = threads.get(requester)?.id ?? "";
    const conversationId = randomUUID();
    const nativeThread = randomUUID();
    database
      .insert(qaSessionBindings)
      .values({ conversationId, sourceRef: source, configSnapshot: configured, agentName: "qa" })
      .run();
    sessions.conversations.create(
      conversationId,
      "qa",
      nativeThread,
      configured,
      policySnapshot(conversationId, nativeThread),
    );

    // Its requested run takes the slot and finishes.
    const task = new QaTurnWorkflow(store).admitConversation(conversationId, {
      source: "agent",
      sourceId: conversationId,
      title: "Checkout checks",
      description: "Run the checkout checks",
      taskTypes: [],
    });

    expect((await coordinator.dispatchNext()).type).toBe("started");
    const run = sessions.get(sessions.slot("qa")?.qaSessionLeaseId ?? "");

    if (!run) {
      throw new Error("Expected the requested run");
    }

    expect(run).toMatchObject({ kind: "structured-qa", conversationId });
    finishStructuredRun(sessions, store, run, task.sessionRef, 1);
    describe.mockResolvedValue({ instanceId, state: "running" });

    // Older work now waits for the slot: another Slack turn and a Notion run.
    const other = slackMention("200.000001", "E2");
    threads.admit(other);
    const parked = threads.claim(other);

    if (!parked) {
      throw new Error("Expected a Slack claim");
    }

    threads.selected(parked, "qa");
    threads.wait(parked, "2026-10-01T09:00:00.000Z");
    router.start();
    store.acceptNotionTrigger(
      {
        source: "notion",
        sourceId: "waiting-page",
        title: "Waiting page",
        description: "Queued behind the recording",
        taskTypes: [],
      },
      "In QA",
      clock,
    );
    expect(router.qaLine()).toHaveLength(1);

    // The recording reserves the slot (its publication then fails) instead of deferring.
    publish.mockRejectedValueOnce(new Error("Synthetic publication failure"));
    clock = "2026-10-01T10:05:00.000Z";
    await expect(
      coordinator.continue(conversationId, "Coordinator result for the QA run", "qa", source),
    ).rejects.toThrow("QA invocation is blocked");
    expect(sessions.get(sessions.slot("qa")?.qaSessionLeaseId ?? "")).toMatchObject({
      kind: "conversation",
      conversationId,
    });
  } finally {
    router.stop();
    vi.restoreAllMocks();
    control.destroy();
    mailbox.destroy();
    database.$client.close();
    await rm(root, { recursive: true, force: true });
  }
});

test.each(["publication failure", "blocked HTTP action"])(
  "%s settles callers and fences work without feeding runner wakes on reconciliation",
  async (scenario) => {
    const root = await mkdtemp(join(tmpdir(), "factory-warm-qa-quarantine-"));
    const database = openFactoryDatabase(join(root, "factory.sqlite"));
    const store = new TaskStore(database);
    const sessions = new QaSessionStore(database);
    const instanceId = "i-12345678";
    const control = new Ec2WorkerControlPlane(instanceId, { region: "us-east-1" });
    const mailbox = new WorkerBootstrapMailbox({ region: "us-east-1" });
    const objects = new S3SessionStore("synthetic-bucket", "us-east-1");

    const describe = vi.spyOn(control, "describeInstance").mockResolvedValue({
      instanceId,
      state: "stopped",
    });

    const start = vi
      .spyOn(control, "startInstance")
      .mockRejectedValue(new Error("Unexpected Start"));

    const stop = vi.spyOn(control, "stopInstance").mockRejectedValue(new Error("Unexpected Stop"));
    const clear = vi.spyOn(mailbox, "clear").mockRejectedValue(new Error("Unexpected clear"));

    if (scenario === "blocked HTTP action") {
      start.mockResolvedValue({ instanceId });
    }

    const observe = vi
      .spyOn(mailbox, "observeWarm")
      .mockRejectedValue(new Error("Unexpected observation"));

    const restore = vi.spyOn(objects, "restore").mockRejectedValue(new Error("Unexpected restore"));
    let published: { leaseId: string; bearerToken: string } | undefined;

    const publish = vi
      .spyOn(mailbox, "publishWarm")
      .mockImplementation(async (_workerId, invocation) => {
        published = invocation;

        if (scenario === "blocked HTTP action") {
          return 1;
        }

        throw new Error("Synthetic uncertain mailbox publication");
      });

    const errors: unknown[] = [];
    let notifications = 0;
    let launching = scenario === "blocked HTTP action";
    let launched!: () => void;

    const launchReady = new Promise<void>((resolve) => {
      launched = resolve;
    });

    const coordinator = new WarmQaCoordinator({
      database,
      store,
      objects,
      bucket: "synthetic-bucket",
      region: "us-east-1",
      workerId: "qa",
      instanceId,
      keyArn: "synthetic-key",
      origin: "https://qa.invalid",
      control,
      mailbox,
      agentConfigRoot: fileURLToPath(new URL("../../agents/", import.meta.url)),
      stateChanged: () => {
        if (launching) {
          launched();

          return;
        }

        notifications += 1;

        // Bound the real wake/reconcile feedback loop even on defective code.
        if (notifications >= 5) {
          runner.stop();
        } else {
          runner.wake();
        }
      },
    });

    const reconcile = vi.spyOn(coordinator, "reconcile");

    // Use the production admission gate so cycles have no file/provider I/O:
    // the runner still delegates reconciliation to the real coordinator.
    const runner = new CoordinatorRunner(
      store,
      {
        reconcile: () => coordinator.reconcile(),
        dispatchNext: () => coordinator.dispatchNext(() => false),
      },
      undefined,
      (error) => errors.push(error),
    );

    const server = createServer((request, response) => {
      void coordinator.handle(request, response, request.url ?? "/").catch((error) => {
        errors.push(error);
        response.destroy();
      });
    });

    const png = Buffer.concat([Buffer.from("\x89PNG\r\n\x1a\n", "latin1"), Buffer.from("qa")]);

    try {
      // An unverified image fails before any lease, publication or Start.
      await expect(
        coordinator.start("qa", "Synthetic conversation", undefined, [
          { name: "fake.png", bytes: Buffer.from("text") },
        ]),
      ).rejects.toThrow("QA conversation image is invalid");

      const settlement = coordinator
        .start("qa", "Synthetic conversation", undefined, [{ name: "screen.png", bytes: png }])
        .then(
          () => null,
          (error: Error) => error,
        );

      const statuses: number[] = [];
      const delivered: string[] = [];

      if (scenario === "blocked HTTP action") {
        await launchReady;
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const address = v.parse(v.object({ port: v.number() }), server.address());

        if (!published) {
          throw new Error("No published invocation");
        }

        // Boot as the worker does before fetching, then fetch exactly once.
        // Images travel only in the fetched work, never in the saved lease.
        const boot = await fetch(
          `http://127.0.0.1:${address.port}/qa-sessions/${published.leaseId}/boot`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${published.bearerToken}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ workerId: "qa", bootId: "boot-1", bootstrapVersion: 1 }),
          },
        );

        statuses.push(boot.status);

        const work = await fetch(
          `http://127.0.0.1:${address.port}/qa-sessions/${published.leaseId}/work`,
          { headers: { authorization: `Bearer ${published.bearerToken}` } },
        );

        delivered.push(await work.text(), JSON.stringify(sessions.get(published.leaseId)));
        // Boot and delivery notifications belong to the launch, not to quarantine.
        launching = false;

        const response = await fetch(
          `http://127.0.0.1:${address.port}/qa-sessions/${published.leaseId}/blocked`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${published.bearerToken}`,
              "content-type": "application/json",
            },
            body: "{}",
          },
        );

        statuses.push(response.status);
      }

      expect(statuses).toEqual(scenario === "blocked HTTP action" ? [204, 204] : []);
      // The fetched work carries the image; the saved lease never does.
      const image = JSON.stringify({ name: "screen.png", data: png.toString("base64") });
      expect(delivered.length).toBe(scenario === "blocked HTTP action" ? 2 : 0);
      expect(delivered.slice(0, 1).every((body) => body.includes(image))).toBe(true);
      expect(
        delivered.some((body, index) => index > 0 && body.includes(png.toString("base64"))),
      ).toBe(false);
      await expect(settlement).resolves.toEqual(
        new Error("QA invocation is blocked and needs operator recovery"),
      );
      // Drain the already-requested microtask-only runner cycles, not a timer
      // or retry. The notification guard guarantees this turn is reachable.
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(notifications, "quarantine must notify once, not regenerate runner wakes").toBe(1);
      expect(reconcile).toHaveBeenCalledTimes(1);
      expect(errors).toEqual([]);

      if (!published) {
        throw new Error("No invocation was reserved and published");
      }

      const lease = sessions.get(published.leaseId);
      expect(lease).toMatchObject({ status: "blocked", workerId: "qa" });
      expect(sessions.slot("qa")).toMatchObject({
        state: "quarantined",
        qaSessionLeaseId: published.leaseId,
        generation: lease?.generation,
        instanceId,
      });
      expect(sessions.authenticate(published.leaseId, published.bearerToken)).toBeNull();
      const heldSlot = sessions.slot("qa");
      const heldLease = sessions.get(published.leaseId);

      // An unverified mailbox keeps the stopped slot held across reconciliations.
      await coordinator.reconcile();
      await coordinator.reconcile();
      expect(notifications).toBe(1);
      expect(sessions.slot("qa")).toEqual(heldSlot);
      expect(sessions.get(published.leaseId)).toEqual(heldLease);
      // A quarantined slot is a fault for an operator, not a busy slot to wait for.
      const refused = coordinator.start("qa", "Do not replay");
      await expect(refused).rejects.toThrow(
        "Warm QA slot is quarantined or its physical state is unverified",
      );
      await expect(refused).rejects.not.toBeInstanceOf(TurnDeferredError);
      expect(await coordinator.dispatchNext()).toEqual({ type: "paused" });
      expect(publish).toHaveBeenCalledTimes(1);
      expect(start).toHaveBeenCalledTimes(scenario === "blocked HTTP action" ? 1 : 0);

      for (const call of [stop, clear, restore]) {
        expect(call).not.toHaveBeenCalled();
      }

      // A running host left by the failed invocation is stopped exactly once.
      describe.mockResolvedValue({ instanceId, state: "running" });
      stop.mockResolvedValue({ instanceId, state: "stopping" });
      await coordinator.reconcile();
      await coordinator.reconcile();
      expect(stop).toHaveBeenCalledTimes(1);
      expect(coordinator.activeWorkerCount()).toBe(1);
      expect(sessions.slot("qa")).toEqual(heldSlot);

      // A credential the slot does not own stays held, but a stopped host no
      // longer blocks deployments.
      describe.mockResolvedValue({ instanceId, state: "stopped" });
      observe.mockResolvedValue({ leaseId: randomUUID(), bearerToken: "foreign", version: 1 });
      await coordinator.reconcile();
      expect(sessions.slot("qa")).toEqual(heldSlot);
      expect(coordinator.activeWorkerCount()).toBe(0);
      expect(clear).not.toHaveBeenCalled();

      // Its own credential is cleared and verified, then the slot is released.
      observe
        .mockResolvedValueOnce({ ...published, version: 1 })
        .mockResolvedValueOnce({ inactive: true, version: 2 });
      clear.mockResolvedValue(2);
      await coordinator.reconcile();
      expect(clear).toHaveBeenCalledTimes(1);
      expect(sessions.slot("qa")).toMatchObject({
        state: "stopped",
        qaSessionLeaseId: null,
        bootstrapVersion: null,
        clearedVersion: 2,
      });
      expect(sessions.get(published.leaseId)).toMatchObject({ status: "completed" });
      expect(coordinator.activeWorkerCount()).toBe(0);
      expect(notifications).toBe(2);
      expect(errors).toEqual([]);
      expect(restore).not.toHaveBeenCalled();
    } finally {
      runner.stop();

      if (server.listening) {
        await new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        );
      }

      vi.restoreAllMocks();
      control.destroy();
      mailbox.destroy();
      database.$client.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);

test.each(["finished", "still running"] as const)(
  "a failed structured QA invocation releases its stopped worker when its attempt is %s",
  async (attemptState) => {
    const root = await mkdtemp(join(tmpdir(), "factory-warm-qa-release-"));
    const database = openFactoryDatabase(join(root, "factory.sqlite"));
    const store = new TaskStore(database);
    const sessions = new QaSessionStore(database);
    const instanceId = "i-12345678";
    const control = new Ec2WorkerControlPlane(instanceId, { region: "us-east-1" });
    const mailbox = new WorkerBootstrapMailbox({ region: "us-east-1" });
    const objects = new S3SessionStore("synthetic-bucket", "us-east-1");
    const agentConfigRoot = fileURLToPath(new URL("../../agents/", import.meta.url));

    const input = {
      source: "notion" as const,
      sourceId: "synthetic-release-page",
      title: "Synthetic timed-out QA",
      description: "Task-driven QA",
      taskTypes: [],
    };

    const describe = vi.spyOn(control, "describeInstance").mockResolvedValue({
      instanceId,
      state: "stopped",
    });

    vi.spyOn(control, "startInstance").mockResolvedValue({ instanceId });

    const stop = vi
      .spyOn(control, "stopInstance")
      .mockResolvedValue({ instanceId, state: "stopping" });

    let published: { leaseId: string; bearerToken: string } | undefined;

    vi.spyOn(mailbox, "publishWarm").mockImplementation(async (_workerId, invocation) => {
      published = invocation;

      return 1;
    });

    const observe = vi.spyOn(mailbox, "observeWarm");
    const clear = vi.spyOn(mailbox, "clear").mockResolvedValue(2);

    const coordinator = new WarmQaCoordinator({
      database,
      store,
      objects,
      bucket: "synthetic-bucket",
      region: "us-east-1",
      workerId: "qa",
      instanceId,
      keyArn: "synthetic-key",
      origin: "https://qa.invalid",
      control,
      mailbox,
      agentConfigRoot,
    });

    const server = createServer((request, response) => {
      void coordinator.handle(request, response, request.url ?? "/");
    });

    try {
      const triggered = store.acceptNotionTrigger(input, "In QA", "2026-10-01T10:00:00.000Z");

      if (triggered.outcome !== "accepted") {
        throw new Error("Expected QA trigger");
      }

      const taskId = triggered.task.id;
      expect((await coordinator.dispatchNext()).type).toBe("started");
      const lease = published && sessions.get(published.leaseId);

      if (!published || !lease?.taskAttemptId) {
        throw new Error("Expected a published structured invocation");
      }

      sessions.boot(lease, "qa", "synthetic-boot", 1);
      const running = sessions.get(lease.id);

      if (!running) {
        throw new Error("Expected running invocation");
      }

      sessions.fetchOnce(running);

      // The worker delivers its timed-out report before posting /blocked.
      const finished =
        attemptState === "finished" &&
        store.finishQaAttempt(taskId, lease.taskAttemptId, {
          outcome: "blocked",
          summary: "The QA agent invocation timed out.",
          blockingReason: "The QA agent invocation timed out.",
          checks: [],
          repositories: [],
          evidencePackage: {
            status: "complete",
            warnings: [],
            directory: "synthetic",
            report: "report.json",
            manifest: "manifest.json",
          },
        }).accepted;

      expect(finished).toBe(attemptState === "finished");

      // The worker reports its failed invocation, then exits; its host keeps running.
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = v.parse(v.object({ port: v.number() }), server.address());

      const blocked = await fetch(
        `http://127.0.0.1:${address.port}/qa-sessions/${published.leaseId}/blocked`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${published.bearerToken}`,
            "content-type": "application/json",
          },
          body: "{}",
        },
      );

      expect(blocked.status).toBe(204);
      expect(sessions.slot("qa")).toMatchObject({ state: "quarantined" });

      // The worker reported its failure and exited, so even a still-running
      // attempt can never deliver: stop the abandoned host exactly once.
      describe.mockResolvedValue({ instanceId, state: "running" });

      await coordinator.reconcile();
      await coordinator.reconcile();

      expect(stop).toHaveBeenCalledTimes(1);

      describe.mockResolvedValue({ instanceId, state: "stopped" });
      observe
        .mockResolvedValueOnce({ ...published, version: 1 })
        .mockResolvedValueOnce({ inactive: true, version: 2 });
      await coordinator.reconcile();

      expect(clear).toHaveBeenCalledTimes(1);
      expect(sessions.slot("qa")).toMatchObject({
        state: "stopped",
        qaSessionLeaseId: null,
        clearedVersion: 2,
      });
      expect(sessions.get(lease.id)).toMatchObject({ status: "completed" });
      expect(sessions.attemptStatus(lease.taskAttemptId)?.status).toBe("blocked");
      expect(store.getTask(taskId)?.state).toBe("blocked");
      expect(coordinator.activeWorkerCount()).toBe(0);

      // The released slot takes the task's next QA run on a fresh boot.
      expect(store.acceptNotionTrigger(input, "In QA", "2026-10-01T11:00:00.000Z").outcome).toBe(
        "accepted",
      );
      observe.mockResolvedValue({ inactive: true, version: 2 });
      expect((await coordinator.dispatchNext()).type).toBe("started");
    } finally {
      if (server.listening) {
        await new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        );
      }

      vi.restoreAllMocks();
      control.destroy();
      mailbox.destroy();
      database.$client.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);
