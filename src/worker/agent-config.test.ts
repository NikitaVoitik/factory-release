import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  loadAgentConfig,
  parseAgentConfigSnapshot,
  requireAgentInvocation,
} from "./agent-config.ts";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true })));
});

async function configDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "factory-agent-config-"));
  directories.push(directory);
  await Promise.all(
    ["assistant", "writer", "qa", "software", "reviewer"].map((name) =>
      mkdir(join(directory, name)),
    ),
  );

  return directory;
}

function setup() {
  return {
    instructions: "Independent assistant.",
    codex: {
      executable: "codex",
      model: "gpt-5",
      reasoningEffort: "high",
      mcps: { enabled: ["playwright"], disabled: ["other"] },
      plugins: { enabled: [], disabled: [] },
    },
    workspace: "scratch",
    invocations: {
      conversation: { input: "message", completion: "reply" },
    },
  };
}

it("loads the selected agent setup anew for each invocation", async () => {
  const directory = await configDirectory();
  const config = setup();

  await writeFile(join(directory, "assistant/config.json"), JSON.stringify(config));
  await writeFile(
    join(directory, "writer/config.json"),
    JSON.stringify({
      ...setup(),
      instructions: "Writing assistant.",
      codex: {
        executable: "other-codex",
        model: null,
        reasoningEffort: null,
        mcps: { enabled: [], disabled: ["playwright"] },
        plugins: { enabled: [], disabled: [] },
      },
    }),
  );

  const runningInvocation = await loadAgentConfig("assistant", directory);
  expect(runningInvocation.codex).toEqual(config.codex);
  expect(runningInvocation.workspace).toBe("scratch");
  expect(requireAgentInvocation(runningInvocation, "conversation")).toEqual({
    input: "message",
    completion: "reply",
  });
  expect((await loadAgentConfig("writer", directory)).codex.mcps.disabled).toEqual(["playwright"]);

  config.codex.model = "gpt-5.1";
  config.instructions = "Updated instructions.";
  await writeFile(join(directory, "assistant/config.json"), JSON.stringify(config));

  expect((await loadAgentConfig("assistant", directory)).codex.model).toBe("gpt-5.1");
  expect(runningInvocation.codex.model).toBe("gpt-5");
  expect(runningInvocation.instructions).toBe("Independent assistant.");
});

it("validates a saved conversation setup independently of later file edits", async () => {
  const directory = await configDirectory();
  await writeFile(join(directory, "assistant/config.json"), JSON.stringify(setup()));
  const original = await loadAgentConfig("assistant", directory);
  await writeFile(join(directory, "assistant/config.json"), "{");

  expect(parseAgentConfigSnapshot("assistant", JSON.stringify(original))).toEqual(original);
  expect(() =>
    parseAgentConfigSnapshot(
      "assistant",
      JSON.stringify({ ...original, invocations: { conversation: { completion: "github-pr" } } }),
    ),
  ).toThrow(/Invalid|Expected/u);
});

it("rejects missing setups and agent names that escape the config directory", async () => {
  const directory = await configDirectory();

  await expect(loadAgentConfig("../qa", directory)).rejects.toThrow("Invalid agent name");
  await expect(loadAgentConfig("qa", directory)).rejects.toThrow("ENOENT");
});

