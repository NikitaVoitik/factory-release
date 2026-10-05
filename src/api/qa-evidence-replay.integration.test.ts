import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { createCoordinatorServer } from "./coordinator-server.ts";
import { digestAttemptCredential } from "../attempt-credential.ts";
import { openFactoryDatabase } from "../persistence/database.ts";
import { qaReports } from "../persistence/schema.ts";
import { TaskStore } from "../persistence/task-store.ts";
import type { TaskInput } from "../tasks/task-input.ts";
import type { QaReport } from "../worker/qa-report.ts";

interface QaReplayReceipt {
  statuses: number[];
  evidenceReads: string[];
  reportsUnchanged: boolean;
}

// The evidence shortcut must recognize the callback's persisted attempt, not
// just the task's latest report. Authentication and result digests still decide
// whether that callback may be acknowledged. A passed callback's documented
// limitations must survive persistence and replay without blocking task progression.
test("an older exact QA callback with limitations survives an evidence outage after a newer report", async () => {
  const root = await mkdtemp(join(tmpdir(), "factory-qa-evidence-replay-"));
  const database = openFactoryDatabase(join(root, "factory.sqlite"));
  const store = new TaskStore(database);

  const receipt: QaReplayReceipt = {
    statuses: [],
    evidenceReads: [],
    reportsUnchanged: false,
  };

  let unavailable = false;
  let stateChanges = 0;

  const server = createCoordinatorServer(
    store,
    undefined,
    undefined,
    undefined,
    () => {
      stateChanges += 1;
    },
    {
      verify: async (_taskId, attemptId) => {
        receipt.evidenceReads.push(attemptId);

        if (unavailable) {
          throw new Error("Synthetic evidence outage");
        }

        return true;
      },
    },
  );

  const input: TaskInput = {
    source: "notion",
    sourceId: "synthetic-replay-page",
    title: "Synthetic QA replay",
    description: "No external services or user data",
    complexity: "S",
    taskTypes: [],
  };

  const token = "synthetic-replay-token";

  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();

    if (!address || !(address instanceof Object)) {
      throw new Error("Coordinator has no HTTP port");
    }

    const origin = `http://127.0.0.1:${address.port}`;
    const first = store.acceptNotionTrigger(input, "In QA", "2026-09-30T10:00:00.000Z");

    if (first.outcome !== "accepted") {
      throw new Error("Expected first QA trigger to be accepted");
    }

    const taskId = first.task.id;

    const start = (attemptId: string) => {
      const claim = store.claimNext();

      if (!claim || claim.workType !== "qa") {
        throw new Error("Expected a QA claim");
      }

      expect(
        store.startClaim(
          claim.id,
          claim.claimId,
          attemptId,
          claim.taskVersion,
          digestAttemptCredential(token),
        ).accepted,
      ).toBe(true);
    };

    const post = async (attemptId: string, report: QaReport, credential = token) => {
      const response = await fetch(`${origin}/tasks/${taskId}/qa-attempts/${attemptId}/passed`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${credential}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(report),
      });

      receipt.statuses.push(response.status);

      return response;
    };

    const reportA = reportFor(taskId, "attempt-a");
    const reportB = reportFor(taskId, "attempt-b");
    reportA.summary =
      "Synthetic QA passed with limitations: the scheduled transition is unverified.";
    reportA.checks.push({
      checkId: "scheduled-transition",
      name: "Scheduled entitlement transition",
      status: "blocked",
      expected: "The same key is denied after entitlement removal.",
      observed:
        "The synthetic billing environment schedules the transition for a future date and has no supported immediate transition control.",
      evidence: [],
      startedAt: "2026-09-30T10:00:01.000Z",
      completedAt: "2026-09-30T10:00:02.000Z",
    });
    start("attempt-a");
    expect((await post("attempt-a", reportA)).status).toBe(200);
    expect(store.getTask(taskId)?.state).toBe("qa_passed");
    expect(store.getLatestQaReport(taskId)?.report.checks).toEqual(reportA.checks);
    expect(store.getPendingNotionStatusUpdates()).toEqual([
      expect.objectContaining({ status: "QA Passed" }),
    ]);
    expect(store.acceptNotionTrigger(input, "In QA", "2026-09-30T11:00:00.000Z").outcome).toBe(
      "accepted",
    );
    start("attempt-b");
    expect((await post("attempt-b", reportB)).status).toBe(200);
    expect(store.getLatestQaReport(taskId)?.attemptId).toBe("attempt-b");
    expect(receipt.evidenceReads).toEqual(["attempt-a", "attempt-b"]);

    const persisted = database.select().from(qaReports).all();
    const task = store.getTask(taskId);
    const updates = store.getPendingNotionStatusUpdates();
    unavailable = true;

    expect((await post("attempt-a", reportA, "synthetic-wrong-token")).status).toBe(401);
    expect(receipt.evidenceReads).toEqual(["attempt-a", "attempt-b"]);
    const replay = await post("attempt-a", reportA);
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual({ task });
    expect(receipt.evidenceReads).toEqual(["attempt-a", "attempt-b"]);

    const changed = { ...reportA, summary: "Changed callback, not an exact replay" };
    const rejected = await post("attempt-a", changed);
    expect(rejected.status).toBe(503);
    expect(await rejected.json()).toEqual({ error: "qa_evidence_unavailable" });
    expect(receipt.evidenceReads).toEqual(["attempt-a", "attempt-b", "attempt-a"]);

    // Even valid evidence cannot overwrite a completed attempt's result digest.
    unavailable = false;
    const conflicting = await post("attempt-a", changed);
    expect(conflicting.status).toBe(409);
    expect(receipt.evidenceReads).toEqual(["attempt-a", "attempt-b", "attempt-a", "attempt-a"]);
    expect(database.select().from(qaReports).all()).toEqual(persisted);
    expect(store.getTask(taskId)).toEqual(task);
    expect(store.getPendingNotionStatusUpdates()).toEqual(updates);
    expect(stateChanges).toBe(2);
    receipt.reportsUnchanged = true;
  } finally {
    try {
      // Keep synthetic outcomes only, never credentials, report bodies, or database contents.
      const directory = join(process.cwd(), "test-results", "qa-evidence-replay");
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await writeFile(join(directory, `${randomUUID()}.json`), JSON.stringify(receipt, null, 2), {
        mode: 0o600,
      });
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      database.$client.close();
      await rm(root, { recursive: true, force: true });
    }
  }
});

function reportFor(taskId: string, attemptId: string): QaReport {
  const sha256 = "a".repeat(64);

  return {
    outcome: "passed",
    summary: `Synthetic ${attemptId} passed`,
    blockingReason: null,
    repositories: [],
    checks: [
      {
        checkId: "synthetic-check",
        name: "Synthetic check",
        status: "passed",
        expected: "Pass",
        observed: "Passed",
        evidence: [],
        startedAt: "2026-09-30T10:00:00.000Z",
        completedAt: "2026-09-30T10:00:01.000Z",
      },
    ],
    evidencePackage: {
      status: "complete",
      warnings: [],
      manifestRef: {
        bucket: "synthetic-qa-evidence",
        key: `qa/${taskId}/${attemptId}/${sha256}-11111111-1111-4111-8111-111111111111/manifest.json`,
        sha256,
      },
    },
  };
}
