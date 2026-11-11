import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import * as v from "valibot";
import { openFactoryDatabase } from "../persistence/database.ts";
import { CloudConversationStore } from "../persistence/cloud-conversation-store.ts";
import { CloudConversationRunner } from "./cloud-conversation-runner.ts";
import { parseAgentConfigSnapshot, type AgentConfig } from "./agent-config.ts";

// Primary owner: real subprocess arguments + SQLite + captured role settings.
// Failures: model edits change existing pins; saved role prose hides current
// guidance on resume; Cloud sees host paths instead of skill/reference contents.
test("Cloud keeps model pins but refreshes guidance on every conversation turn", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cloud-model-pins-")));
  const database = openFactoryDatabase(join(root, "factory.sqlite"));
  const store = new CloudConversationStore(database);
  const configRoot = join(root, "agents");
  const cli = join(root, "cloud");
  const log = join(root, "calls.jsonl");
  const guidance = join(root, "guidance");
  const promptsLog = join(root, "prompts.jsonl");

  const config: AgentConfig = {
    instructions: "Synthetic software role.",
    codex: {
      executable: "codex",
      model: null,
      reasoningEffort: null,
      mcps: { enabled: [], disabled: [] },
      plugins: { enabled: [], disabled: [] },
    },
    workspace: "product-software",
    invocations: { conversation: { input: "message", completion: "reply" } },
  };

  try {
    await mkdir(join(configRoot, "software"), { recursive: true });
    await mkdir(join(guidance, "qa"), { recursive: true });
    await mkdir(join(guidance, "software"), { recursive: true });
    await mkdir(join(guidance, "skills", "design", "references"), { recursive: true });
    await writeFile(join(guidance, "shared.md"), "SHARED_CURRENT_ONE");
    await writeFile(join(guidance, "qa", "playbook.md"), "QA_CURRENT");
    await writeFile(join(guidance, "software", "playbook.md"), "SOFTWARE_CURRENT_ONE");
    await writeFile(
      join(guidance, "skills", "design", "SKILL.md"),
      '---\nname: design\ndescription: "Design checks."\n---\nCLOUD_SKILL_CONTENT',
    );
    await writeFile(
      join(guidance, "skills", "design", "references", "cases.md"),
      "CLOUD_REFERENCE_CONTENT",
    );
    vi.stubEnv("FACTORY_GUIDANCE_ROOT", guidance);
    vi.stubEnv("FACTORY_AGENT_RUN_ROOT", root);
    vi.stubEnv("FACTORY_AGENT_SESSION_BUCKET", "");
    vi.stubEnv("FACTORY_AGENT_SESSION_REGION", "");
    vi.stubEnv("CODEX_HOME", join(root, "absent-credentials"));
    await writeFile(join(configRoot, "software/config.json"), JSON.stringify(config));
    await writeFile(
      cli,
      `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args)+"\\n");
const actor = "${"a".repeat(64)}";
const env = "synthetic-config";
const receipt = id => ({id,url:"https://chatgpt.com/c/"+id,auth_actor:actor,environment_id:env});
if (args[0]==="envs") console.log(JSON.stringify([{id:env,name:"synthetic",auth_actor:actor}]));
else if (args[0]==="conversation-create") {
  const n = fs.readFileSync(${JSON.stringify(log)},"utf8").split("\\n").filter(l=>l && JSON.parse(l)[0]==="conversation-create").length;
  console.log(JSON.stringify(receipt("thread-"+n)));
} else if (args[0]==="conversation-continue") {
  let prompt = "";
  process.stdin.on("data", chunk => {prompt += chunk;});
  process.stdin.resume();
  process.stdin.on("end",()=>{
    fs.appendFileSync(${JSON.stringify(promptsLog)}, JSON.stringify(prompt)+"\\n");
    const n = fs.readFileSync(${JSON.stringify(log)},"utf8").split("\\n").filter(l=>l && JSON.parse(l)[0]==="conversation-continue").length;
    console.log(JSON.stringify({...receipt(args[1]),turn_id:"turn-"+n,status:"completed"}));
  });
} else if (args[0]==="conversation-turn") {
  console.log(JSON.stringify({...receipt(args[1]),turn_id:args[2],status:"completed",reply:"Synthetic reply."}));
} else process.exit(2);
`,
    );
    await chmod(cli, 0o700);

    const options = {
      environmentId: "synthetic-config",
      baseBranch: "main",
      executable: cli,
      agentConfigRoot: configRoot,
    };

    const original = await new CloudConversationRunner(store, options).start(
      "software",
      "Original defaults",
      "slack-old",
    );

    config.codex.model = "gpt-6.1-sol";
    config.codex.reasoningEffort = "high";
    await writeFile(join(configRoot, "software/config.json"), JSON.stringify(config));
    await writeFile(join(guidance, "shared.md"), "SHARED_CURRENT_TWO");
    await writeFile(join(guidance, "software", "playbook.md"), "SOFTWARE_CURRENT_TWO");

    const pinned = await new CloudConversationRunner(store, options).start(
      "software",
      "New pinned request",
      "slack-new",
    );

    // A fresh runner reads durable session configuration, not the edited file.
    await new CloudConversationRunner(store, options).continue(
      original.conversationId,
      "Old follow-up",
      "software",
      "slack-old",
    );
    await new CloudConversationRunner(store, options).continue(
      pinned.conversationId,
      "Pinned follow-up",
      "software",
      "slack-new",
    );

    const calls = (await readFile(log, "utf8"))
      .trim()
      .split("\n")
      .map((line) => v.parse(v.array(v.string()), JSON.parse(line)));

    const turns = calls.filter((args) => args[0] === "conversation-continue");
    expect(turns).toHaveLength(4);

    const prompts = (await readFile(promptsLog, "utf8"))
      .trim()
      .split("\n")
      .map((line) => v.parse(v.string(), JSON.parse(line)));

    expect(prompts).toHaveLength(4);
    expect(prompts[0]).toContain("SHARED_CURRENT_ONE");

    for (const prompt of prompts.slice(1)) {
      expect(prompt).toContain("SHARED_CURRENT_TWO");
      expect(prompt).toContain("SOFTWARE_CURRENT_TWO");
      expect(prompt).not.toContain("SHARED_CURRENT_ONE");
    }

    for (const prompt of prompts) {
      expect(prompt).toContain("CLOUD_SKILL_CONTENT");
      expect(prompt).toContain("CLOUD_REFERENCE_CONTENT");
      expect(prompt).not.toContain("Synthetic software role.");
      expect(prompt).not.toContain(guidance);
    }

    // Opening turns state repository authority; land-only repositories get no new work.
    for (const prompt of prompts.slice(0, 2)) {
      expect(prompt).toContain(
        "Land-only repositories (land skill only, no new work): example-org/product-landing.",
      );
      expect(prompt).toMatch(/^Approved repositories: (?!.*product-landing).*\.$/mu);
    }

    const oldTurns = turns.filter((args) => args[1] === "thread-1");
    const pinnedTurns = turns.filter((args) => args[1] === "thread-2");
    expect(oldTurns).toHaveLength(2);
    expect(pinnedTurns).toHaveLength(2);

    for (const args of oldTurns) {
      expect(args).not.toContain("--model");
      expect(args).not.toContain("--reasoning-effort");
    }

    for (const args of pinnedTurns) {
      expect(args.slice(args.indexOf("--model"), args.indexOf("--model") + 2)).toEqual([
        "--model",
        "gpt-6.1-sol",
      ]);
      expect(
        args.slice(args.indexOf("--reasoning-effort"), args.indexOf("--reasoning-effort") + 2),
      ).toEqual(["--reasoning-effort", "high"]);
    }

    expect(
      parseAgentConfigSnapshot(
        "software",
        store.getBySourceRef("slack-old")?.configSnapshot ?? "{}",
      ).codex,
    ).toMatchObject({ model: null, reasoningEffort: null });
    expect(
      parseAgentConfigSnapshot(
        "software",
        store.getBySourceRef("slack-new")?.configSnapshot ?? "{}",
      ).codex,
    ).toMatchObject({ model: "gpt-6.1-sol", reasoningEffort: "high" });
    const artifacts = join(process.cwd(), "test-results", "cloud-model-pins");
    await mkdir(artifacts, { recursive: true });
    await writeFile(join(artifacts, `${root.split("/").at(-1)}.json`), JSON.stringify({ turns }));
  } finally {
    vi.unstubAllEnvs();
    database.$client.close();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

// Failures: images reach the bridge as something other than private files with
// their exact bytes; copies outlive the submission; invalid bytes reach Cloud.
test("Cloud turns hand images to the bridge as private files removed after submission", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cloud-images-")));
  const database = openFactoryDatabase(join(root, "factory.sqlite"));
  const store = new CloudConversationStore(database);
  const configRoot = join(root, "agents");
  const cli = join(root, "cloud");
  const log = join(root, "images.jsonl");
  const png = Buffer.concat([Buffer.from("\x89PNG\r\n\x1a\n", "latin1"), Buffer.from("one")]);
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 2]);

  const config: AgentConfig = {
    instructions: "Synthetic software role.",
    codex: {
      executable: "codex",
      model: null,
      reasoningEffort: null,
      mcps: { enabled: [], disabled: [] },
      plugins: { enabled: [], disabled: [] },
    },
    workspace: "product-software",
    invocations: { conversation: { input: "message", completion: "reply" } },
  };

  try {
    await mkdir(join(configRoot, "software"), { recursive: true });
    await writeFile(join(configRoot, "software/config.json"), JSON.stringify(config));
    vi.stubEnv("FACTORY_AGENT_RUN_ROOT", root);
    vi.stubEnv("FACTORY_AGENT_SESSION_BUCKET", "");
    vi.stubEnv("FACTORY_AGENT_SESSION_REGION", "");
    vi.stubEnv("CODEX_HOME", join(root, "absent-credentials"));
    await writeFile(
      cli,
      `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const actor = "${"a".repeat(64)}";
const env = "synthetic-config";
const receipt = id => ({id,url:"https://chatgpt.com/c/"+id,auth_actor:actor,environment_id:env});
if (args[0]==="envs") console.log(JSON.stringify([{id:env,name:"synthetic",auth_actor:actor}]));
else if (args[0]==="conversation-create") console.log(JSON.stringify(receipt("thread-1")));
else if (args[0]==="conversation-continue") {
  const images = args.flatMap((arg, i) => arg === "--image" ? [args[i + 1]] : []);
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(images.map(path => ({
    path,
    mode: (fs.statSync(path).mode & 0o777).toString(8),
    bytes: fs.readFileSync(path).toString("base64"),
  })))+"\\n");
  process.stdin.resume();
  process.stdin.on("end",()=>console.log(JSON.stringify({...receipt(args[1]),turn_id:"turn-1",status:"completed"})));
} else if (args[0]==="conversation-turn") {
  console.log(JSON.stringify({...receipt(args[1]),turn_id:args[2],status:"completed",reply:"Seen."}));
} else process.exit(2);
`,
    );
    await chmod(cli, 0o700);

    const runner = new CloudConversationRunner(store, {
      environmentId: "synthetic-config",
      baseBranch: "main",
      executable: cli,
      agentConfigRoot: configRoot,
    });

    await expect(
      runner.start("software", "Not an image", "slack-invalid", [
        { name: "fake.png", bytes: Buffer.from("text") },
      ]),
    ).rejects.toThrow("Cloud conversation image is invalid");
    expect(store.getBySourceRef("slack-invalid")).toBeUndefined();

    const result = await runner.start("software", "Look at these", "slack-images", [
      { name: "screen.png", bytes: png },
      { name: "photo.jpg", bytes: jpeg },
    ]);

    expect(result.reply).toBe("Seen.");

    const [submitted] = (await readFile(log, "utf8"))
      .trim()
      .split("\n")
      .map((line) =>
        v.parse(
          v.array(v.object({ path: v.string(), mode: v.string(), bytes: v.string() })),
          JSON.parse(line),
        ),
      );

    expect(submitted?.map(({ mode, bytes }) => ({ mode, bytes }))).toEqual([
      { mode: "600", bytes: png.toString("base64") },
      { mode: "600", bytes: jpeg.toString("base64") },
    ]);

    await Promise.all(
      (submitted ?? []).map((image) => expect(readFile(image.path)).rejects.toThrow("ENOENT")),
    );
  } finally {
    vi.unstubAllEnvs();
    database.$client.close();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

// Failure inventory before implementation: child exit/signal/spawn/timeout/limit;
// JSON/schema/identity/result validation; provider terminal failure/deadline;
// accepted/complete/block persistence; auxiliary allocation/redaction/publication.
// This owner workflow proves result-reading and finalization using real children,
// real SQLite triggers and the real private publisher, not a diagnostic mock.
/* eslint-disable vitest/no-conditional-expect -- each real workflow mode has a distinct public result */
test.each([
  "exit",
  "malformed",
  "identity",
  "provider",
  "complete-db",
  "block-db",
  "success",
] as const)(
  "Cloud result diagnostics retain exact identity without resubmission: %s",
  async (scenario) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "cloud-result-diagnostics-")));
    const database = openFactoryDatabase(join(root, "factory.sqlite"));
    const store = new CloudConversationStore(database);
    const id = randomUUID();
    const cli = join(root, "cloud");
    const callsPath = join(root, "calls.jsonl");
    const secret = "synthetic-cloud-credential-79241";

    const config: AgentConfig = {
      instructions: "Synthetic role",
      codex: {
        executable: "codex",
        model: null,
        reasoningEffort: null,
        mcps: { enabled: [], disabled: [] },
        plugins: { enabled: [], disabled: [] },
      },
      workspace: "product-software",
      invocations: { conversation: { input: "message", completion: "reply" } },
    };

    const bucket = await privateBucket();
    const { objects, operations } = bucket;

    try {
      stubPrivateDiagnostics(root, bucket.endpoint, secret);
      store.create(
        id,
        "synthetic-source",
        "software",
        JSON.stringify(config),
        "synthetic-env",
        "a".repeat(64),
      );
      store.created(id, "remote-thread");

      if (scenario === "complete-db") {
        database.$client.exec(
          "CREATE TRIGGER fail_complete BEFORE UPDATE OF status ON cloud_conversation_turns WHEN NEW.status = 'completed' BEGIN SELECT RAISE(ABORT, 'synthetic database failure'); END;",
        );
      }

      if (scenario === "block-db") {
        database.$client.exec(
          "CREATE TRIGGER fail_block BEFORE UPDATE OF status ON cloud_conversations WHEN NEW.status = 'blocked' BEGIN SELECT RAISE(ABORT, 'synthetic block failure'); END;",
        );
      }

      await writeFile(
        cli,
        `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(callsPath)}, JSON.stringify(args[0])+"\\n");
const receipt = {id:"remote-thread",url:"https://chatgpt.com/c/remote-thread",auth_actor:"${"a".repeat(64)}",environment_id:"synthetic-env"};
if (args[0]==="envs") console.log(JSON.stringify([{id:"synthetic-env",name:"synthetic",auth_actor:receipt.auth_actor}]));
else if(args[0]==="conversation-continue") { process.stdin.resume(); process.stdin.on("end",()=>console.log(JSON.stringify({...receipt,turn_id:"remote-turn",status:"inProgress"}))); }
else if(args[0]==="conversation-turn") {
  console.error("ordinary-result-marker ${secret}");
  const scenario = ${JSON.stringify(scenario)};
  if(scenario==="exit" || scenario==="block-db") process.exit(7);
  else if(scenario==="malformed") console.log("{invalid");
  else console.log(JSON.stringify({...receipt,turn_id:scenario==="identity" ? "wrong-turn":"remote-turn",status:scenario==="provider" ? "failed":"completed",reply:scenario==="provider" ? null:"Synthetic final reply"}));
} else process.exit(2);
`,
      );
      await chmod(cli, 0o700);

      const run = new CloudConversationRunner(store, {
        environmentId: "synthetic-env",
        baseBranch: "main",
        executable: cli,
      }).continue(`cloud:${id}`, "Synthetic request", "software", "synthetic-source");

      if (scenario === "success") {
        await expect(run).resolves.toEqual({
          conversationId: `cloud:${id}`,
          reply: "Synthetic final reply",
        });
      } else {
        await expect(run).rejects.toThrow(
          scenario === "block-db"
            ? "synthetic block failure"
            : `Cloud software conversation ${id} blocked; inspect its saved receipts before any further submission`,
        );
      }

      const calls = (await readFile(callsPath, "utf8"))
        .trim()
        .split("\n")
        .map((line) => v.parse(v.string(), JSON.parse(line)));

      expect(calls.filter((call) => call === "conversation-continue")).toHaveLength(1);
      expect(calls.filter((call) => call === "conversation-turn")).toHaveLength(1);
      expect(store.get(id)?.status).toBe(
        scenario === "success" ? "idle" : scenario === "block-db" ? "running" : "blocked",
      );
      expect(objects).toHaveLength(1);

      const bundle = publishedBundle(objects[0]);

      expect(bundle.cloudTrace.identity).toMatchObject({
        factoryConversationId: id,
        remoteThreadId: "remote-thread",
        remoteTurnId: "remote-turn",
      });
      expect(store.getTurn(bundle.cloudTrace.identity.factoryTurnId)?.cloudTurnId).toBe(
        "remote-turn",
      );
      expect(bundle.stderr).toContain("ordinary-result-marker");
      expect(objects[0].toString()).not.toContain(secret);

      const category = {
        exit: "cli-nonzero",
        malformed: "json",
        identity: "identity",
        provider: "provider-terminal",
        "complete-db": "database",
        "block-db": "database",
        success: null,
      }[scenario];

      expect(bundle.cloudTrace.stages).toContainEqual(
        expect.objectContaining({
          stage:
            scenario === "complete-db"
              ? "complete"
              : scenario === "block-db"
                ? "block"
                : scenario === "provider"
                  ? "wait"
                  : "read",
          category,
        }),
      );
      expect(bundle.cloudTrace.providerStatus).toBe(
        ["success", "complete-db"].includes(scenario)
          ? "completed"
          : scenario === "provider"
            ? "failed"
            : null,
      );
      expect(bundle.cloudTrace.outcome).toBe(scenario === "success" ? "completed" : "failed");
      expect(operations.filter((operation) => operation.startsWith("PUT"))).toHaveLength(1);
      const diagnosticDirectories = await readdir(join(root, "invocation-diagnostics"));

      const publication = await readFile(
        join(root, "invocation-diagnostics", diagnosticDirectories[0], "publication.json"),
        "utf8",
      );

      expect(publication).not.toContain("ordinary-result-marker");
      expect(publication).not.toContain(secret);
      const artifacts = join(process.cwd(), "test-results", "cloud-result-diagnostics");
      await mkdir(artifacts, { recursive: true });
      await writeFile(
        join(artifacts, `${scenario}.json`),
        JSON.stringify({ scenario, trace: bundle.cloudTrace, calls, operations }, null, 2),
      );
    } finally {
      vi.unstubAllEnvs();
      await bucket.close();
      database.$client.close();
      await rm(root, { recursive: true, force: true });
    }
  },
  30_000,
);

