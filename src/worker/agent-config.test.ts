import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { loadAgentConfig } from "./agent-config.ts";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true })));
});

async function configDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "factory-agent-config-"));
  directories.push(directory);

  return directory;
}

it("loads the selected agent setup anew for each invocation", async () => {
  const directory = await configDirectory();

  const config = {
    instructions: "Independent QA assistant.",
    codex: {
      executable: "codex",
      model: "gpt-5",
      reasoningEffort: "high",
      mcps: { enabled: ["playwright"], disabled: ["other"] },
    },
  };

  await writeFile(join(directory, "qa.json"), JSON.stringify(config));
  await writeFile(
    join(directory, "software.json"),
    JSON.stringify({
      instructions: "Software implementation assistant.",
      codex: {
        executable: "other-codex",
        model: null,
        reasoningEffort: null,
        mcps: { enabled: [], disabled: ["playwright"] },
      },
    }),
  );

  const runningInvocation = await loadAgentConfig("qa", directory);
  expect(runningInvocation.codex).toEqual(config.codex);
  expect((await loadAgentConfig("software", directory)).codex.mcps.disabled).toEqual([
    "playwright",
  ]);

  config.codex.model = "gpt-5.1";
  await writeFile(join(directory, "qa.json"), JSON.stringify(config));

  expect((await loadAgentConfig("qa", directory)).codex.model).toBe("gpt-5.1");
  expect(runningInvocation.codex.model).toBe("gpt-5");
});

it("rejects missing setups and agent names that escape the config directory", async () => {
  const directory = await configDirectory();

  await expect(loadAgentConfig("../qa", directory)).rejects.toThrow("Invalid agent name");
  await expect(loadAgentConfig("qa", directory)).rejects.toThrow("ENOENT");
});

it.each([
  ["malformed JSON", "{"],
  [
    "missing instructions",
    JSON.stringify({
      codex: {
        executable: "codex",
        model: null,
        reasoningEffort: null,
        mcps: { enabled: [], disabled: [] },
      },
    }),
  ],
  [
    "blank instructions",
    JSON.stringify({
      instructions: " \n ",
      codex: {
        executable: "codex",
        model: null,
        reasoningEffort: null,
        mcps: { enabled: [], disabled: [] },
      },
    }),
  ],
  [
    "unsupported reasoning effort",
    JSON.stringify({
      instructions: "QA identity.",
      codex: {
        executable: "codex",
        model: null,
        reasoningEffort: "invalid",
        mcps: { enabled: [], disabled: [] },
      },
    }),
  ],
  [
    "conflicting MCPs",
    JSON.stringify({
      instructions: "QA identity.",
      codex: {
        executable: "codex",
        model: null,
        reasoningEffort: null,
        mcps: { enabled: ["playwright"], disabled: ["playwright"] },
      },
    }),
  ],
  [
    "unsafe MCP name",
    JSON.stringify({
      instructions: "QA identity.",
      codex: {
        executable: "codex",
        model: null,
        reasoningEffort: null,
        mcps: { enabled: ["bad.name"], disabled: [] },
      },
    }),
  ],
  [
    "unrecognized config key",
    JSON.stringify({
      instructions: "QA identity.",
      codex: {
        executable: "codex",
        model: null,
        reasoningEffort: null,
        mcps: { enabled: [], disabled: [] },
        surprise: true,
      },
    }),
  ],
])("rejects %s before launching Codex", async (_scenario, contents) => {
  const directory = await configDirectory();

  await writeFile(join(directory, "qa.json"), contents);
  await expect(loadAgentConfig("qa", directory)).rejects.toThrow(
    /Invalid|Expected|enables and disables/u,
  );
});
