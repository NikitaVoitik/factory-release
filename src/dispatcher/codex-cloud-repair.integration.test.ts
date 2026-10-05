import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import * as v from "valibot";
import { openFactoryDatabase } from "../persistence/database.ts";
import { TaskStore } from "../persistence/task-store.ts";
import { CodexCloudDispatcher } from "./codex-cloud-dispatcher.ts";

// Owner boundary risks: historical closed/multiple refs blocking admission,
// unchanged task PRs passing after retry, lost head lineage/CAS across restart,
// retargeting old reservations, and duplicate submission.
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
    complexity: "S" as const,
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
    diverged: () => writeFile(comparisonPath, JSON.stringify({ status: "diverged" })),
    stablePublication(headSha: string, url?: string, owner = "repair-task") {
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
            body: "Factory task: " + owner,
            state: "open",
            head: {
              ...prs[0].head,
              ref: repair ? refs[0].branch : "feat/readable-repair-task",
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
        }),
      );
      database.$client.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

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
      "feat/readable-repair-task",
    );
    expect((await f.prompts())[0]).toContain("feat/readable-repair-task");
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
      "feat/readable-repair-task",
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

test("short branch collisions cannot adopt another task's PR", async () => {
  const f = await fixture(false);

  try {
    await f.stablePublication("b".repeat(40), undefined, "another-task");
    await expect(f.dispatch()).rejects.toThrow("Short branch already has an unrelated PR");
    expect(await f.prompts()).toEqual([]);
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
