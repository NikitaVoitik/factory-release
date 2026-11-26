import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as v from "valibot";
import { describe, expect, it } from "vitest";
import { GhPullRequestBranchSource } from "../github/pull-request-branch-source.ts";
import { NotionApiTaskSource } from "../notion/notion-task-source.ts";
import { openFactoryDatabase } from "../persistence/database.ts";
import { notionStatusUpdates } from "../persistence/schema.ts";
import { TaskStore } from "../persistence/task-store.ts";
import type { QaReport } from "../worker/qa-report.ts";
import { CoordinatorRunner } from "./coordinator-runner.ts";

const reference = (repository: "server" | "client", number: number) => ({
  repository,
  branch: `fix/${number}`,
  url: `https://github.com/example-org/${repository}/pull/${number}`,
});

const passed: QaReport = {
  outcome: "passed",
  summary: "Passed with limitations",
  blockingReason: null,
  repositories: [],
  evidencePackage: {
    status: "complete",
    warnings: [],
    directory: "/artifacts/synthetic/qa",
    report: "report.json",
    manifest: "manifest.json",
  },
  checks: [
    {
      checkId: "limited",
      name: "Unavailable optional check",
      status: "blocked",
      expected: "Optional environment available",
      observed: "Unavailable",
      evidence: [],
      startedAt: "2026-10-05T17:00:00Z",
      completedAt: "2026-10-05T17:00:01Z",
    },
  ],
};

