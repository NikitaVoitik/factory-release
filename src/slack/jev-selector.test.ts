import { mkdtemp, mkdir, writeFile, readFile, rm, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as v from "valibot";
import { expect, it } from "vitest";
import { JevSelector } from "./jev-selector.ts";

it("selects only text-capable agents including QA using isolated Codex CLI and strict output", async () => {
  const root = await mkdtemp(join(tmpdir(), "jev-test-"));

  try {
    const configs = join(root, "agents");
    const runs = join(root, "runs");
    const capture = join(root, "capture.json");
    const executable = join(root, "codex");
    await mkdir(configs);
    await Promise.all(
      ["qa", "software", "specialist", "reviewer", "skills"].map((name) =>
        mkdir(join(configs, name)),
      ),
    );
    await mkdir(runs);
    await writeFile(
      executable,
      `#!${process.execPath}
const fs = require("node:fs");
let prompt = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => prompt += chunk);
process.stdin.on("end", () => {
  const args = process.argv.slice(2);
  const schema = JSON.parse(fs.readFileSync(args[args.indexOf("--output-schema") + 1], "utf8"));
  fs.writeFileSync(${JSON.stringify(capture)}, JSON.stringify({args, prompt, schema, environment: process.env}));
  fs.writeFileSync(args[args.indexOf("--output-last-message") + 1], fs.readFileSync(${JSON.stringify(join(root, "response"))}));
  process.exit(fs.readFileSync(${JSON.stringify(join(root, "exit"))}, "utf8") === "0" ? 0 : 1);
});
`,
      { mode: 0o700 },
    );

    const codex = {
      executable,
      model: null,
      reasoningEffort: null,
      mcps: { enabled: [], disabled: [] },
      plugins: { enabled: [], disabled: [] },
    };

    await writeFile(
      join(configs, "qa/config.json"),
      JSON.stringify({
        codex,
        workspace: "product-qa",
        invocations: {
          "structured-qa": { input: "qa-task-snapshot", completion: "qa-evidence-report" },
          conversation: { input: "message", completion: "reply" },
        },
      }),
    );

    const specialist = {
      instructions: "Research",
      codex,
      workspace: "scratch",
      invocations: { conversation: { input: "message", completion: "reply" } },
    };

    await writeFile(join(configs, "specialist/config.json"), JSON.stringify(specialist));
    await writeFile(
      join(configs, "software/config.json"),
      JSON.stringify({
        ...specialist,
        workspace: "product-software",
        invocations: {
          "structured-software": { input: "software-task-snapshot", completion: "github-pr" },
        },
      }),
    );
    await writeFile(
      join(configs, "reviewer/config.json"),
      JSON.stringify({
        instructions: "Alternate structured QA",
        codex,
        workspace: "product-qa",
        invocations: {
          "structured-qa": { input: "qa-task-snapshot", completion: "qa-evidence-report" },
        },
      }),
    );
    await writeFile(join(root, "exit"), "0");
    await writeFile(join(root, "response"), '{"agent":"qa"}');

    const selector = new JevSelector({
      agentConfigRoot: configs,
      codex,
      environment: {
        PATH: process.env.PATH,
        HOME: root,
        FACTORY_AGENT_RUN_ROOT: runs,
        SLACK_BOT_TOKEN: "synthetic-private",
        SLACK_APP_TOKEN: "synthetic-private",
        FACTORY_AGENT_ALLOW_ENV: "SLACK_BOT_TOKEN,SLACK_APP_TOKEN",
      },
    });

    expect(await selector.select("Verify the release")).toBe("qa");

    const captured = v.parse(
      v.object({
        prompt: v.string(),
        args: v.array(v.string()),
        environment: v.record(v.string(), v.string()),
        schema: v.object({
          properties: v.object({
            agent: v.strictObject({
              type: v.literal("string"),
              enum: v.array(v.string()),
            }),
          }),
        }),
      }),
      JSON.parse(await readFile(capture, "utf8")),
    );

    expect(captured.prompt).toContain("Verify the release");
    expect(captured.prompt).toContain('"name":"qa","description":"qa"');
    expect(captured.schema.properties.agent.enum).toEqual(["qa", "specialist"]);
    expect(captured.prompt).toContain('"name":"specialist"');
    expect(captured.prompt).toContain(
      "For greetings, small talk or unclear intent, prefer software when eligible",
    );
    expect(captured.prompt).toContain(
      "For testing and verification requests, prefer QA when eligible",
    );
    expect(captured.prompt).not.toContain('"name":"software"');
    expect(captured.prompt).not.toContain('"name":"reviewer"');
    expect(captured.args).toContain("--ephemeral");
    expect(captured.args).toContain("--output-schema");
    expect(captured.environment.SLACK_BOT_TOKEN).toBeUndefined();
    expect(captured.environment.SLACK_APP_TOKEN).toBeUndefined();

    const unavailable = new JevSelector({
      agentConfigRoot: configs,
      codex,
      environment: { PATH: process.env.PATH, HOME: root, FACTORY_AGENT_RUN_ROOT: runs },
      isAvailable: (agent) => agent.name !== "qa",
    });

    await expect(unavailable.select("Verify")).rejects.toThrow(/selection/i);
    // Eligibility is refreshed, not a stale startup snapshot.
    await rm(join(configs, "qa/config.json"));
    await expect(selector.select("Verify")).rejects.toThrow(/selection/i);
    // Text-capable QA remains selectable even without a structured-run backend.
    await writeFile(join(configs, "qa/config.json"), JSON.stringify(specialist));
    expect(await selector.select("Explain QA")).toBe("qa");
    await writeFile(
      join(configs, "qa/config.json"),
      JSON.stringify({
        ...specialist,
        workspace: "product-qa",
        invocations: {
          "structured-qa": { input: "qa-task-snapshot", completion: "qa-evidence-report" },
        },
      }),
    );
    await expect(selector.select("Verify")).rejects.toThrow(/selection/i);
    await rm(join(configs, "qa/config.json"));

    for (const response of [
      "qa",
      '{"agent":"specialist","extra":true}',
      '{"agent":["specialist","qa"]}',
      '{"agent":null}',
      '{"agent":"software"}',
      '{"agent":"reviewer"}',
      "",
    ]) {
      // These cases share the synthetic process response file and must run sequentially.
      // oxlint-disable-next-line eslint/no-await-in-loop
      await writeFile(join(root, "response"), response);
      // oxlint-disable-next-line eslint/no-await-in-loop
      await expect(selector.select("Ambiguous")).rejects.toThrow(/selection/i);
    }

    await writeFile(join(root, "response"), '{"agent":"specialist"}');
    await writeFile(join(root, "exit"), "1");
    await expect(selector.select("Research")).rejects.toThrow(/Jev.*failed/i);
    await expect(selector.select(" ")).rejects.toThrow(/blank/i);
    expect(await readdir(runs)).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
