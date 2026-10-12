import { describe, expect, it } from "vitest";
import { createSlackConfig } from "./config.ts";

// Channel policy is absent: complete credentials plus approved workspaces must
// start Slack without a channel field. Stale channel settings cannot narrow it.
describe("Slack coordinator admission configuration", () => {
  it("leaves Slack disabled until explicitly configured", () => {
    expect(createSlackConfig({})).toBeUndefined();
    expect(
      createSlackConfig({ SLACK_BOT_TOKEN: "xoxb-synthetic", SLACK_APP_TOKEN: "xapp-synthetic" }),
    ).toBeUndefined();
    expect(() => createSlackConfig({ FACTORY_SLACK_ENABLED: "yes" })).toThrow(
      "FACTORY_SLACK_ENABLED must be 0 or 1",
    );
  });

  it.each([
    { SLACK_BOT_TOKEN: "xoxb-synthetic" },
    { SLACK_APP_TOKEN: "xapp-synthetic" },
    { SLACK_BOT_TOKEN: "xoxb-synthetic", SLACK_APP_TOKEN: "xapp-synthetic" },
    {
      SLACK_BOT_TOKEN: "xoxb-synthetic",
      SLACK_APP_TOKEN: "xapp-synthetic",
      FACTORY_SLACK_WORKSPACE_IDS: " , ",
    },
  ])(
    "rejects incomplete credentials or missing approved workspaces without exposing secrets",
    (env) => {
      expect(() => createSlackConfig({ ...env, FACTORY_SLACK_ENABLED: "1" })).toThrow(
        "Slack requires bot/app tokens and approved workspace IDs",
      );
    },
  );

  it.each([undefined, "C123", " , ", "C123,*"])(
    "accepts all channels without using obsolete channel configuration %s",
    (channels) => {
      expect(
        createSlackConfig({
          FACTORY_SLACK_ENABLED: "1",
          SLACK_BOT_TOKEN: "xoxb-synthetic",
          SLACK_APP_TOKEN: "xapp-synthetic",
          FACTORY_SLACK_WORKSPACE_IDS: " T123, T456,T123 ",
          FACTORY_SLACK_CHANNEL_IDS: channels,
        }),
      ).toEqual({
        botToken: "xoxb-synthetic",
        appToken: "xapp-synthetic",
        workspaceIds: ["T123", "T456"],
      });
    },
  );
});
