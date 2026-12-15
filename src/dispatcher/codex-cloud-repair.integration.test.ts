import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { expect, test, vi } from "vitest";
import * as v from "valibot";
import { openFactoryDatabase } from "../persistence/database.ts";
import { TaskStore } from "../persistence/task-store.ts";
import { CodexCloudDispatcher } from "./codex-cloud-dispatcher.ts";
import { requestQaRepairReview } from "./codex-cloud-github.ts";

// The reviewer policy is a setting. These tests use one reviewer for four repositories
// and another for the rest.
vi.stubEnv(
  "FACTORY_QA_REPAIR_REVIEWERS",
  "client=NikitaVoitik,factory=NikitaVoitik,signaling=NikitaVoitik,extension=NikitaVoitik,*=example-reviewer",
);

// Owner boundary risks: historical closed/multiple refs blocking admission,
// unchanged task PRs passing after retry, lost head lineage/CAS across restart,
// retargeting old reservations, and duplicate submission.
// Reviewer failure inventory at this SQLite/process/GitHub owner:
// wrong policy; historical/unchanged source requests; request before head/CAS
// acceptance; omitted new/updated repair PR; self-review preemptively skipped;
// provider error/output leaks or poisoned acceptance/QA admission; restart
// retry/resubmission; ordinary software mistaken for a QA-driven repair.
// Additional budget risk: a silent/SIGTERM-resistant reviewer holds shared
// reconciliation for the metadata command's 120s instead of its own 10s cap.
// Existing tests prove publication but do not observe reviewer transport.
async function fixture(
  repair = true,
  failure?: "closed" | "missing",
  imported = false,
  multipleReferences = false,
) {
  const root = await mkdtemp(join(tmpdir(), "factory-cloud-repair-"));
  const path = join(root, "factory.sqlite");
  let database = openFactoryDatabase(path);
  let ids = 0;
  let now = Date.parse("2026-05-01T00:00:00.000Z");

  let store = new TaskStore(
    database,
    () => (imported && ids++ === 0 ? "repair-task" : randomUUID()),
    () => new Date(now).toISOString(),
  );

  const githubPath = join(root, "github.json");
  const comparisonPath = join(root, "comparison.json");
  const reviewPath = join(root, "reviews.json");
  const reviewFailurePath = join(root, "review-failure");
  const reviewPidPath = join(root, "review-pid");
  const log = join(root, "exec.json");
  const cli = join(root, "codex");
  const gh = join(root, "gh");

  const refs = [
    {
      repository: "client" as const,
      branch: "feature/original-client",
      url: "https://github.com/example-org/client/pull/51",
    },
    {
      repository: "server" as const,
      branch: "feature/original-server",
      url: "https://github.com/example-org/server/pull/52",
    },
  ];

  const prs = refs.map((ref) => ({
    html_url: ref.url,
    state: failure === "closed" ? "closed" : "open",
    merged: failure === "closed",
    user: { login: "NikitaVoitik" },
    head: {
      ref: ref.branch,
      sha: "a".repeat(40),
      repo: {
        full_name: `example-org/${ref.repository}`,
      },
    },
    base: { repo: { full_name: `example-org/${ref.repository}` } },
  }));

  await writeFile(githubPath, JSON.stringify(prs));
  await writeFile(comparisonPath, JSON.stringify({ status: "ahead" }));
  await writeFile(reviewPath, "[]");
  await writeFile(reviewFailurePath, "");
  await writeFile(log, "[]");
  await writeFile(
    cli,
    `#!/usr/bin/env node
const fs = require("node:fs");
if (process.argv[3] === "list") {
  const entries = JSON.parse(fs.readFileSync(${JSON.stringify(log)}));
  process.stdout.write(JSON.stringify({tasks:entries.map((_, index) => ({id:"repair-" + (index + 1),url:"https://chatgpt.com/codex/tasks/repair-" + (index + 1),environment_id:"env-synthetic",status:"ready"})),cursor:null}));
} else {
  let prompt = "";
  process.stdin.on("data", chunk => prompt += chunk);
  process.stdin.on("end", () => {
    const entries = JSON.parse(fs.readFileSync(${JSON.stringify(log)}));
    entries.push(prompt); fs.writeFileSync(${JSON.stringify(log)}, JSON.stringify(entries));
    process.stdout.write("https://chatgpt.com/codex/tasks/repair-" + entries.length + "\\n");
  });
}
`,
  );
  await writeFile(
    gh,
    `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "pr" && args[1] === "edit" && args[3] === "--add-reviewer") {
  const Database = require(${JSON.stringify(createRequire(import.meta.url).resolve("better-sqlite3"))});
  const db = new Database(${JSON.stringify(path)}, {readonly:true});
  const pending = db.prepare("SELECT COUNT(*) AS count FROM work_orders JOIN attempts ON attempts.id = work_orders.attempt_id WHERE work_orders.status = 'reserved' AND attempts.status = 'running'").get().count;
  db.close();
  if (pending) process.exit(9); // Synthetic provider refuses requests before acceptance.
  const reviews = JSON.parse(fs.readFileSync(${JSON.stringify(reviewPath)}));
  reviews.push({url: args[2], reviewer: args[4]});
  fs.writeFileSync(${JSON.stringify(reviewPath)}, JSON.stringify(reviews));
  const failure = fs.readFileSync(${JSON.stringify(reviewFailurePath)}, "utf8");
  if (failure) {
    process.stderr.write("SYNTHETIC-PRIVATE provider detail: " + failure);
    if (failure === "oversized" || failure === "hung") {
      fs.writeFileSync(${JSON.stringify(reviewPidPath)}, String(process.pid));
      process.on("SIGTERM", () => {});
      if (failure === "oversized") process.stdout.write("SYNTHETIC-PRIVATE" + "x".repeat(2_100_000));
      setInterval(() => {}, 1000);
    } else {
      process.stdout.write("SYNTHETIC-PRIVATE response body");
      process.exit(1);
    }
  } else {
    process.stdout.write("SYNTHETIC-PRIVATE success body");
  }
  return;
}
const endpoint = process.argv.at(-1);
if (endpoint.includes("/compare/")) { process.stdout.write(fs.readFileSync(${JSON.stringify(comparisonPath)})); process.exit(0); }
const prs = JSON.parse(fs.readFileSync(${JSON.stringify(githubPath)}));
const repo = endpoint.split("/")[2];
const original = ${JSON.stringify(prs)};
const pr = endpoint.includes("?") ? prs.find(pr => pr.base.repo.full_name === "example-org/" + repo) : [...prs, ...original].find(pr => pr.html_url.endsWith("/" + endpoint.split("/").at(-1)) && pr.base.repo.full_name === "example-org/" + repo);
const branch = endpoint.includes("?") ? new URLSearchParams(endpoint.split("?")[1]).get("head").split(":")[1] : null;
if (!endpoint.includes("?") && !pr) process.exit(2);
process.stdout.write(JSON.stringify(endpoint.includes("?") ? [pr && pr.state === "open" && pr.head.ref === branch ? [pr] : []] : pr));
`,
  );
  await chmod(cli, 0o700);
  await chmod(gh, 0o700);

  const input = {
    source: "notion" as const,
    sourceId: "synthetic-repair",
    title: "Readable repair task",
    description: "Offline contract",
    taskTypes: [],
  };

  if (imported) {
    const accepted = store.acceptNotionTrigger(
      {
        ...input,
        pullRequests:
          failure === "missing"
            ? []
            : multipleReferences
              ? [
                  {
                    ...refs[0],
                    branch: "historical-closed-fix",
                    url: "https://github.com/example-org/client/pull/53",
                  },
                  ...refs,
                ]
              : refs,
      },
      "QA Failed",
      "2026-05-01T00:00:00.000Z",
    );

    if (accepted.outcome !== "accepted") {
      throw new Error("Missing imported repair fixture");
    }
  } else {
    store.createTask("repair-task", input);
  }

  if (repair && !imported) {
    const claim = store.claimNext();

    if (!claim) {
      throw new Error("Missing original claim");
    }

    store.startClaim(claim.id, claim.claimId, "original", claim.taskVersion, "0".repeat(64));

    if (failure === "missing") {
      store.handleEvent("repair-task", claim.taskVersion + 1, {
        type: "software.prepped",
        attemptId: "original",
      });
    } else {
      store.finishSoftwareAttempt("repair-task", "original", {
        outcome: "prepped",
        publications: refs,
      });
    }

    store.acceptNotionTrigger(input, "Prepped", "2026-05-01T00:00:00.000Z");
    const qa = store.claimNext();

    if (!qa) {
      throw new Error("Missing QA claim");
    }

    store.startClaim(qa.id, qa.claimId, "qa", qa.taskVersion, "0".repeat(64));
    store.finishQaAttempt("repair-task", "qa", {
      outcome: "failed",
      summary: "Fix defect",
      blockingReason: null,
      checks: [
        {
          checkId: "defect",
          name: "Defect",
          status: "failed",
          expected: "Success",
          observed: "Failure",
          evidence: [],
          startedAt: "2026-05-01T00:00:00.000Z",
          completedAt: "2026-05-01T00:00:00.000Z",
        },
      ],
      repositories: [],
      evidencePackage: { status: "unavailable", warnings: [] },
    });
  }

  const options = {
    environmentId: "env-synthetic",
    baseBranch: "main",
    codexExecutable: cli,
    githubExecutable: gh,
    qaDispatcher: { dispatchNext: async () => ({ type: "queue_empty" as const }) },
  };

  return {
    refs,
    get store() {
      return store;
    },
    dispatch: (canAdmit?: () => boolean) =>
      new CodexCloudDispatcher(store, options).dispatchNext(canAdmit),
    reconcile: () => new CodexCloudDispatcher(store, options).reconcile(),
    prompts: async () => v.parse(v.array(v.string()), JSON.parse(await readFile(log, "utf8"))),
    reviews: async () =>
      v.parse(
        v.array(v.object({ url: v.string(), reviewer: v.string() })),
        JSON.parse(await readFile(reviewPath, "utf8")),
      ),
    reviewFailure: (mode: string) => writeFile(reviewFailurePath, mode),
    reviewPid: async () => Number(await readFile(reviewPidPath, "utf8")),
    reviewFactory: () =>
      requestQaRepairReview(gh, {
        repository: "factory",
        url: "https://github.com/example-org/factory/pull/71",
      }),
    newPublications(repositories: readonly string[]) {
      return writeFile(
        githubPath,
        JSON.stringify(
          repositories.map((repository, index) => ({
            html_url: `https://github.com/example-org/${repository}/pull/${100 + index}`,
            state: "open",
            user: { login: "NikitaVoitik" },
            head: {
              ref: "feat/readable-repair-task-repairta",
              sha: "b".repeat(40),
              repo: { full_name: `example-org/${repository}` },
            },
            base: { repo: { full_name: `example-org/${repository}` } },
          })),
        ),
      );
    },
    diverged: () => writeFile(comparisonPath, JSON.stringify({ status: "diverged" })),
    stablePublication(headSha: string, url?: string, ref?: string) {
      return writeFile(
        githubPath,
        JSON.stringify([
          {
            ...prs[0],
            html_url:
              url ??
              (repair && failure !== "closed"
                ? refs[0].url
                : "https://github.com/example-org/client/pull/99"),
            state: "open",
            head: {
              ...prs[0].head,
              ref: ref ?? (repair ? refs[0].branch : "feat/readable-repair-task-repairta"),
              sha: headSha,
            },
          },
          ...(repair ? [prs[1]] : []),
        ]),
      );
    },
    advance(milliseconds: number) {
      now += milliseconds;
    },
    changeTaskVersion() {
      database.$client
        .prepare("UPDATE tasks SET version = version + 1 WHERE id = ?")
        .run("repair-task");
    },
    queueRepairAgain() {
      const latest = store.getLatestQaReport("repair-task");

      if (!latest) {
        throw new Error("Missing prior report");
      }

      expect(store.acceptNotionTrigger(input, "Prepped", "2026-05-02T00:00:00.000Z").outcome).toBe(
        "accepted",
      );
      const qa = store.claimNext();

      if (!qa) {
        throw new Error("Missing subsequent QA claim");
      }

      expect(
        store.startClaim(qa.id, qa.claimId, "qa-again", qa.taskVersion, "0".repeat(64)).accepted,
      ).toBe(true);
      expect(store.finishQaAttempt("repair-task", "qa-again", latest.report).accepted).toBe(true);
    },
    async legacyReservation(stableBranch = false, originalRepair = false) {
      const attemptId = randomUUID();

      if (originalRepair) {
        // Construct the persisted pre-upgrade snapshot before its immutable insert.
        const claim = store.claimNext();
        const task = store.getTask("repair-task");

        if (!claim || !task) {
          throw new Error("Missing legacy repair reservation");
        }

        store.startClaim(claim.id, claim.claimId, attemptId, claim.taskVersion, "1".repeat(64));
        database.$client
          .prepare(
            "INSERT INTO work_orders (attempt_id,task_id,snapshot_json,reserved_at) VALUES (?,?,?,?)",
          )
          .run(
            attemptId,
            task.id,
            JSON.stringify({
              claim,
              task,
              attemptId,
              qaRepairHeads: refs.map((ref) => ({ ...ref, headSha: "a".repeat(40) })),
            }),
            new Date(now).toISOString(),
          );
      } else {
        store.reserveNextWorkOrder(attemptId, "1".repeat(64));
      }

      const row = database.$client
        .prepare<[string], { snapshot_json: string }>(
          "SELECT snapshot_json FROM work_orders WHERE attempt_id = ?",
        )
        .get(attemptId);

      if (!row) {
        throw new Error("Missing legacy snapshot");
      }

      const branch = stableBranch
        ? "factory/readable-repair-task-repair-task"
        : `factory/codex-${attemptId}`;

      database.$client
        .prepare(
          "INSERT INTO codex_cloud_attempts (attempt_id,task_id,environment_id,branch,snapshot_digest,status,cloud_task_id,cloud_task_url,created_at) VALUES (?,?,?,?,?,'submitted','repair-1','https://chatgpt.com/codex/tasks/repair-1',?)",
        )
        .run(
          attemptId,
          "repair-task",
          "env-synthetic",
          branch,
          createHash("sha256").update(row.snapshot_json).digest("hex"),
          new Date().toISOString(),
        );
      await writeFile(log, JSON.stringify(["synthetic pre-upgrade submission"]));
      await writeFile(
        githubPath,
        JSON.stringify(prs.map((pr) => ({ ...pr, head: { ...pr.head, ref: branch } }))),
      );

      return attemptId;
    },
    restart() {
      database.$client.close();
      database = openFactoryDatabase(path);
      store = new TaskStore(database, randomUUID, () => new Date(now).toISOString());
    },
    async cleanup() {
      await mkdir("test-results/codex-cloud-repair", { recursive: true });
      await writeFile(
        `test-results/codex-cloud-repair/${randomUUID()}.json`,
        JSON.stringify({
          boundary: "sqlite-fake-cli-gh",
          task: store.getTask("repair-task")?.state,
          publications: store.getTask("repair-task")?.pullRequests,
          cloudAttempts: store
            .getAttempts("repair-task")
            .map((attempt) => store.getCloudAttempt(attempt.id))
            .filter(Boolean),
          submissions: (await this.prompts()).length,
          reviewerRequests: await this.reviews(),
        }),
      );
      database.$client.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

test("reviewer-specific process budget hard-kills a silent provider without asserting definitive rejection", async () => {
  const f = await fixture();
  let watchdog: NodeJS.Timeout | undefined;
  let timedOut = false;
  let request: Promise<void> | undefined;

  try {
    await f.reviewFailure("hung");
    request = f.reviewFactory();
    await Promise.race([
      request,
      new Promise<never>((_resolve, reject) => {
        watchdog = setTimeout(() => {
          timedOut = true;
          reject(new Error("Reviewer exceeded its reconciliation budget"));
        }, 15_000);
      }),
    ]);
    expect(await f.reviews()).toHaveLength(1);
    const pid = await f.reviewPid();

    expect(() => process.kill(pid, 0)).toThrow(/ESRCH/u);
  } finally {
    clearTimeout(watchdog);

    if (timedOut) {
      process.kill(await f.reviewPid(), "SIGKILL");
    }

    await request;
    await f.cleanup();
  }
}, 20_000);

test("GitHub adapter includes factory reviewer policy without expanding Cloud product discovery", async () => {
  const f = await fixture();

  try {
    await f.reviewFactory();
    expect(await f.reviews()).toEqual([
      { url: "https://github.com/example-org/factory/pull/71", reviewer: "NikitaVoitik" },
    ]);
  } finally {
    await f.cleanup();
  }
});

test("new imported QA-repair publications use repository policy, while ordinary software never requests review", async () => {
  const f = await fixture(true, "missing", true);
  const ordinary = await fixture(false);

  try {
    await f.dispatch();
    await f.newPublications([
      "client",
      "extension",
      "signaling",
      "server",
      "parser",
      "social-data-package",
      "admin_pannel",
      "lambdas",
      "viral_scraper",
    ]);
    await f.reconcile();
    expect(f.store.getTask("repair-task")?.state).toBe("prepped");
    expect(await f.reviews()).toEqual(
      expect.arrayContaining([
        { url: "https://github.com/example-org/client/pull/100", reviewer: "NikitaVoitik" },
        { url: "https://github.com/example-org/extension/pull/101", reviewer: "NikitaVoitik" },
        { url: "https://github.com/example-org/signaling/pull/102", reviewer: "NikitaVoitik" },
        { url: "https://github.com/example-org/server/pull/103", reviewer: "example-reviewer" },
        { url: "https://github.com/example-org/parser/pull/104", reviewer: "example-reviewer" },
        {
          url: "https://github.com/example-org/social-data-package/pull/105",
          reviewer: "example-reviewer",
        },
        {
          url: "https://github.com/example-org/admin_pannel/pull/106",
          reviewer: "example-reviewer",
        },
        { url: "https://github.com/example-org/lambdas/pull/107", reviewer: "example-reviewer" },
        {
          url: "https://github.com/example-org/viral_scraper/pull/108",
          reviewer: "example-reviewer",
        },
      ]),
    );
    expect(await f.reviews()).toHaveLength(9);
    await ordinary.dispatch();
    await ordinary.stablePublication("b".repeat(40));
    await ordinary.reconcile();
    expect(ordinary.store.getTask("repair-task")?.state).toBe("prepped");
    expect(await ordinary.reviews()).toEqual([]);
  } finally {
    await f.cleanup();
    await ordinary.cleanup();
  }
}, 30_000);

test.each(["", "self-review", "provider-error", "oversized"])(
  "updated repair review %s is attempted once after acceptance, never poisons QA admission or restart",
  async (failure) => {
    const f = await fixture();
    const receipts: string[] = [];

    const info = vi.spyOn(console, "info").mockImplementation((message: string) => {
      receipts.push(message);
    });

    const error = vi.spyOn(console, "error").mockImplementation((message: string) => {
      receipts.push(message);
    });

    try {
      const started = await f.dispatch();

      if (started.type !== "started") {
        throw new Error("No repair attempt");
      }

      await f.reviewFailure(failure);
      await f.stablePublication("b".repeat(40));
      await f.reconcile();
      expect(f.store.getTask("repair-task")?.state).toBe("prepped");
      expect(f.store.getCloudAttempt(started.attemptId)?.status).toBe("submitted");
      expect(f.store.getWorkOrderStatus(started.attemptId)?.status).toBe("completed");
      // Server's unchanged historical source is not this attempt's publication.
      expect(await f.reviews()).toEqual([
        { url: "https://github.com/example-org/client/pull/51", reviewer: "NikitaVoitik" },
      ]);
      expect(f.store.getTask("repair-task")?.pullRequests).toContainEqual({
        ...f.refs[1],
        published: true,
      });
      expect(receipts).toEqual([
        `qa_repair_review_request_${failure ? "failed" : "succeeded"} https://github.com/example-org/client/pull/51 NikitaVoitik`,
      ]);
      f.restart();
      await f.reconcile();
      expect(await f.dispatch()).toEqual({ type: "queue_empty" });
      expect(await f.reviews()).toHaveLength(1);
      expect(await f.prompts()).toHaveLength(1);
      // Existing Notion-triggered QA admission must still work after rejection.
      expect(
        f.store.acceptNotionTrigger(
          {
            source: "notion",
            sourceId: "synthetic-repair",
            title: "Readable repair task",
            description: "Offline contract",
            taskTypes: [],
          },
          "Prepped",
          "2026-05-02T00:00:00.000Z",
        ).outcome,
      ).toBe("accepted");
      expect(f.store.getQueuedEntries()).toEqual([
        expect.objectContaining({ taskId: "repair-task", workType: "qa" }),
      ]);
    } finally {
      info.mockRestore();
      error.mockRestore();
      await f.cleanup();
    }
  },
  30_000,
);

test("merged QA source keeps its original branch and a descendant follow-up PR completes after restart", async () => {
  const f = await fixture(true, "closed", true);

  try {
    const result = await f.dispatch();

    if (result.type !== "started") {
      throw new Error("No fix attempt");
    }

    await f.stablePublication("b".repeat(40));
    f.restart();
    await f.reconcile();
    expect(f.store.getTask("repair-task")?.state).toBe("prepped");
    expect(f.store.getTask("repair-task")?.pullRequests).toContainEqual({
      repository: "client",
      branch: "feature/original-client",
      url: "https://github.com/example-org/client/pull/99",
      published: true,
    });
    expect(await f.reviews()).toEqual([
      { url: "https://github.com/example-org/client/pull/99", reviewer: "NikitaVoitik" },
    ]);
    expect(await f.dispatch()).toEqual({ type: "queue_empty" });
    expect(await f.prompts()).toHaveLength(1);
  } finally {
    await f.cleanup();
  }
}, 30_000);

test("historical open PRs alone cannot complete a Cloud software attempt", async () => {
  const f = await fixture();

  try {
    const result = await f.dispatch();
    expect(result.type).toBe("started");
    await f.reconcile();
    expect(f.store.getTask("repair-task")?.state).toBe("implementing");
    expect(await f.reviews()).toEqual([]);
    expect(await f.prompts()).toHaveLength(1);
  } finally {
    await f.cleanup();
  }
}, 30_000);

test("Cloud new tasks use a readable stable branch rather than an attempt UUID", async () => {
  const f = await fixture(false);

  try {
    const result = await f.dispatch();

    if (result.type !== "started") {
      throw new Error("No attempt");
    }

    expect(f.store.getCloudSnapshot(result.attemptId)?.softwareBranch).toBe(
      "feat/readable-repair-task-repairta",
    );
    expect((await f.prompts())[0]).toContain("feat/readable-repair-task-repairta");
  } finally {
    await f.cleanup();
  }
}, 30_000);

test("admission revoked after source preflight prevents Cloud reservation and exec", async () => {
  const f = await fixture();

  try {
    let reads = 0;
    expect(await f.dispatch(() => ++reads === 1)).toEqual({ type: "paused" });
    expect(f.store.getPendingCloudAttempts()).toHaveLength(0);
    expect(await f.prompts()).toHaveLength(0);
  } finally {
    await f.cleanup();
  }
}, 30_000);

test.each(["replacement-pr", "diverged-head", "changed-task"] as const)(
  "Cloud completion rejects %s and never resubmits",
  async (failure) => {
    const f = await fixture();

    try {
      await f.stablePublication("a".repeat(40));
      const result = await f.dispatch();

      if (result.type !== "started") {
        throw new Error("No attempt");
      }

      if (failure === "replacement-pr") {
        await f.stablePublication("b".repeat(40), "https://github.com/example-org/client/pull/100");
      } else {
        await f.stablePublication("b".repeat(40));

        if (failure === "diverged-head") {
          await f.diverged();
        } else {
          f.changeTaskVersion();
        }
      }

      await f.reconcile();
      expect(f.store.getTask("repair-task")?.state).toBe("implementing");
      expect(f.store.getCloudAttempt(result.attemptId)?.status).toBe("quarantined");
      expect(await f.reviews()).toEqual([]);
      f.restart();
      expect(await f.dispatch()).toEqual({ type: "queue_empty" });
      expect(await f.prompts()).toHaveLength(1);
    } finally {
      await f.cleanup();
    }
  },
  30_000,
);

test("a later QA failure reserves the same task branch with a fresh observed head", async () => {
  const f = await fixture();

  try {
    await f.dispatch();
    await f.stablePublication("b".repeat(40));
    await f.reconcile();
    f.queueRepairAgain();
    const second = await f.dispatch();
    expect(second.type).toBe("started");

    if (second.type !== "started") {
      throw new Error("No second repair");
    }

    expect(f.store.getCloudSnapshot(second.attemptId)?.softwareBranchHeads?.[0]?.headSha).toBe(
      "b".repeat(40),
    );
    expect(await f.prompts()).toHaveLength(2);
    await f.stablePublication("c".repeat(40));
    await f.reconcile();
    expect(await f.reviews()).toEqual([
      { url: "https://github.com/example-org/client/pull/51", reviewer: "NikitaVoitik" },
      { url: "https://github.com/example-org/client/pull/51", reviewer: "NikitaVoitik" },
    ]);
  } finally {
    await f.cleanup();
  }
}, 30_000);

test("a same-task software retry keeps its readable branch without colliding with prior reservation", async () => {
  const f = await fixture(false);

  try {
    const first = await f.dispatch();

    if (first.type !== "started") {
      throw new Error("No first attempt");
    }

    expect(
      f.store.finishSoftwareAttempt("repair-task", first.attemptId, { outcome: "failed" }).accepted,
    ).toBe(true);
    expect(f.store.retrySoftware("repair-task").accepted).toBe(true);
    const second = await f.dispatch();

    if (second.type !== "started") {
      throw new Error("No second attempt");
    }

    expect(f.store.getCloudSnapshot(second.attemptId)?.softwareBranch).toBe(
      "feat/readable-repair-task-repairta",
    );
    expect(await f.prompts()).toHaveLength(2);
  } finally {
    await f.cleanup();
  }
}, 30_000);

test("a stable-branch software retry cannot complete on the unchanged PR left by its previous attempt", async () => {
  const f = await fixture(false);

  try {
    const first = await f.dispatch();

    if (first.type !== "started") {
      throw new Error("Missing original attempt");
    }

    await f.stablePublication("a".repeat(40));
    expect(
      f.store.finishSoftwareAttempt("repair-task", first.attemptId, { outcome: "failed" }).accepted,
    ).toBe(true);
    expect(f.store.retrySoftware("repair-task").accepted).toBe(true);
    const retry = await f.dispatch();

    if (retry.type !== "started") {
      throw new Error("Missing retry");
    }

    f.restart();
    await f.reconcile();
    expect(f.store.getTask("repair-task")?.state).toBe("implementing");
    expect(f.store.getCloudAttempt(retry.attemptId)?.status).toBe("submitted");
    await f.stablePublication("b".repeat(40));
    f.advance(30_000);
    await f.reconcile();
    expect(f.store.getTask("repair-task")?.state).toBe("prepped");
    expect(await f.prompts()).toHaveLength(2);
  } finally {
    await f.cleanup();
  }
}, 30_000);

test("imported QA failure without historical PRs still reaches submission", async () => {
  const f = await fixture(true, "missing", true);

  try {
    expect(f.store.getLatestQaReport("repair-task")).toBeNull();
    expect((await f.dispatch()).type).toBe("started");
    expect(await f.prompts()).toHaveLength(1);
  } finally {
    await f.cleanup();
  }
}, 30_000);

test("a same-titled task's PR on its own branch is not adopted as this task's source", async () => {
  const f = await fixture(false);

  try {
    await f.stablePublication("b".repeat(40), undefined, "feat/readable-repair-task-othertas");
    const result = await f.dispatch();

    if (result.type !== "started") {
      throw new Error("No attempt");
    }

    expect(f.store.getCloudSnapshot(result.attemptId)?.softwareBranchHeads).toEqual([]);
    expect((await f.prompts())[0]).toContain("feat/readable-repair-task-repairta");
  } finally {
    await f.cleanup();
  }
}, 30_000);

test("the Cloud prompt names the task branch and asks for no Factory task marker", async () => {
  const f = await fixture(false);

  try {
    expect((await f.dispatch()).type).toBe("started");
    const [prompt] = await f.prompts();
    expect(prompt).toContain("use the branch feat/readable-repair-task-repairta exactly as given");
    expect(prompt).not.toContain("Factory task:");
  } finally {
    await f.cleanup();
  }
}, 30_000);

test("multiple linked branches select the last reference and retain history through submission", async () => {
  const f = await fixture(true, undefined, true, true);

  try {
    const result = await f.dispatch();
    expect(result.type).toBe("started");

    if (result.type !== "started") {
      throw new Error("Missing repair submission");
    }

    const prompts = await f.prompts();
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain(
      "Reuse client branch feature/original-client from https://github.com/example-org/client/pull/51",
    );
    expect(prompts[0]).toContain("https://github.com/example-org/client/pull/53");
    expect(prompts[0]).toContain('"branch":"historical-closed-fix"');
    expect(f.store.getCloudSnapshot(result.attemptId)?.softwareBranchHeads).toContainEqual({
      repository: "client",
      branch: "feature/original-client",
      url: "https://github.com/example-org/client/pull/51",
      headSha: "a".repeat(40),
    });
    expect(f.store.getTask("repair-task")?.state).toBe("implementing");
  } finally {
    await f.cleanup();
  }
}, 30_000);

test("a follow-up from a merged PR must preserve the original head", async () => {
  const f = await fixture(true, "closed", true);

  try {
    await f.dispatch();
    await f.stablePublication("b".repeat(40));
    await f.diverged();
    await f.reconcile();
    expect(f.store.getTask("repair-task")?.state).toBe("implementing");
    expect(f.store.getPendingCloudAttempts()).toEqual([]);
    expect(await f.prompts()).toHaveLength(1);
  } finally {
    await f.cleanup();
  }
}, 30_000);

test("pre-upgrade in-flight snapshots complete on their originally reserved attempt branch", async () => {
  const f = await fixture(false);

  try {
    const attemptId = await f.legacyReservation();
    expect(f.store.getTask("repair-task")?.state).toBe("implementing");
    expect(f.store.getCloudAttempt(attemptId)?.status).toBe("submitted");
    f.restart();
    await f.reconcile();
    expect(f.store.getTask("repair-task")?.state).toBe("prepped");
    expect(
      f.store
        .getTask("repair-task")
        ?.pullRequests.every((pr) => pr.branch === `factory/codex-${attemptId}`),
    ).toBe(true);
    expect(await f.dispatch()).toEqual({ type: "queue_empty" });
  } finally {
    await f.cleanup();
  }
}, 30_000);

test("an unshipped stable-branch snapshot without observed baseline cannot use legacy completion", async () => {
  const f = await fixture(false);

  try {
    const attemptId = await f.legacyReservation(true);
    f.restart();
    await f.reconcile();
    expect(f.store.getTask("repair-task")?.state).toBe("implementing");
    expect(f.store.getCloudAttempt(attemptId)?.status).toBe("quarantined");
  } finally {
    await f.cleanup();
  }
}, 30_000);

test("old original-PR repair reservations quarantine without retargeting or resubmitting", async () => {
  const f = await fixture();

  try {
    const attemptId = await f.legacyReservation(false, true);
    await f.stablePublication("b".repeat(40));
    f.restart();
    await f.reconcile();
    expect(f.store.getCloudAttempt(attemptId)?.status).toBe("quarantined");
    expect(f.store.getTask("repair-task")?.state).toBe("implementing");
    expect(await f.dispatch()).toEqual({ type: "queue_empty" });
    expect(await f.prompts()).toHaveLength(1);
  } finally {
    await f.cleanup();
  }
}, 30_000);
