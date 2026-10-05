import { randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import * as v from "valibot";
import { openFactoryDatabase } from "../persistence/database.ts";
import { TaskStore } from "../persistence/task-store.ts";
import { CodexCloudDispatcher } from "./codex-cloud-dispatcher.ts";

// Failure matrix at synthetic native CLI + SQLite + GitHub owner boundary:
// two-document receipt misread; partial creation retried; config name used as ID;
// missing bounded-list corroboration completes; foreign latest turn/no-turns
// accepted; failed exit hides terminal state; prompt/model omitted; restart
// reinterprets receipt; private status messages persisted.
const environmentId = "synthetic~asenvcfg_123";

async function fixture(mode = "accepted", threadId = "thread-1", turnId = "turn-1") {
  const root = await mkdtemp(join(tmpdir(), "factory-new-cloud-"));
  const path = join(root, "factory.sqlite");
  const statePath = join(root, "state.json");
  const logPath = join(root, "input.json");
  const cli = join(root, "cloud");
  const gh = join(root, "gh");
  let database = openFactoryDatabase(path);
  let store = new TaskStore(database);

  const state = {
    mode,
    listed: true,
    config: mode === "missing-config" ? null : environmentId,
    status: "inProgress",
    turn: turnId,
    pr: false,
    title: "Repair API access",
    titleWrites: 0,
    titleWriteFailure: false,
    actor: "a".repeat(64),
  };

  const save = () => writeFile(statePath, JSON.stringify(state));
  await save();
  await writeFile(
    cli,
    `#!/usr/bin/env node
const fs = require("node:fs");
const s = JSON.parse(fs.readFileSync(${JSON.stringify(statePath)}, "utf8"));
const args = process.argv.slice(2);
const threadId = ${JSON.stringify(threadId)};
const turnId = ${JSON.stringify(turnId)};
if (args[0] === "envs") { console.log(JSON.stringify([{id:${JSON.stringify(environmentId)},name:"synthetic",version_id:"descriptive-only",auth_actor:s.actor}])); process.exit(0); }
if (args[0] === "list") { console.log(JSON.stringify(s.listed ? [{id:threadId,environments:s.config ? [{environmentConfigId:s.config}] : []}] : [])); process.exit(0); }
if (args[0] === "status") {
  if (args[1] !== threadId) process.exit(2);
  console.log(JSON.stringify({id:threadId,url:"https://chatgpt.com/c/"+threadId,status:s.status,turn_id:s.turn,auth_actor:s.actor,messages:[{text:"SYNTHETIC-PRIVATE-NARRATIVE"}]}));
  process.exit(["failed","interrupted"].includes(s.status) ? 1 : 0);
}
if (args[0] !== "exec") process.exit(2);
let prompt = "";
process.stdin.on("data", chunk => prompt += chunk);
process.stdin.on("end", () => {
  if (fs.existsSync(${JSON.stringify(logPath)})) process.exit(3);
  fs.writeFileSync(${JSON.stringify(logPath)},JSON.stringify({args,prompt}));
  const created = {id:threadId,url:"https://chatgpt.com/c/"+threadId,environment:"synthetic",model:"tool-default",auth_actor:s.actor};
  console.log(JSON.stringify(created));
  if (s.mode === "partial") process.exit(1);
  console.log(JSON.stringify({...created,turn_id:s.mode === "bad-receipt" ? "" : turnId,status:"inProgress"},null,2));
});
`,
  );
  await writeFile(
    gh,
    `#!/usr/bin/env node
const fs = require("node:fs");
const s = JSON.parse(fs.readFileSync(${JSON.stringify(statePath)}, "utf8"));
const args = process.argv.slice(2);
if (args[0] === "pr") {
  if (args[2] !== "https://github.com/example-org/client/pull/51") process.exit(2);
  if (args[1] === "view") { console.log(JSON.stringify({title:s.title})); process.exit(0); }
  if (args[1] !== "edit" || s.titleWriteFailure) process.exit(2);
  s.title = args[args.indexOf("--title") + 1];
  s.titleWrites++;
  fs.writeFileSync(${JSON.stringify(statePath)}, JSON.stringify(s));
  process.exit(0);
}
const repo = process.argv.at(-1).split("/")[2];
console.log(JSON.stringify([s.pr && repo === "client" ? [{html_url:"https://github.com/example-org/client/pull/51",state:"open",body:"Factory task: native",head:{ref:"feat/synthetic-native-task",sha:"${"a".repeat(40)}",repo:{full_name:"example-org/client"}},base:{repo:{full_name:"example-org/client"}}}] : []]));
`,
  );
  await chmod(cli, 0o700);
  await chmod(gh, 0o700);

  const options = {
    backend: "codex-new-cloud" as const,
    environmentId,
    baseBranch: "main",
    newCloudExecutable: cli,
    githubExecutable: gh,
    qaDispatcher: { dispatchNext: async () => ({ type: "queue_empty" as const }) },
  };

  store.createTask("native", {
    source: "notion",
    sourceId: "11111111-2222-3333-4444-555555555555",
    externalId: "ECM-3200",
    title: "Synthetic native task",
    description: "Pinned context",
    complexity: "S",
    taskTypes: [],
  });
  const started = await new CodexCloudDispatcher(store, options).dispatchNext();

  if (started.type !== "started") {
    throw new Error("No reservation");
  }

  const attemptId = started.attemptId;

  return {
    state,
    save,
    attemptId,
    get store() {
      return store;
    },
    input: async () =>
      v.parse(
        v.object({ args: v.array(v.string()), prompt: v.string() }),
        JSON.parse(await readFile(logPath, "utf8")),
      ),
    github: async () =>
      v.parse(
        v.object({ title: v.string(), titleWrites: v.number() }),
        JSON.parse(await readFile(statePath, "utf8")),
      ),
    reconcile: () => new CodexCloudDispatcher(store, options).reconcile(),
    restart() {
      database.$client.close();
      database = openFactoryDatabase(path);
      store = new TaskStore(database);
    },
    async cleanup() {
      try {
        const artifact = {
          boundary: "synthetic-native-cli-sqlite-gh",
          cloud: store.getCloudAttempt(attemptId),
          task: store.getTask("native")?.state,
        };

        const directory = join(process.cwd(), "test-results", "codex-new-cloud");
        await mkdir(directory, { recursive: true });
        const serialized = JSON.stringify(artifact);
        expect(serialized).not.toContain("SYNTHETIC-PRIVATE-NARRATIVE");
        await writeFile(join(directory, `${randomUUID()}.json`), serialized);
      } finally {
        database.$client.close();
        await rm(root, { recursive: true, force: true });
      }
    },
  };
}

test("native receipt survives restart and bounded list disappearance; PR remains the output hook", async () => {
  const f = await fixture();

  try {
    expect(f.store.getCloudAttempt(f.attemptId)).toMatchObject({
      backend: "codex-new-cloud",
      cloudTaskId: "thread-1",
      cloudTurnId: "turn-1",
      authActor: "a".repeat(64),
      status: "submitted",
    });
    const input = await f.input();
    expect(input.args).toEqual([
      "exec",
      "--env",
      environmentId,
      "--auth-actor",
      "a".repeat(64),
      "--model",
      "gpt-6.1-sol",
      "--reasoning-effort",
      "high",
      "-",
    ]);
    expect(input.prompt).toContain("You are the software implementation assistant");
    expect(input.prompt).toContain("main");
    expect(input.prompt).toContain("feat/synthetic-native-task");
    expect(input.prompt).toContain(f.attemptId);
    expect(input.prompt).toContain("11111111-2222-3333-4444-555555555555");
    expect(input.prompt).toContain('"externalId":"ECM-3200"');
    expect(input.prompt).not.toContain("websiteParser");
    f.state.listed = false;
    f.restart();
    f.state.status = "completed";
    await f.save();
    await f.reconcile();
    expect(f.store.getCloudAttempt(f.attemptId)?.publicationDeadlineAt).not.toBeNull();
    expect(f.store.getTask("native")?.state).toBe("implementing");
  } finally {
    await f.cleanup();
  }
}, 30_000);

test.each([
  ["Repair API access", "[ECM-3200] Repair API access", 1],
  ["[ECM-3200] Repair API access", "[ECM-3200] Repair API access", 0],
])(
  "native publication correlates title %s before preparing task",
  async (title, expected, writes) => {
    const f = await fixture();

    try {
      f.state.status = "completed";
      f.state.pr = true;
      f.state.title = title;
      await f.save();
      await f.reconcile();
      expect(await f.github()).toMatchObject({ title: expected, titleWrites: writes });
      expect(f.store.getTask("native")?.state).toBe("prepped");
      expect(f.store.getTask("native")?.pullRequests[0]?.url).toBe(
        "https://github.com/example-org/client/pull/51",
      );
    } finally {
      await f.cleanup();
    }
  },
  30_000,
);

test("a failed PR title update cannot prepare the task or resubmit software work", async () => {
  const f = await fixture();

  try {
    f.state.status = "completed";
    f.state.pr = true;
    f.state.titleWriteFailure = true;
    await f.save();
    await f.reconcile();
    expect(f.store.getTask("native")?.state).toBe("implementing");
    expect(f.store.getTask("native")?.pullRequests).toEqual([]);
    expect(f.store.getCloudAttempt(f.attemptId)?.status).toBe("quarantined");
    f.restart();
    await f.reconcile();
    expect(f.store.getQueuedEntries()).toEqual([]);
    expect(await f.github()).toMatchObject({ title: "Repair API access", titleWrites: 0 });
  } finally {
    await f.cleanup();
  }
}, 30_000);

test.each(["partial", "bad-receipt"])(
  "native %s creation remains fenced",
  async (mode) => {
    const f = await fixture(mode);

    try {
      expect(f.store.getCloudAttempt(f.attemptId)?.status).toBe("quarantined");
      await f.reconcile();
      expect(f.store.getQueuedEntries()).toEqual([]);
      expect(f.store.getTask("native")?.state).toBe("implementing");
    } finally {
      await f.cleanup();
    }
  },
  30_000,
);

test.each(["failed", "interrupted", "no-turns", "unknown"])(
  "native %s cannot accept PR or narrative",
  async (status) => {
    const f = await fixture();

    try {
      f.state.status = status;
      f.state.pr = true;
      await f.save();
      await f.reconcile();
      expect(f.store.getCloudAttempt(f.attemptId)?.status).toBe("quarantined");
      expect(f.store.getTask("native")?.state).toBe("implementing");
    } finally {
      await f.cleanup();
    }
  },
  30_000,
);

test("foreign latest turn cannot complete submitted turn", async () => {
  const f = await fixture();

  try {
    f.state.status = "completed";
    f.state.turn = "turn-2";
    f.state.pr = true;
    await f.save();
    await f.reconcile();
    expect(f.store.getCloudAttempt(f.attemptId)?.status).toBe("quarantined");
    expect(f.store.getTask("native")?.state).toBe("implementing");
  } finally {
    await f.cleanup();
  }
}, 30_000);

test("a changed login cannot complete the original Cloud attempt after restart", async () => {
  const f = await fixture();

  try {
    f.state.actor = "b".repeat(64);
    f.state.status = "completed";
    f.state.pr = true;
    await f.save();
    f.restart();
    await f.reconcile();
    expect(f.store.getCloudAttempt(f.attemptId)?.status).toBe("quarantined");
    expect(f.store.getTask("native")?.state).toBe("implementing");
    expect(f.store.getCloudAttempt(f.attemptId)?.authActor).toBe("a".repeat(64));
  } finally {
    await f.cleanup();
  }
}, 30_000);

test("missing configuration corroboration recovers but fails closed", async () => {
  const f = await fixture("missing-config");

  try {
    f.state.status = "completed";
    f.state.pr = true;
    await f.save();
    await f.reconcile();
    expect(f.store.getTask("native")?.state).toBe("implementing");
    expect(f.store.getCloudAttempt(f.attemptId)?.status).toBe("submitted");
    f.state.config = environmentId;
    await f.save();
    f.restart();
    await f.reconcile();
    expect(f.store.getTask("native")?.state).toBe("prepped");
  } finally {
    await f.cleanup();
  }
}, 30_000);

// Provider IDs are opaque, not UUIDs. These synthetic tokens protect safe
// argv/URL handling without asserting an observed provider naming convention.
test.each([
  ["opaque~.token", "turn~.token", "submitted"],
  ["-option", "turn-1", "quarantined"],
  ["thread-1", "-option", "quarantined"],
  ["thread with space", "turn-1", "quarantined"],
  ["a".repeat(513), "turn-1", "quarantined"],
])(
  "native opaque ID boundary: %s / %s",
  async (threadId, turnId, status) => {
    const f = await fixture("accepted", threadId, turnId);

    try {
      expect(f.store.getCloudAttempt(f.attemptId)?.status).toBe(status);
      f.state.status = "completed";
      f.state.pr = true;
      await f.save();
      await f.reconcile();
      expect(f.store.getTask("native")?.state).toBe(
        status === "submitted" ? "prepped" : "implementing",
      );
    } finally {
      await f.cleanup();
    }
  },
  30_000,
);
