import { randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { openFactoryDatabase } from "../persistence/database.ts";
import { TaskStore } from "../persistence/task-store.ts";
import { CodexCloudDispatcher } from "./codex-cloud-dispatcher.ts";

// Owner-boundary failure matrix: premature quarantine/pass, resubmission,
// deadline reset on restart, runner-frequency GH bursts, expiry acceptance,
// publication identity/read ambiguity confused with absence, pending task timeout.
// Existing Cloud coverage verifies immediate publication, not delayed visibility.
interface SyntheticPullRequest {
  readonly html_url: string;
  readonly state: string;
  readonly head: {
    readonly ref: string;
    readonly sha: string;
    readonly repo: { readonly full_name: string };
  };
  readonly base: { readonly repo: { readonly full_name: string } };
}

interface GithubFixture {
  readonly client?: readonly SyntheticPullRequest[];
  readonly error?: boolean;
  readonly malformed?: boolean;
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "factory-cloud-publication-"));
  const databasePath = join(root, "factory.sqlite");
  const listPath = join(root, "list.json");
  const githubPath = join(root, "github.json");
  const execLog = join(root, "exec.log");
  const ghLog = join(root, "gh.log");
  const cli = join(root, "codex");
  const gh = join(root, "gh");
  let now = Date.parse("2026-05-01T00:00:00.000Z");
  let database = openFactoryDatabase(databasePath);
  let store = new TaskStore(database, randomUUID, () => new Date(now).toISOString());

  const options = {
    environmentId: "env-synthetic",
    baseBranch: "main",
    codexExecutable: cli,
    githubExecutable: gh,
    qaDispatcher: { dispatchNext: async () => ({ type: "queue_empty" as const }) },
  };

  const setStatus = (status: string) =>
    writeFile(
      listPath,
      JSON.stringify({
        tasks: [
          {
            id: "cloud-publication",
            url: "https://chatgpt.com/codex/tasks/cloud-publication",
            environment_id: options.environmentId,
            status,
          },
        ],
        cursor: null,
      }),
    );

  await setStatus("pending");
  await writeFile(githubPath, "{}");
  await writeFile(ghLog, "");
  await writeFile(
    cli,
    `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] !== "cloud") process.exit(2);
if (args[1] === "list") {
  process.stdout.write(fs.readFileSync(${JSON.stringify(listPath)})); process.exit(0);
}
if (args[1] !== "exec") process.exit(2);
fs.appendFileSync(${JSON.stringify(execLog)}, "exec\\n");
process.stdin.resume();
process.stdin.on("end", () => process.stdout.write("https://chatgpt.com/codex/tasks/cloud-publication\\n"));
`,
  );
  await writeFile(
    gh,
    `#!/usr/bin/env node
const fs = require("node:fs");
const endpoint = process.argv.at(-1);
fs.appendFileSync(${JSON.stringify(ghLog)}, endpoint + "\\n");
const entries = JSON.parse(fs.readFileSync(${JSON.stringify(githubPath)}, "utf8"));
if (entries.error) process.exit(2);
if (entries.malformed) { process.stdout.write("{}"); process.exit(0); }
process.stdout.write(JSON.stringify([entries[endpoint.split("/")[2]] ?? []]));
`,
  );
  await chmod(cli, 0o700);
  await chmod(gh, 0o700);
  store.createTask("publication", {
    source: "cli",
    title: "Synthetic delayed publication",
    description: "Offline process boundary",
    complexity: "S",
    taskTypes: [],
  });
  const started = await new CodexCloudDispatcher(store, options).dispatchNext();

  if (started.type !== "started") {
    throw new Error("No Cloud attempt reserved");
  }

  const attemptId = started.attemptId;
  const branch = "feat/synthetic-delayed-publication";
  const preflightReads = (await readFile(ghLog, "utf8")).split("\n").filter(Boolean).length;

  return {
    get store() {
      return store;
    },
    attemptId,
    preflightReads,
    setStatus,
    advance(milliseconds: number) {
      now += milliseconds;
    },
    restart() {
      database.$client.close();
      database = openFactoryDatabase(databasePath);
      store = new TaskStore(database, randomUUID, () => new Date(now).toISOString());
    },
    reconcile: () => new CodexCloudDispatcher(store, options).reconcile(),
    dispatch: () => new CodexCloudDispatcher(store, options).dispatchNext(),
    setGithub: (entries: GithubFixture) => writeFile(githubPath, JSON.stringify(entries)),
    validPr: () => ({
      html_url: "https://github.com/example-org/client/pull/51",
      state: "open",
      body: "Factory task: publication",
      head: { ref: branch, sha: "a".repeat(40), repo: { full_name: "example-org/client" } },
      base: { repo: { full_name: "example-org/client" } },
    }),
    ghReads: async () => (await readFile(ghLog, "utf8")).split("\n").filter(Boolean).length,
    execCalls: async () => (await readFile(execLog, "utf8")).split("\n").filter(Boolean).length,
    async cleanup(name: string) {
      try {
        const receipt = {
          boundary: "sqlite-and-fake-cli-gh",
          cloud: store.getCloudAttempt(attemptId),
          taskState: store.getTask("publication")?.state,
          execCalls: await this.execCalls(),
          ghReads: await this.ghReads(),
        };

        const directory = join(process.cwd(), "test-results", "codex-cloud-publication");
        await mkdir(directory, { recursive: true });
        await writeFile(join(directory, `${name}-${randomUUID()}.json`), JSON.stringify(receipt));
      } finally {
        database.$client.close();
        await rm(root, { recursive: true, force: true });
      }
    },
  };
}

