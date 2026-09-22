import * as v from "valibot";

export interface CodexMcpConfiguration {
  readonly enabled: readonly string[];
  readonly disabled: readonly string[];
}

export const CODEX_REASONING_EFFORTS = ["minimal", "low", "medium", "high", "xhigh"] as const;

export type CodexReasoningEffort = (typeof CODEX_REASONING_EFFORTS)[number];

export const NO_MCP_OVERRIDES: CodexMcpConfiguration = {
  enabled: [],
  disabled: [],
};

export function appendCodexReasoningEffortArgument(
  args: string[],
  reasoningEffort: CodexReasoningEffort | undefined,
): void {
  if (reasoningEffort) {
    args.push("--config", `model_reasoning_effort=${JSON.stringify(reasoningEffort)}`);
  }
}

export function appendCodexMcpArguments(
  args: string[],
  configuration: CodexMcpConfiguration,
): void {
  for (const name of configuration.enabled) {
    args.push("--config", `mcp_servers.${name}.enabled=true`);
  }

  for (const name of configuration.disabled) {
    args.push("--config", `mcp_servers.${name}.enabled=false`);
  }
}

export function parseCodexMcpConfiguration(
  enabledValue: string | undefined,
  disabledValue: string | undefined,
): CodexMcpConfiguration {
  const enabled = parseMcpNames(enabledValue);
  const disabled = parseMcpNames(disabledValue);
  const conflict = enabled.find((name) => disabled.includes(name));

  if (conflict) {
    throw new Error(`Codex MCP ${conflict} cannot be both enabled and disabled`);
  }

  return { enabled, disabled };
}

export function parseCodexReasoningEffort(
  value: string | undefined,
): CodexReasoningEffort | undefined {
  return value ? v.parse(v.picklist(CODEX_REASONING_EFFORTS), value) : undefined;
}

function parseMcpNames(value: string | undefined): readonly string[] {
  if (!value) {
    return [];
  }

  const names = value
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name.length > 0);

  for (const name of names) {
    if (!/^[a-zA-Z0-9_-]+$/u.test(name)) {
      throw new Error(`Invalid Codex MCP name: ${name}`);
    }
  }

  return [...new Set(names)];
}
