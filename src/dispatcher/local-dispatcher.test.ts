import type Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openWorkflowDatabase } from "../persistence/database.ts";
import { WorkflowStore } from "../persistence/workflow-store.ts";
import { LocalDispatcher, type LaunchRequest, type WorkerLauncher } from "./local-dispatcher.ts";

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
      async ({ qaLauncher, softwareLauncher, store }) => {
        store.receiveTask("task-1", "M");

        const dispatcher = new LocalDispatcher(
          store,
          softwareLauncher,
          qaLauncher,
          createIdSequence(["software-attempt-1"]),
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
          stored: {
            version: 3,
            workflow: { state: "implementing" },
          },
        });
        expect(softwareLauncher.requests).toMatchObject([
          {
            attemptId: "software-attempt-1",
            claim: { id: "software-queue-1", workType: "software" },
          },
        ]);
        expect(qaLauncher.requests).toEqual([]);
        expect(store.getAttempts("task-1")).toMatchObject([
          {
            id: "software-attempt-1",
            status: "running",
            workType: "software",
          },
        ]);
      },
    );
  });

  it("routes QA work to the QA launcher", async () => {
    await withFixture(
      ["software-queue-1", "software-claim-1", "qa-queue-1", "qa-claim-1"],
      async ({ qaLauncher, softwareLauncher, store }) => {
        store.receiveTask("task-1", "M");
        const softwareClaim = expectClaim(store.claimNext());
        expectStarted(
          store.startClaim(
            softwareClaim.id,
            softwareClaim.claimId,
            "software-attempt-1",
            softwareClaim.taskVersion,
          ),
        );
        expectStarted(
          store.handleEvent("task-1", 3, {
            type: "software.prepped",
            attemptId: "software-attempt-1",
          }),
        );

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
          stored: {
            version: 6,
            workflow: { state: "in_qa" },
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

  it("releases the queue claim when worker launch fails", async () => {
    await withFixture(
      ["software-queue-1", "claim-1"],
      async ({ qaLauncher, softwareLauncher, store }) => {
        store.receiveTask("task-1", "S");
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
        store.receiveTask("task-1", "S");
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
        store.receiveTask("task-1", "S");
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
      },
    );
  });

  it("does not dispatch an entry already claimed elsewhere", async () => {
    await withFixture(
      ["software-queue-1", "claim-1"],
      async ({ qaLauncher, softwareLauncher, store }) => {
        store.receiveTask("task-1", "S");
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
  failure: Error | null = null;
  beforeFailure: LaunchObserver | null = null;
  afterLaunch: LaunchObserver | null = null;

  async launch(request: LaunchRequest): Promise<void> {
    this.requests.push(request);

    if (this.failure) {
      this.beforeFailure?.(request);
      throw this.failure;
    }

    this.afterLaunch?.(request);
  }
}

interface Fixture {
  readonly database: Database.Database;
  readonly qaLauncher: RecordingLauncher;
  readonly softwareLauncher: RecordingLauncher;
  readonly store: WorkflowStore;
}

async function withFixture(
  storeIds: readonly string[],
  run: (fixture: Fixture) => Promise<void>,
): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), "product-factory-dispatcher-test-"));
  const database = openWorkflowDatabase(join(directory, "factory.sqlite"));

  const fixture = {
    database,
    qaLauncher: new RecordingLauncher(),
    softwareLauncher: new RecordingLauncher(),
    store: new WorkflowStore(database, createIdSequence(storeIds), () => NOW),
  };

  try {
    await run(fixture);
  } finally {
    database.close();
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

function expectClaim(claim: ReturnType<WorkflowStore["claimNext"]>) {
  expect(claim).not.toBeNull();

  if (!claim) {
    throw new Error("Expected queued work to be claimed");
  }

  return claim;
}

function expectStarted(result: ReturnType<WorkflowStore["startClaim"]>): void {
  expect(result.accepted).toBe(true);

  if (!result.accepted) {
    throw new Error(`Expected worker start to be stored, received ${result.reason}`);
  }
}
