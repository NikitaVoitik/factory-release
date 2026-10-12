export interface SlackConfig {
  readonly botToken: string;
  readonly appToken: string;
  readonly workspaceIds: readonly string[];
}

export function createSlackConfig(
  environment: NodeJS.ProcessEnv = process.env,
): SlackConfig | undefined {
  const enabled = environment.FACTORY_SLACK_ENABLED ?? "0";

  if (enabled !== "0" && enabled !== "1") {
    throw new Error("FACTORY_SLACK_ENABLED must be 0 or 1");
  }

  if (enabled === "0") {
    return undefined;
  }

  const botToken = environment.SLACK_BOT_TOKEN?.trim();
  const appToken = environment.SLACK_APP_TOKEN?.trim();
  const workspaceIds = splitIds(environment.FACTORY_SLACK_WORKSPACE_IDS);

  if (!botToken || !appToken || workspaceIds.length === 0) {
    throw new Error("Slack requires bot/app tokens and approved workspace IDs");
  }

  return { botToken, appToken, workspaceIds };
}

function splitIds(value: string | undefined): string[] {
  return [
    ...new Set(
      (value ?? "")
        .split(",")
        .map((id) => id.trim())
        .filter(Boolean),
    ),
  ];
}