// Failure inventory before implementation: create child exit (a safe bridge code on
// stderr), malformed receipt, receipt identity, environment drift after the receipt,
// block persistence. Before this, a failed start left no trace: the bridge code was
// discarded and diagnostics began at the first turn. Creation and its first turn now
// share one trace, so an operator can name the failing step from the private bundle.
test.each([
  "create-exit",
  "create-malformed",
  "create-identity",
  "environment-changed",
  "block-db",
  "success",
] as const)(
  "Cloud creation diagnostics name the failing step without resubmission: %s",
  async (scenario) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "cloud-creation-diagnostics-")));
    const database = openFactoryDatabase(join(root, "factory.sqlite"));
    const store = new CloudConversationStore(database);
    const configRoot = join(root, "agents");
    const cli = join(root, "cloud");
    const callsPath = join(root, "calls.jsonl");
    const secret = "synthetic-cloud-credential-50117";

    const config: AgentConfig = {
      instructions: "Synthetic role",
      codex: {
        executable: "codex",
        model: null,
        reasoningEffort: null,
        mcps: { enabled: [], disabled: [] },
        plugins: { enabled: [], disabled: [] },
      },
      workspace: "product-software",
      invocations: { conversation: { input: "message", completion: "reply" } },
    };

    const bucket = await privateBucket();
    const { objects } = bucket;

    try {
      stubPrivateDiagnostics(root, bucket.endpoint, secret);
      await mkdir(join(configRoot, "software"), { recursive: true });
      await writeFile(join(configRoot, "software/config.json"), JSON.stringify(config));

      if (scenario === "block-db") {
        database.$client.exec(
          "CREATE TRIGGER fail_block BEFORE UPDATE OF status ON cloud_conversations WHEN NEW.status = 'blocked' BEGIN SELECT RAISE(ABORT, 'synthetic block failure'); END;",
        );
      }

      await writeFile(
        cli,
        `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(callsPath)}, JSON.stringify(args[0])+"\\n");
const scenario = ${JSON.stringify(scenario)};
const receipt = {id:"remote-thread",url:"https://chatgpt.com/c/remote-thread",auth_actor:"${"a".repeat(64)}",environment_id:"synthetic-env"};
if (args[0]==="envs") console.log(JSON.stringify([{id:"synthetic-env",name:"synthetic",auth_actor:receipt.auth_actor}]));
else if(args[0]==="conversation-create") {
  console.error("environment-not-ready ${secret}");
  if(scenario==="create-exit" || scenario==="block-db") process.exit(1);
  else if(scenario==="create-malformed") console.log("{invalid");
  else if(scenario==="create-identity") console.log(JSON.stringify({...receipt,auth_actor:"${"b".repeat(64)}"}));
  else if(scenario==="environment-changed") console.log(JSON.stringify({...receipt,environment_id:"other-env"}));
  else console.log(JSON.stringify(receipt));
}
else if(args[0]==="conversation-continue") { process.stdin.resume(); process.stdin.on("end",()=>console.log(JSON.stringify({...receipt,turn_id:"remote-turn",status:"inProgress"}))); }
else if(args[0]==="conversation-turn") console.log(JSON.stringify({...receipt,turn_id:"remote-turn",status:"completed",reply:"Synthetic final reply"}));
else process.exit(2);
`,
      );
      await chmod(cli, 0o700);

      const run = new CloudConversationRunner(store, {
        environmentId: "synthetic-env",
        baseBranch: "main",
        executable: cli,
        agentConfigRoot: configRoot,
      }).start("software", "Synthetic request", "synthetic-source");

      const settled = await run.then(
        (value) => ({ value }),
        (error: Error) => ({ error: error.message }),
      );

      const record = store.getBySourceRef("synthetic-source");

      if (!record) {
        throw new Error("Missing creation intent");
      }

      expect(settled).toEqual(
        scenario === "success"
          ? { value: { conversationId: `cloud:${record.id}`, reply: "Synthetic final reply" } }
          : {
              error:
                scenario === "block-db"
                  ? "synthetic block failure"
                  : `Cloud software conversation ${record.id} blocked; inspect its saved receipts before any further submission`,
            },
      );

      const remoteThreadId = ["environment-changed", "success"].includes(scenario)
        ? "remote-thread"
        : null;

      expect(record).toMatchObject({
        status: scenario === "success" ? "idle" : scenario === "block-db" ? "creating" : "blocked",
        cloudThreadId: remoteThreadId,
      });

      const calls = (await readFile(callsPath, "utf8"))
        .trim()
        .split("\n")
        .map((line) => v.parse(v.string(), JSON.parse(line)));

      expect(calls.filter((call) => call === "conversation-create")).toHaveLength(1);
      expect(calls.filter((call) => call === "conversation-continue")).toHaveLength(
        scenario === "success" ? 1 : 0,
      );

      // One logical turn, one trace: creation is not a separate invocation.
      expect(await readdir(join(root, "invocation-diagnostics"))).toHaveLength(1);
      expect(objects).toHaveLength(1);
      const bundle = publishedBundle(objects[0]);

      expect(bundle.cloudTrace.identity).toMatchObject({
        factoryConversationId: record.id,
        remoteThreadId,
        remoteTurnId: scenario === "success" ? "remote-turn" : null,
      });

      const failing = {
        "create-exit": { stage: "create", category: "cli-nonzero" },
        "create-malformed": { stage: "create", category: "json" },
        "create-identity": { stage: "create", category: "identity" },
        "environment-changed": { stage: "corroborate", category: "identity" },
        "block-db": { stage: "block", category: "database" },
        success: { stage: "complete", category: null },
      }[scenario];

      const created = {
        "create-exit": "cli-nonzero",
        "create-malformed": "json",
        "create-identity": "identity",
        "environment-changed": null,
        "block-db": "cli-nonzero",
        success: null,
      }[scenario];

      expect(bundle.cloudTrace.stages[0]).toEqual(
        expect.objectContaining({ stage: "create", category: created }),
      );
      expect(bundle.cloudTrace.stages).toContainEqual(expect.objectContaining(failing));
      expect(bundle.cloudTrace.outcome).toBe(scenario === "success" ? "completed" : "failed");
      // The bridge's fixed failure code is the operator's answer to "why".
      expect(bundle.stderr).toContain("environment-not-ready");
      expect(objects[0].toString()).not.toContain(secret);

      const artifacts = join(process.cwd(), "test-results", "cloud-creation-diagnostics");
      await mkdir(artifacts, { recursive: true });
      await writeFile(
        join(artifacts, `${scenario}.json`),
        JSON.stringify({ scenario, trace: bundle.cloudTrace, calls }, null, 2),
      );
    } finally {
      vi.unstubAllEnvs();
      await bucket.close();
      database.$client.close();
      await rm(root, { recursive: true, force: true });
    }
  },
  30_000,
);

