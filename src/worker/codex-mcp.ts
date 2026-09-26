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