test("ready absence remains fenced pending, restart keeps grace and cadence, later exact PR completes once", async () => {
  const f = await fixture();

  try {
    // A long coding task does not spend its publication grace.
    f.advance(24 * 60 * 60 * 1000);
    await f.reconcile();
    expect(f.store.getCloudAttempt(f.attemptId)?.publicationDeadlineAt ?? null).toBeNull();
    expect(await f.ghReads()).toBe(f.preflightReads);
    await f.setStatus("ready");
    await f.reconcile();
    const cloud = f.store.getCloudAttempt(f.attemptId);
    expect(cloud?.status).toBe("submitted");
    expect(cloud?.publicationDeadlineAt).toBe("2026-05-02T00:10:00.000Z");
    expect(f.store.getTask("publication")?.state).toBe("implementing");
    expect(f.store.getTask("publication")?.pullRequests).toEqual([]);
    const initialReads = await f.ghReads();
    expect(initialReads).toBeGreaterThan(0);
    f.advance(1000);
    f.restart();
    await f.reconcile();
    expect(f.store.getCloudAttempt(f.attemptId)?.publicationDeadlineAt).toBe(
      cloud?.publicationDeadlineAt,
    );
    expect(await f.ghReads()).toBe(initialReads);
    await f.setGithub({ client: [f.validPr()] });
    f.advance(29_000);
    await f.reconcile();
    expect(f.store.getTask("publication")?.state).toBe("prepped");
    expect(f.store.getTask("publication")?.pullRequests).toEqual([
      expect.objectContaining({
        repository: "client",
        branch: "feat/synthetic-delayed-publication",
        url: "https://github.com/example-org/client/pull/51",
        published: true,
      }),
    ]);
    await f.reconcile();
    expect(await f.dispatch()).toEqual({ type: "queue_empty" });
    expect(await f.execCalls()).toBe(1);
  } finally {
    await f.cleanup("recovery");
  }
}, 30_000);

test("persisted publication expiry quarantines without extra reads or accepting a late PR", async () => {
  const f = await fixture();

  try {
    await f.setStatus("ready");
    await f.reconcile();
    const initialReads = await f.ghReads();
    f.advance(9 * 60 * 1000);
    f.restart();
    await f.reconcile();
    expect(f.store.getCloudAttempt(f.attemptId)?.status).toBe("submitted");
    expect(f.store.getCloudAttempt(f.attemptId)?.publicationDeadlineAt).toBe(
      "2026-05-01T00:10:00.000Z",
    );
    expect(await f.ghReads()).toBe(initialReads * 2 - f.preflightReads);
    f.advance(60_000);
    f.restart();
    await f.reconcile();
    expect(f.store.getCloudAttempt(f.attemptId)?.status).toBe("quarantined");
    expect(f.store.getCloudAttempt(f.attemptId)?.quarantineReason).toBe(
      "publication_observation_expired",
    );
    expect(f.store.getWorkOrderStatus(f.attemptId)).toEqual({
      attemptId: f.attemptId,
      status: "quarantined",
      quarantineReason: "publication_observation_expired",
    });
    expect(await f.ghReads()).toBe(initialReads * 2 - f.preflightReads);
    await f.setGithub({ client: [f.validPr()] });
    await f.reconcile();
    expect(f.store.getTask("publication")?.state).toBe("implementing");
    expect(await f.dispatch()).toEqual({ type: "queue_empty" });
    expect(await f.execCalls()).toBe(1);
  } finally {
    await f.cleanup("expiry");
  }
}, 30_000);

test.each(["malformed", "foreign", "error"] as const)(
  "publication %s is ambiguity, not grace or success, and never resubmits",
  async (failure) => {
    const f = await fixture();

    try {
      await f.setStatus("ready");
      await f.setGithub(
        failure === "foreign"
          ? {
              client: [
                {
                  ...f.validPr(),
                  head: { ...f.validPr().head, repo: { full_name: "foreign/client" } },
                },
              ],
            }
          : { [failure]: true },
      );
      await f.reconcile();
      expect(f.store.getCloudAttempt(f.attemptId)?.status).toBe("quarantined");
      expect(f.store.getCloudAttempt(f.attemptId)?.publicationDeadlineAt ?? null).toBeNull();
      expect(f.store.getTask("publication")?.state).toBe("implementing");
      expect(f.store.getTask("publication")?.pullRequests).toEqual([]);
      f.restart();
      await f.setGithub({ client: [f.validPr()] });
      await f.reconcile();
      expect(await f.dispatch()).toEqual({ type: "queue_empty" });
      expect(await f.execCalls()).toBe(1);
    } finally {
      await f.cleanup(failure);
    }
  },
  30_000,
);