/** Private S3 double: records each upload so tests read the published diagnostic bundle. */
async function privateBucket() {
  const objects: Buffer[] = [];
  const operations: string[] = [];

  const server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? "/", "http://fixture");
      operations.push(`${request.method} ${url.search}`);

      if (url.searchParams.has("publicAccessBlock")) {
        response.end(
          "<PublicAccessBlockConfiguration><BlockPublicAcls>true</BlockPublicAcls><IgnorePublicAcls>true</IgnorePublicAcls><BlockPublicPolicy>true</BlockPublicPolicy><RestrictPublicBuckets>true</RestrictPublicBuckets></PublicAccessBlockConfiguration>",
        );
      } else if (url.searchParams.has("encryption")) {
        response.end(
          "<ServerSideEncryptionConfiguration><Rule><ApplyServerSideEncryptionByDefault><SSEAlgorithm>AES256</SSEAlgorithm></ApplyServerSideEncryptionByDefault></Rule></ServerSideEncryptionConfiguration>",
        );
      } else if (request.method === "PUT") {
        const chunks: Buffer[] = [];

        for await (const chunk of request) {
          if (!Buffer.isBuffer(chunk)) {
            throw new Error("Invalid fixture request");
          }

          chunks.push(chunk);
        }

        objects.push(Buffer.concat(chunks));
        response.writeHead(200, { etag: '"fixture"' }).end();
      } else {
        response.writeHead(200).end(objects[0]);
      }
    })().catch(() => response.writeHead(500).end());
  });

  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();

  if (!address || !(address instanceof Object)) {
    throw new Error("Missing fixture address");
  }

  return {
    objects,
    operations,
    endpoint: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
}

