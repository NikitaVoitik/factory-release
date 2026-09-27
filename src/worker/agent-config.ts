import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as v from "valibot";
import { CODEX_REASONING_EFFORTS } from "./codex-mcp.ts";

const DEFAULT_AGENT_CONFIG_ROOT = fileURLToPath(new URL("../../agents/", import.meta.url));

const MCP_NAME_SCHEMA = v.pipe(v.string(), v.regex(/^[a-zA-Z0-9_-]+$/u));

// Codex 0.157 CLI --config splits override paths at dots; installed plugin keys
// such as sample@test can be addressed, while dotted names cannot.
const PLUGIN_KEY_SCHEMA = v.pipe(v.string(), v.regex(/^[a-zA-Z0-9_-]+@[a-zA-Z0-9_-]+$/u));

const AGENT_CONFIG_SCHEMA = v.strictObject({
  instructions: v.pipe(v.string(), v.trim(), v.nonEmpty()),
  codex: v.strictObject({
    executable: v.pipe(v.string(), v.nonEmpty()),
    model: v.nullable(v.pipe(v.string(), v.nonEmpty())),
    reasoningEffort: v.nullable(v.picklist(CODEX_REASONING_EFFORTS)),
    mcps: v.strictObject({
      enabled: v.array(MCP_NAME_SCHEMA),
      disabled: v.array(MCP_NAME_SCHEMA),
    }),
    plugins: v.strictObject({
      enabled: v.array(PLUGIN_KEY_SCHEMA),
      disabled: v.array(PLUGIN_KEY_SCHEMA),
    }),
  }),
  workspace: v.picklist(["scratch", "product-qa", "product-software"]),
  invocations: v.strictObject({
    "structured-qa": v.optional(
      v.strictObject({
        input: v.literal("qa-task-snapshot"),
        completion: v.literal("qa-evidence-report"),
      }),
    ),
    "structured-software": v.optional(
      v.strictObject({
        input: v.literal("software-task-snapshot"),
        completion: v.literal("github-pr"),
      }),
    ),
    conversation: v.optional(
      v.strictObject({
        input: v.literal("message"),
        completion: v.literal("reply"),
      }),
    ),
  }),
});

export type AgentConfig = v.InferOutput<typeof AGENT_CONFIG_SCHEMA>;

export function requireAgentInvocation<Mode extends keyof AgentConfig["invocations"]>(
  config: AgentConfig,
  mode: Mode,
) {
  const invocation = config.invocations[mode];

  if (!invocation) {
    throw new Error(`Agent invocation ${mode} is not supported`);
  }

  return invocation;
}

export async function loadAgentConfig(
  name: string,
  root = resolve(process.env.FACTORY_AGENT_CONFIG_ROOT || DEFAULT_AGENT_CONFIG_ROOT),
): Promise<AgentConfig> {
  if (!/^[a-z][a-z0-9-]*$/u.test(name)) {
    throw new Error(`Invalid agent name: ${name}`);
  }

  const path = join(root, `${name}.json`);

  return parseAgentConfigSnapshot(name, await readFile(path, "utf8"));
}

export function parseAgentConfigSnapshot(name: string, serialized: string): AgentConfig {
  if (!/^[a-z][a-z0-9-]*$/u.test(name)) {
    throw new Error(`Invalid agent name: ${name}`);
  }

  const config = v.parse(AGENT_CONFIG_SCHEMA, JSON.parse(serialized));

  const conflict = config.codex.mcps.enabled.find((mcp) =>
    config.codex.mcps.disabled.includes(mcp),
  );

  if (conflict) {
    throw new Error(`Agent ${name} enables and disables the same MCP: ${conflict}`);
  }

  const pluginConflict = config.codex.plugins.enabled.find((plugin) =>
    config.codex.plugins.disabled.includes(plugin),
  );

  if (pluginConflict) {
    throw new Error(`Agent ${name} enables and disables the same plugin: ${pluginConflict}`);
  }

  if (Object.values(config.invocations).every((invocation) => !invocation)) {
    throw new Error(`Agent ${name} requires at least one supported invocation`);
  }

  if (
    (config.invocations["structured-qa"] || config.workspace === "product-qa") &&
    (config.workspace !== "product-qa" ||
      !config.invocations["structured-qa"] ||
      config.invocations.conversation ||
      config.invocations["structured-software"])
  ) {
    throw new Error(`Agent ${name} requires the complete structured QA workflow on product-qa`);
  }

  if (config.invocations["structured-software"] && config.workspace !== "product-software") {
    throw new Error(`Agent ${name} requires the structured software workflow on product-software`);
  }

  return config;
}