it.each([
  ["malformed JSON", "{"],
  ["non-text instructions", JSON.stringify({ ...setup(), instructions: 42 })],
  [
    "unsupported reasoning effort",
    JSON.stringify({
      ...setup(),
      codex: {
        ...setup().codex,
        reasoningEffort: "invalid",
      },
    }),
  ],
  [
    "conflicting MCPs",
    JSON.stringify({
      ...setup(),
      codex: {
        ...setup().codex,
        mcps: { enabled: ["playwright"], disabled: ["playwright"] },
      },
    }),
  ],
  [
    "unsafe MCP name",
    JSON.stringify({
      ...setup(),
      codex: {
        ...setup().codex,
        mcps: { enabled: ["bad.name"], disabled: [] },
      },
    }),
  ],
  [
    "unrecognized config key",
    JSON.stringify({
      ...setup(),
      codex: {
        ...setup().codex,
        surprise: true,
      },
    }),
  ],
  ["unsupported workspace", JSON.stringify({ ...setup(), workspace: "arbitrary-shell-script" })],
  ["no invocations", JSON.stringify({ ...setup(), invocations: {} })],
  [
    "unsupported completion",
    JSON.stringify({
      ...setup(),
      invocations: { conversation: { input: "message", completion: "run-script" } },
    }),
  ],
  [
    "QA evidence pipeline on scratch workspace",
    JSON.stringify({
      ...setup(),
      invocations: {
        "structured-qa": { input: "qa-task-snapshot", completion: "qa-evidence-report" },
      },
    }),
  ],
  [
    "QA generic reply instead of report",
    JSON.stringify({
      ...setup(),
      workspace: "product-qa",
    }),
  ],
  [
    "software input on QA workspace",
    JSON.stringify({
      ...setup(),
      workspace: "product-qa",
      invocations: {
        "structured-qa": { input: "qa-task-snapshot", completion: "qa-evidence-report" },
        "structured-software": { input: "software-task-snapshot", completion: "github-pr" },
      },
    }),
  ],
  [
    "conflicting plugins",
    JSON.stringify({
      ...setup(),
      codex: {
        ...setup().codex,
        plugins: { enabled: ["example@local"], disabled: ["example@local"] },
      },
    }),
  ],
  [
    "plugin config injection",
    JSON.stringify({
      ...setup(),
      codex: {
        ...setup().codex,
        plugins: { enabled: ['bad"\nkey=true'], disabled: [] },
      },
    }),
  ],
])("rejects %s before launching Codex", async (_scenario, contents) => {
  const directory = await configDirectory();

  await writeFile(join(directory, "qa/config.json"), contents);
  await expect(loadAgentConfig("qa", directory)).rejects.toThrow(
    /Invalid|Expected|enables and disables|requires|not supported/u,
  );
});

it("keeps QA and software completion contracts indivisible and rejects unavailable invocations", async () => {
  const directory = await configDirectory();
  await writeFile(
    join(directory, "qa/config.json"),
    JSON.stringify({
      ...setup(),
      instructions: undefined,
      workspace: "product-qa",
      invocations: {
        "structured-qa": { input: "qa-task-snapshot", completion: "qa-evidence-report" },
      },
    }),
  );
  await writeFile(
    join(directory, "software/config.json"),
    JSON.stringify({
      ...setup(),
      instructions: undefined,
      workspace: "product-software",
      invocations: {
        "structured-software": { input: "software-task-snapshot", completion: "github-pr" },
        conversation: { input: "message", completion: "reply" },
      },
    }),
  );
  await writeFile(
    join(directory, "reviewer/config.json"),
    JSON.stringify({
      ...setup(),
      workspace: "product-software",
    }),
  );
  const qa = await loadAgentConfig("qa", directory);
  const software = await loadAgentConfig("software", directory);
  const reviewer = await loadAgentConfig("reviewer", directory);

  expect(qa.instructions).toBe("");
  expect(software.instructions).toBe("");
  expect(parseAgentConfigSnapshot("qa", JSON.stringify(qa))).toEqual(qa);
  expect(parseAgentConfigSnapshot("software", JSON.stringify(software))).toEqual(software);
  expect(requireAgentInvocation(qa, "structured-qa").completion).toBe("qa-evidence-report");
  expect(() => requireAgentInvocation(qa, "conversation")).toThrow("not supported");
  expect(requireAgentInvocation(software, "structured-software").completion).toBe("github-pr");
  expect(requireAgentInvocation(software, "conversation").completion).toBe("reply");
  expect(() => requireAgentInvocation(software, "structured-qa")).toThrow("not supported");
  expect(requireAgentInvocation(reviewer, "conversation").completion).toBe("reply");
  expect(() => requireAgentInvocation(reviewer, "structured-software")).toThrow("not supported");
});

it("allows QA text conversations without weakening the structured evidence contract", async () => {
  const directory = await configDirectory();
  await writeFile(
    join(directory, "qa/config.json"),
    JSON.stringify({
      ...setup(),
      workspace: "product-qa",
      invocations: {
        "structured-qa": { input: "qa-task-snapshot", completion: "qa-evidence-report" },
        conversation: { input: "message", completion: "reply" },
      },
    }),
  );

  const config = await loadAgentConfig("qa", directory);
  expect(requireAgentInvocation(config, "conversation")).toEqual({
    input: "message",
    completion: "reply",
  });
  expect(requireAgentInvocation(config, "structured-qa").completion).toBe("qa-evidence-report");
  expect(parseAgentConfigSnapshot("qa", JSON.stringify(config))).toEqual(config);
});