function stubPrivateDiagnostics(root: string, endpoint: string, secret: string) {
  vi.stubEnv("AWS_ENDPOINT_URL_S3", endpoint);
  vi.stubEnv("AWS_ACCESS_KEY_ID", "synthetic-access");
  vi.stubEnv("AWS_SECRET_ACCESS_KEY", secret);
  vi.stubEnv("AWS_EC2_METADATA_DISABLED", "true");
  vi.stubEnv("FACTORY_AGENT_SESSION_BUCKET", "private-sessions");
  vi.stubEnv("FACTORY_AGENT_SESSION_REGION", "us-east-2");
  vi.stubEnv("FACTORY_AGENT_RUN_ROOT", root);
  vi.stubEnv("CODEX_HOME", join(root, "absent-credentials"));
}

function publishedBundle(object: Buffer) {
  return v.parse(
    v.object({
      cloudTrace: v.object({
        identity: v.object({
          factoryConversationId: v.string(),
          factoryTurnId: v.string(),
          remoteThreadId: v.nullable(v.string()),
          remoteTurnId: v.nullable(v.string()),
        }),
        stages: v.array(v.object({ stage: v.string(), category: v.nullable(v.string()) })),
        providerStatus: v.nullable(v.string()),
        outcome: v.string(),
      }),
      stderr: v.string(),
    }),
    JSON.parse(object.toString()),
  );
}