describe("successful QA Notion handoff", () => {
  it.each([
    ["merged", "In QA", ["MERGED", "MERGED"], "QA Passed"],
    ["open", "In QA", ["OPEN", "OPEN"], "In review"],
    ["mixed repositories", "In QA", ["MERGED", "OPEN"], "In review"],
    // Closed without merging is discarded: the repository's next older PR decides,
    // and a repository whose PRs were all discarded does not hold the task.
    ["all server PRs closed without merge", "In QA", ["MERGED", "CLOSED"], "QA Passed"],
    [
      "newest server PR discarded, older merged",
      "In QA",
      ["MERGED", "DISCARDED_MERGED"],
      "QA Passed",
    ],
    ["newest server PR discarded, older open", "In QA", ["MERGED", "DISCARDED_OPEN"], "In review"],
    ["merged Prepped", "Prepped", ["MERGED", "MERGED"], "QA Passed"],
    ["unavailable", "In QA", ["OPEN", null], "In review"],
    ["malformed", "In QA", ["OPEN", "invalid"], "In review"],
    ["provider rejects request", "In QA", ["OPEN", "error"], "In review"],
    ["context changes during delivery", "In QA", ["MERGED", "MERGED"], "QA Passed"],
    ["no PR In QA fallback", "In QA", ["MERGED", "MERGED"], "QA Passed"],
    ["no PR Prepped fallback", "Prepped", ["MERGED", "MERGED"], "In review"],
  ] as const)(
    "routes %s using the last relevant PR, preserving QA and replay",
    async (_name, trigger, states, expected) => {
      const directory = mkdtempSync(join(tmpdir(), "factory-handoff-"));
      const database = openFactoryDatabase(join(directory, "factory.sqlite"));
      const store = new TaskStore(database);
      const requests: string[] = [];
      const patches: unknown[] = [];
      const errors: Error[] = [];
      let uncertain = states[1] === null || states[1] === "invalid" || states[1] === "error";
      const initiallyUncertain = uncertain;
      const noPr = _name.startsWith("no PR");
      const drift = _name === "context changes during delivery";
      let changeContext: (() => void) | undefined;
      let driftOutcome: string | undefined;
      let driftVersion: number | undefined;

      const github = new GhPullRequestBranchSource({
        run: async () => true,
        read: async (_executable, args) => {
          const url = args[2];
          requests.push(url);
          changeContext?.();
          changeContext = undefined;

          if (uncertain && url.includes("/server/")) {
            if (states[1] === "error") {
              throw new Error("GitHub authentication or rate limit unavailable");
            }

            return states[1] === null ? null : "{}";
          }

          const server =
            states[1] === "DISCARDED_MERGED" || states[1] === "DISCARDED_OPEN"
              ? url.endsWith("/733")
                ? "CLOSED"
                : states[1] === "DISCARDED_MERGED"
                  ? "MERGED"
                  : "OPEN"
              : states[1] === "MERGED" || states[1] === "CLOSED"
                ? states[1]
                : "OPEN";

          const state = url.includes("/client/") ? states[0] : server;

          return JSON.stringify({
            state,
            mergedAt: state === "MERGED" ? "2026-10-05T17:00:00Z" : null,
          });
        },
      });

      const notion = new NotionApiTaskSource(
        "synthetic-token",
        async (_input, init) => {
          patches.push(JSON.parse(v.parse(v.string(), init?.body)));

          return new Response("{}");
        },
        undefined,
        undefined,
        () => 0,
      );

      const runner = new CoordinatorRunner(
        store,
        { dispatchNext: async () => ({ type: "queue_empty" }) },
        notion,
        (error) => errors.push(error),
        1_000,
        undefined,
        1_000,
        undefined,
        undefined,
        github,
      );

      try {
        const refs = [
          reference("server", 900),
          reference("server", 732),
          reference("client", 800),
          reference("client", 42),
        ];

        const input = {
          source: "notion" as const,
          sourceId: "synthetic-page",
          title: "Handoff",
          description: "Verify handoff",
          taskTypes: ["Bug" as const],
          pullRequests: noPr ? [] : refs,
        };

        if (!noPr) {
          store.createTask("task", input);
          startNext(store, "software");

          if (
            !store.finishSoftwareAttempt("task", "software", {
              outcome: "prepped",
              publications: [{ ...reference("server", 733), branch: "factory/handoff" }],
            }).accepted
          ) {
            throw new Error("Expected software publication accepted");
          }

          await runner.runOnce();
          patches.length = 0;
        }

        const accepted = store.acceptNotionTrigger(input, trigger, "2026-10-05T16:00:00Z");
        expect(accepted.outcome).toBe("accepted");

        if (accepted.outcome !== "accepted") {
          throw new Error("Expected accepted QA trigger");
        }

        const taskId = accepted.task.id;
        startNext(store, "qa");
        expect(store.finishQaAttempt(taskId, "qa", passed).accepted).toBe(true);
        expect(store.finishQaAttempt(taskId, "qa", passed).accepted).toBe(true);
        const before = store.getTask(taskId);

        if (!before) {
          throw new Error("Expected persisted QA task");
        }

        if (drift) {
          changeContext = () => {
            driftOutcome = store.acceptNotionTrigger(
              { ...input, pullRequests: [reference("server", 734)] },
              "In QA",
              "2026-10-05T18:00:00Z",
            ).outcome;
            driftVersion = store.getTask(taskId)?.version;
          };
        }

        await runner.runOnce();
        expect(patches).toHaveLength(initiallyUncertain || drift ? 0 : 1);
        expect(store.getPendingNotionStatusUpdates()).toHaveLength(
          initiallyUncertain || drift ? 1 : 0,
        );
        expect(store.getNextPendingNotionStatusUpdate() === null).toBe(!initiallyUncertain);
        expect(errors).toHaveLength(initiallyUncertain || drift ? 1 : 0);
        expect(driftOutcome).toBe(drift ? "accepted" : undefined);
        expect(store.getTask(taskId)?.state).toBe(drift ? "qa_queued" : "qa_passed");
        expect(store.getQaReport(taskId, "qa")?.report).toEqual(passed);
        expect(store.getTask(taskId)?.version).toBe(drift ? driftVersion : before.version);

        if (uncertain) {
          uncertain = false;
          requests.length = 0;
          errors.length = 0;
          await runner.runOnce();
        }

        await runner.runOnce();
        expect(patches).toEqual(
          drift ? [] : [{ properties: { Status: { status: { name: expected } } } }],
        );

        // Each repository is read newest first, past PRs closed without merging.
        const serverReads =
          states[1] === "CLOSED"
            ? [733, 732, 900]
            : states[1] === "DISCARDED_MERGED" || states[1] === "DISCARDED_OPEN"
              ? [733, 732]
              : [733];

        expect(requests).toEqual(
          noPr
            ? []
            : [
                reference("client", 42).url,
                ...serverReads.map((number) => reference("server", number).url),
              ],
        );
        expect(store.getTask(taskId)).toMatchObject({
          state: drift ? "qa_queued" : "qa_passed",
          activeAttempt: null,
        });
        expect(store.getTask(taskId)?.pullRequests).toHaveLength(drift ? 2 : noPr ? 0 : 5);
        expect(store.getTask(taskId)?.pullRequests).toEqual(
          drift
            ? [
                { ...reference("server", 734), published: false },
                { ...reference("server", 733), branch: "factory/handoff", published: true },
              ]
            : before.pullRequests,
        );
        expect(store.getQaReport(taskId, "qa")?.report).toEqual(passed);
        expect(store.getPendingNotionStatusUpdates()).toHaveLength(drift ? 1 : 0);
        expect(errors).toHaveLength(drift ? 1 : 0);
        expect(
          database
            .select()
            .from(notionStatusUpdates)
            .all()
            .filter((row) => row.deliveredAt === null)
            .map((row) => row.status),
        ).toEqual(drift ? ["QA Passed"] : []);
      } finally {
        database.$client.close();
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );

  it("keeps uncertain success pending without starving another task, and never resurrects superseded success", async () => {
    const directory = mkdtempSync(join(tmpdir(), "factory-handoff-progress-"));
    const database = openFactoryDatabase(join(directory, "factory.sqlite"));
    const store = new TaskStore(database, undefined, () => "2026-10-05T17:00:00Z");
    const patches: { pageId: string; status: string }[] = [];
    const errors: Error[] = [];
    let dispatches = 0;
    let reconciliations = 0;
    let uncertain = true;

    const runner = new CoordinatorRunner(
      store,
      {
        dispatchNext: async () => {
          dispatches += 1;

          return { type: "queue_empty" };
        },
        reconcile: async () => {
          reconciliations += 1;
        },
      },
      {
        updateStatus: async (pageId, status) => {
          patches.push({ pageId, status });
        },
      },
      (error) => errors.push(error),
      1_000,
      undefined,
      1_000,
      undefined,
      undefined,
      {
        stateOf: async () => {
          if (uncertain) {
            throw new Error("GitHub unavailable");
          }

          return "open" as const;
        },
      },
    );

    const input = {
      source: "notion" as const,
      sourceId: "uncertain-page",
      title: "Pending handoff",
      description: "Synthetic",
      taskTypes: ["Bug" as const],
      pullRequests: [reference("server", 733)],
    };

    const failed: QaReport = { ...passed, outcome: "failed", summary: "Synthetic failure" };

    try {
      const accepted = store.acceptNotionTrigger(input, "In QA", "2026-10-05T16:00:00Z");

      if (accepted.outcome !== "accepted") {
        throw new Error("Expected accepted trigger");
      }

      const taskId = accepted.task.id;
      startNext(store, "qa-old");
      expect(store.finishQaAttempt(taskId, "qa-old", passed).accepted).toBe(true);
      const oldIntent = store.getNextPendingNotionStatusUpdate();
      expect(oldIntent?.status).toBe("QA Passed");

      const other = store.acceptNotionTrigger(
        { ...input, sourceId: "other-page", pullRequests: [] },
        "In QA",
        "2026-10-05T16:00:00Z",
      );

      if (other.outcome !== "accepted") {
        throw new Error("Expected second task");
      }

      startNext(store, "qa-other");
      expect(store.finishQaAttempt(other.task.id, "qa-other", failed).accepted).toBe(true);
      // The failure queues the other task's automatic repair; take it so later claims are ours.
      startNext(store, "software-other");

      await runner.runOnce();
      expect(patches).toEqual([{ pageId: "other-page", status: "QA Failed" }]);
      expect(store.getPendingNotionStatusUpdates()).toMatchObject([{ id: oldIntent?.id }]);
      expect(errors).toHaveLength(1);
      expect(store.getQaReport(taskId, "qa-old")?.report).toEqual(passed);

      expect(store.acceptNotionTrigger(input, "In QA", "2026-10-05T18:00:00Z").outcome).toBe(
        "accepted",
      );
      expect(store.getNextPendingNotionStatusUpdate()).toBeNull();
      uncertain = false;
      await runner.runOnce();
      expect(patches).toHaveLength(1);

      startNext(store, "qa-fresh-failed");
      expect(store.finishQaAttempt(taskId, "qa-fresh-failed", failed).accepted).toBe(true);
      await runner.runOnce();
      expect(patches).toEqual([
        { pageId: "other-page", status: "QA Failed" },
        { pageId: "uncertain-page", status: "QA Failed" },
      ]);

      // A fresh successful intent must not reactivate the older successful row.
      const queuedRepair = store.claimNext();

      if (!queuedRepair) {
        throw new Error("Expected fresh repair claim");
      }

      expect(
        store.startClaim(
          queuedRepair.id,
          queuedRepair.claimId,
          "software-fresh",
          queuedRepair.taskVersion,
          "0".repeat(64),
        ).accepted,
      ).toBe(true);

      expect(
        store.finishSoftwareAttempt(taskId, "software-fresh", {
          outcome: "prepped",
          publications: [{ ...reference("server", 734), branch: "factory/fresh" }],
        }).accepted,
      ).toBe(true);
      await runner.runOnce();
      expect(store.acceptNotionTrigger(input, "In QA", "2026-10-05T19:00:00Z").outcome).toBe(
        "accepted",
      );
      startNext(store, "qa-fresh-passed");
      expect(store.finishQaAttempt(taskId, "qa-fresh-passed", passed).accepted).toBe(true);
      await runner.runOnce();
      await runner.runOnce();
      expect(patches.map((patch) => patch.status)).toEqual([
        "QA Failed",
        "QA Failed",
        "Prepped",
        "In review",
      ]);
      expect(store.getNextPendingNotionStatusUpdate()).toBeNull();
      expect(store.getPendingNotionStatusUpdates()).toMatchObject([
        { id: oldIntent?.id, deliveredAt: null },
      ]);
      expect(
        database
          .select()
          .from(notionStatusUpdates)
          .all()
          .find((row) => row.id === oldIntent?.id),
      ).toMatchObject({
        status: "QA Passed",
        deliveredAt: null,
      });
      expect(store.getQaReport(taskId, "qa-old")?.report).toEqual(passed);
      expect(dispatches).toBe(6);
      expect(reconciliations).toBe(6);
    } finally {
      database.$client.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

function startNext(store: TaskStore, attemptId: string): void {
  const claim = store.claimNext();

  if (!claim) {
    throw new Error("Expected queued claim");
  }

  expect(
    store.startClaim(claim.id, claim.claimId, attemptId, claim.taskVersion, "0".repeat(64))
      .accepted,
  ).toBe(true);
}
