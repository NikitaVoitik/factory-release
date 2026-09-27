export interface CodexPluginConfiguration {
  readonly enabled: readonly string[];
  readonly disabled: readonly string[];
}

/**
 * Explicit Codex 0.157 plugin overrides. Unlisted installed plugins still
 * inherit their ambient settings; this is not a capability allowlist.
 */
export function codexPluginOverrides(plugins: CodexPluginConfiguration): string[] {
  return [
    ...(plugins.enabled.length > 0 ? ["features.plugins=true"] : []),
    ...plugins.enabled.map((plugin) => `plugins.${plugin}.enabled=true`),
    ...plugins.disabled.map((plugin) => `plugins.${plugin}.enabled=false`),
  ];
}
