import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { digestAttemptCredential } from "../attempt-credential.ts";
import { openFactoryDatabase, type FactoryDatabase } from "../persistence/database.ts";
import { TaskStore } from "../persistence/task-store.ts";
import type { TaskInput } from "../tasks/task-input.ts";
import type { Complexity } from "../task.ts";
import type { QaReport } from "../worker/qa-report.ts";
import {
  failActiveAttemptOnWorkerExit,
  LocalDispatcher,
  type LaunchRequest,
  type WorkerAuthorization,
  type WorkerHandle,
  type WorkerLauncher,
} from "./local-dispatcher.ts";

const NOW = "2026-04-20T10:00:00.000Z";

describe("LocalDispatcher", () => {
  it("reports an empty queue without launching a worker", async () => {
    await withFixture([], async ({ qaLauncher, softwareLauncher, store }) => {
      const dispatcher = new LocalDispatcher(
        store,
        softwareLauncher,
        qaLauncher,
        createIdSequence([]),
      );

      await expect(dispatcher.dispatchNext()).resolves.toEqual({ type: "queue_empty" });
      expect(softwareLauncher.requests).toEqual([]);
      expect(qaLauncher.requests).toEqual([]);
    });
  });

  it("launches software work and records its running attempt", async () => {
    await withFixture(
      ["software-queue-1", "claim-1"],
      async ({ database, qaLauncher, softwareLauncher, store }) => {
        store.createTask("task-1", taskInput("M"));

        const dispatcher = new LocalDispatcher(
          store,
          softwareLauncher,
          qaLauncher,
          createIdSequence(["software-attempt-1"]),
          () => "software-token",
        );

        const result = await dispatcher.dispatchNext();

        expect(result).toMatchObject({
          type: "started",
          attemptId: "software-attempt-1",
          claim: {
            id: "software-queue-1",
            taskId: "task-1",
            workType: "software",
          },
          task: {
            version: 3,
            state: "implementing",
          },
        });
        expect(softwareLauncher.requests).toMatchObject([
          {
            attemptId: "software-attempt-1",
            claim: { id: "software-queue-1", workType: "software" },
          },
        ]);
        expect(qaLauncher.requests).toEqual([]);
        expect(softwareLauncher.authorizations).toEqual([{ bearerToken: "software-token" }]);
        expect(store.getAttempts("task-1")).toMatchObject([
          {
            id: "software-attempt-1",
            status: "running",
            workType: "software",
          },
        ]);
        expect(store.getAttempts("task-1")[0]).not.toHaveProperty("credentialDigest");
        expect(
          database.$client
            .prepare<[string], { credential_digest: string }>(
              "SELECT credential_digest FROM attempts WHERE id = ?",
            )
            .get("software-attempt-1"),
        ).toEqual({
          credential_digest: digestAttemptCredential("software-token"),
        });
        expect(database.$client.serialize().includes("software-token")).toBe(false);
      },
    );
  });

  it("fails an attempt when its worker exits before delivering a result", async () => {
    await withFixture(
      ["software-queue-1", "claim-1"],
      async ({ qaLauncher, softwareLauncher, store }) => {
        store.createTask("task-1", taskInput("S"));

        const dispatcher = new LocalDispatcher(
          store,
          softwareLauncher,
          qaLauncher,
          createIdSequence(["software-attempt-1"]),
        );

        await dispatcher.dispatchNext();
        const request = softwareLauncher.requests[0];

        if (!request) {
          throw new Error("Expected a software launch request");
        }

        expect(failActiveAttemptOnWorkerExit(store, request)).toBe(true);
        expect(store.getTask("task-1")?.state).toBe("blocked");
        expect(store.getAttempts("task-1")).toMatchObject([
          { id: "software-attempt-1", status: "failed" },
        ]);
        expect(failActiveAttemptOnWorkerExit(store, request)).toBe(false);
      },
    );
  });

  it("routes QA work to the QA launcher", async () => {
    await withFixture(
      ["software-queue-1", "software-claim-1", "qa-queue-1", "qa-claim-1"],
      async ({ qaLauncher, softwareLauncher, store }) => {
        const input = { ...taskInput("M"), source: "notion" as const, sourceId: "page-1" };
        store.createTask("task-1", input);
        const softwareClaim = expectClaim(store.claimNext());
        expectStarted(
          store.startClaim(
            softwareClaim.id,
            softwareClaim.claimId,
            "software-attempt-1",
            softwareClaim.taskVersion,
            "0000000000000000000000000000000000000000000000000000000000000000",
          ),
        );
        expectStarted(
          store.handleEvent("task-1", 3, {
            type: "software.prepped",
            attemptId: "software-attempt-1",
          }),
        );
        expect(store.acceptNotionTrigger(input, "Prepped", NOW).outcome).toBe("accepted");

        const dispatcher = new LocalDispatcher(
          store,
          softwareLauncher,
          qaLauncher,
          createIdSequence(["qa-attempt-1"]),
        );

        const result = await dispatcher.dispatchNext();

        expect(result).toMatchObject({
          type: "started",
          attemptId: "qa-attempt-1",
          claim: { id: "qa-queue-1", workType: "qa" },
          task: {
            version: 6,
            state: "in_qa",
          },
        });
        expect(softwareLauncher.requests).toEqual([]);
        expect(qaLauncher.requests).toMatchObject([
          {
            attemptId: "qa-attempt-1",
            claim: { id: "qa-queue-1", workType: "qa" },
          },
        ]);
      },
    );
  });

  it("passes the latest QA report to automatic software repair", async () => {
    await withFixture(
      [
        "software-queue-1",
        "software-claim-1",
        "qa-queue-1",
        "qa-claim-1",
        "repair-queue-1",
        "repair-claim-1",
      ],
      async ({ qaLauncher, softwareLauncher, store }) => {
        const input = { ...taskInput("S"), source: "notion" as const, sourceId: "page-1" };
        store.createTask("task-1", input);
        const softwareClaim = expectClaim(store.claimNext());

        expectStarted(
          store.startClaim(
            softwareClaim.id,
            softwareClaim.claimId,
            "software-attempt-1",
            softwareClaim.taskVersion,
            "0".repeat(64),
          ),
        );
        expectStarted(
          store.handleEvent("task-1", 3, {
            type: "software.prepped",
            attemptId: "software-attempt-1",
          }),
        );
        expect(store.acceptNotionTrigger(input, "Prepped", NOW).outcome).toBe("accepted");

        const qaClaim = expectClaim(store.claimNext());

        expectStarted(
          store.startClaim(
            qaClaim.id,
            qaClaim.claimId,
            "qa-attempt-1",
            qaClaim.taskVersion,
            "0".repeat(64),
          ),
        );
        expect(store.finishQaAttempt("task-1", "qa-attempt-1", failedQaReport()).accepted).toBe(
          true,
        );

        const dispatcher = new LocalDispatcher(
          store,
          softwareLauncher,
          qaLauncher,
          createIdSequence(["software-attempt-2"]),
        );

        await dispatcher.dispatchNext();

        expect(softwareLauncher.requests).toMatchObject([
          {
            attemptId: "software-attempt-2",
            qaReport: {
              outcome: "failed",
              summary: "Add to Board failed.",
            },
          },
        ]);
      },
    );
  });

  it("releases the queue claim when worker launch fails", async () => {
    await withFixture(
      ["software-queue-1", "claim-1"],
      async ({ qaLauncher, softwareLauncher, store }) => {
        store.createTask("task-1", taskInput("S"));
        const launchFailure = new Error("launch failed");
        softwareLauncher.failure = launchFailure;

        const dispatcher = new LocalDispatcher(
          store,
          softwareLauncher,
          qaLauncher,
          createIdSequence(["software-attempt-1"]),
        );

        await expect(dispatcher.dispatchNext()).rejects.toBe(launchFailure);
        expect(store.getQueuedEntries()).toMatchObject([
          {
            id: "software-queue-1",
            status: "queued",
            claimId: null,
            claimedAt: null,
          },
        ]);
        expect(store.getAttempts("task-1")).toEqual([]);
      },
    );
  });

  it("reports when a failed launch cannot release its claim", async () => {
    await withFixture(
      ["software-queue-1", "claim-1"],
      async ({ qaLauncher, softwareLauncher, store }) => {
        store.createTask("task-1", taskInput("S"));
        const launchFailure = new Error("launch failed");
        softwareLauncher.beforeFailure = (request) => {
          store.releaseClaim(request.claim.id, request.claim.claimId);
        };

        softwareLauncher.failure = launchFailure;

        const dispatcher = new LocalDispatcher(
          store,
          softwareLauncher,
          qaLauncher,
          createIdSequence(["software-attempt-1"]),
        );

        await expect(dispatcher.dispatchNext()).rejects.toMatchObject({
          message: "Worker launch failed and its queue claim could not be released",
          cause: launchFailure,
        });
      },
    );
  });

  it("does not hide a failure to record the started worker", async () => {
    await withFixture(
      ["software-queue-1", "claim-1"],
      async ({ qaLauncher, softwareLauncher, store }) => {
        store.createTask("task-1", taskInput("S"));
        softwareLauncher.afterLaunch = (request) => {
          store.releaseClaim(request.claim.id, request.claim.claimId);
        };

        const dispatcher = new LocalDispatcher(
          store,
          softwareLauncher,
          qaLauncher,
          createIdSequence(["software-attempt-1"]),
        );

        await expect(dispatcher.dispatchNext()).rejects.toThrow(
          "Started worker could not be recorded: queue_claim_mismatch",
        );
        expect(softwareLauncher.abortCount).toBe(1);
      },
    );
  });

  it("records a worker start failure after the attempt was created", async () => {
    await withFixture(
      ["software-queue-1", "claim-1"],
      async ({ qaLauncher, softwareLauncher, store }) => {
        store.createTask("task-1", taskInput("S"));
        const startFailure = new Error("could not send task to worker");
        softwareLauncher.startFailure = startFailure;

        const dispatcher = new LocalDispatcher(
          store,
          softwareLauncher,
          qaLauncher,
          createIdSequence(["software-attempt-1"]),
        );

        await expect(dispatcher.dispatchNext()).rejects.toBe(startFailure);
        expect(softwareLauncher.abortCount).toBe(1);
        expect(store.getTask("task-1")).toMatchObject({
          state: "blocked",
          activeAttempt: null,
        });
        expect(store.getAttempts("task-1")).toMatchObject([
          { id: "software-attempt-1", status: "failed" },
        ]);
      },
    );
  });

  it("does not dispatch an entry already claimed elsewhere", async () => {
    await withFixture(
      ["software-queue-1", "claim-1"],
      async ({ qaLauncher, softwareLauncher, store }) => {
        store.createTask("task-1", taskInput("S"));
        expectClaim(store.claimNext());

        const dispatcher = new LocalDispatcher(
          store,
          softwareLauncher,
          qaLauncher,
          createIdSequence([]),
        );

        await expect(dispatcher.dispatchNext()).resolves.toEqual({ type: "queue_empty" });
        expect(softwareLauncher.requests).toEqual([]);
      },
    );
  });
});

