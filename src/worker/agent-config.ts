import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as v from "valibot";
import { CODEX_REASONING_EFFORTS } from "./codex-mcp.ts";

const DEFAULT_AGENT_CONFIG_ROOT = fileURLToPath(new URL("../../agents/", import.meta.url));

const MCP_NAME_SCHEMA = v.pipe(v.string(), v.regex(/^[a-zA-Z0-9_-]+$/u));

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
  }),
});

export type AgentConfig = v.InferOutput<typeof AGENT_CONFIG_SCHEMA>;

export async function loadAgentConfig(
  name: string,
  root = resolve(process.env.FACTORY_AGENT_CONFIG_ROOT || DEFAULT_AGENT_CONFIG_ROOT),
): Promise<AgentConfig> {
  if (!/^[a-z][a-z0-9-]*$/u.test(name)) {
    throw new Error(`Invalid agent name: ${name}`);
  }

  const path = join(root, `${name}.json`);
  const config = v.parse(AGENT_CONFIG_SCHEMA, JSON.parse(await readFile(path, "utf8")));

  const conflict = config.codex.mcps.enabled.find((mcp) =>
    config.codex.mcps.disabled.includes(mcp),
  );

  if (conflict) {
    throw new Error(`Agent ${name} enables and disables the same MCP: ${conflict}`);
  }

  return config;
}
