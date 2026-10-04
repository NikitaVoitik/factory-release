import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
  const root = await mkdtemp(join(tmpdir(), "cloud-model-pins-"));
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
