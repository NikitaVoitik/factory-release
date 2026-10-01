/** Coordinator integrations must not expose their settings to agent processes. */
export function isCoordinatorOnlyEnvironmentVariable(name: string): boolean {
  return (
    name.startsWith("NOTION_") ||
    name.startsWith("FACTORY_NOTION_") ||
    name === "SLACK_BOT_TOKEN" ||
    name === "SLACK_APP_TOKEN"
  );
}

export function sanitizeWorkerEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(environment).filter(([name]) => !isCoordinatorOnlyEnvironmentVariable(name)),
  );
}