type LaunchObserver = (request: LaunchRequest) => void;

class RecordingLauncher implements WorkerLauncher {
  readonly requests: LaunchRequest[] = [];
  readonly authorizations: WorkerAuthorization[] = [];
  abortCount = 0;
  failure: Error | null = null;
  startFailure: Error | null = null;
  beforeFailure: LaunchObserver | null = null;
  afterLaunch: LaunchObserver | null = null;

  async launch(request: LaunchRequest, authorization: WorkerAuthorization): Promise<WorkerHandle> {
    this.requests.push(request);
    this.authorizations.push(authorization);

    if (this.failure) {
      this.beforeFailure?.(request);
      throw this.failure;
    }

    this.afterLaunch?.(request);

    return {
      abort: () => {
        this.abortCount += 1;
      },
      start: async () => {
        if (this.startFailure) {
          throw this.startFailure;
        }
      },
    };
  }
}

interface Fixture {
  readonly database: FactoryDatabase;
  readonly qaLauncher: RecordingLauncher;
  readonly softwareLauncher: RecordingLauncher;
  readonly store: TaskStore;
}

async function withFixture(
  storeIds: readonly string[],
  run: (fixture: Fixture) => Promise<void>,
): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), "product-factory-dispatcher-test-"));
  const database = openFactoryDatabase(join(directory, "factory.sqlite"));

  const fixture = {
    database,
    qaLauncher: new RecordingLauncher(),
    softwareLauncher: new RecordingLauncher(),
    store: new TaskStore(database, createIdSequence(storeIds), () => NOW),
  };

  try {
    await run(fixture);
  } finally {
    database.$client.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

function createIdSequence(ids: readonly string[]): () => string {
  let index = 0;

  return () => {
    const id = ids[index];

    if (!id) {
      throw new Error("Test requested more IDs than provided");
    }

    index += 1;

    return id;
  };
}

function taskInput(complexity: Complexity): TaskInput {
  return {
    source: "cli",
    title: "Test task",
    description: "Test task description",
    complexity,
    taskTypes: [],
  };
}

function failedQaReport(): QaReport {
  return {
    outcome: "failed",
    summary: "Add to Board failed.",
    blockingReason: null,
    checks: [
      {
        checkId: "add-to-board",
        name: "Add preview to board",
        status: "failed",
        expected: "The selected file is added.",
        observed: "The request returned SOURCE_GROUP_NOT_FOUND.",
        evidence: [],
        startedAt: NOW,
        completedAt: NOW,
      },
    ],
    repositories: [],
    evidencePackage: { status: "unavailable", warnings: [] },
  };
}

function expectClaim(claim: ReturnType<TaskStore["claimNext"]>) {
  expect(claim).not.toBeNull();

  if (!claim) {
    throw new Error("Expected queued work to be claimed");
  }

  return claim;
}

function expectStarted(result: ReturnType<TaskStore["startClaim"]>): void {
  expect(result.accepted).toBe(true);

  if (!result.accepted) {
    throw new Error(`Expected worker start to be stored, received ${result.reason}`);
  }
}
