export interface CodexMcpConfiguration {
  readonly enabled: readonly string[];
  readonly disabled: readonly string[];
}

export const NO_MCP_OVERRIDES: CodexMcpConfiguration = {
  enabled: [],
  disabled: [],
};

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
