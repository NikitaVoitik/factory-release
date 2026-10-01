import { describe, expect, it } from "vitest";
import { createSlackConfig } from "./config.ts";

describe("Slack coordinator admission configuration", () => {
  it("leaves Slack disabled until explicitly configured", () => {
    expect(createSlackConfig({})).toBeUndefined();
    expect(
      createSlackConfig({
        SLACK_BOT_TOKEN: "xoxb-synthetic",
        SLACK_APP_TOKEN: "xapp-synthetic",
      }),
    ).toBeUndefined();
    expect(() => createSlackConfig({ FACTORY_SLACK_ENABLED: "yes" })).toThrow(
      "FACTORY_SLACK_ENABLED must be 0 or 1",
    );
  });

  it.each([
    { SLACK_BOT_TOKEN: "xoxb-synthetic" },
    { SLACK_APP_TOKEN: "xapp-synthetic" },
    {
      SLACK_BOT_TOKEN: "xoxb-synthetic",
      SLACK_APP_TOKEN: "xapp-synthetic",
    },
    {
      SLACK_BOT_TOKEN: "xoxb-synthetic",
      SLACK_APP_TOKEN: "xapp-synthetic",
      FACTORY_SLACK_WORKSPACE_IDS: "T123",
    },
  ])("rejects incomplete credentials or admission allowlists without exposing secrets", (env) => {
    expect(() => createSlackConfig({ ...env, FACTORY_SLACK_ENABLED: "1" })).toThrow(
      "Slack requires bot/app tokens and workspace/channel allowlists",
    );
  });

  it("normalizes configured workspace and channel allowlists", () => {
    expect(
      createSlackConfig({
        FACTORY_SLACK_ENABLED: "1",
        SLACK_BOT_TOKEN: "xoxb-synthetic",
        SLACK_APP_TOKEN: "xapp-synthetic",
        FACTORY_SLACK_WORKSPACE_IDS: " T123, T456,T123 ",
        FACTORY_SLACK_CHANNEL_IDS: " C123, G456 ",
      }),
    ).toEqual({
      botToken: "xoxb-synthetic",
      appToken: "xapp-synthetic",
      workspaceIds: ["T123", "T456"],
      channelIds: ["C123", "G456"],
    });
  });
});
