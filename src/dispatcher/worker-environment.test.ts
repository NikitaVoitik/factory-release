import { describe, expect, it } from "vitest";
import { qaWorkerEnvironment, QA_PROCESS_GROUP_LEADER_ENV } from "./local-qa-process-launcher.ts";
import { softwareWorkerEnvironment } from "./local-software-process-launcher.ts";
import { withLocalAgentEnvironment } from "../worker/local-agent-command.ts";

describe("worker process environments", () => {
  it.each([
    ["software", softwareWorkerEnvironment],
    ["QA", qaWorkerEnvironment],
  ])("removes coordinator-only settings from the %s launcher", (_, build) => {
    const environment = build({
      PATH: "/bin",
      FACTORY_QA_WORKSPACE_ROOT: "/qa",
      FACTORY_SOFTWARE_WORKSPACE_ROOT: "/software",
      PRODUCT_API_URL: "http://product",
      SLACK_BOT_TOKEN: "synthetic-bot-token",
      SLACK_APP_TOKEN: "synthetic-app-token",
      NOTION_ACCESS_TOKEN: "secret",
      NOTION_TASKS_DATA_SOURCE_ID: "tasks",
      NOTION_FUTURE_SECRET: "future",
      FACTORY_NOTION_POLL_INTERVAL_MS: "1000",
      FACTORY_NOTION_FUTURE_VALUE: "future",
    });

    expect(environment).toMatchObject({
      PATH: "/bin",
      FACTORY_QA_WORKSPACE_ROOT: "/qa",
      FACTORY_SOFTWARE_WORKSPACE_ROOT: "/software",
      PRODUCT_API_URL: "http://product",
    });
    expect(environment).not.toHaveProperty("SLACK_BOT_TOKEN");
    expect(environment).not.toHaveProperty("SLACK_APP_TOKEN");
    expect(Object.keys(environment).filter((name) => /^(?:FACTORY_)?NOTION_/u.test(name))).toEqual(
      [],
    );
  });

  it.each(["SLACK_BOT_TOKEN", "SLACK_APP_TOKEN", "NOTION_ACCESS_TOKEN", "FACTORY_NOTION_SECRET"])(
    "rejects explicitly allowlisting coordinator-only %s for a named agent",
    async (name) => {
      await expect(
        withLocalAgentEnvironment(
          {
            HOME: "/operator",
            FACTORY_AGENT_ALLOW_ENV: name,
            [name]: "synthetic-coordinator-secret",
          },
          "/run",
          async (environment) => environment,
        ),
      ).rejects.toThrow(`Invalid FACTORY_AGENT_ALLOW_ENV entry: ${name}`);
    },
  );

  it("preserves named-agent runtime settings and explicitly allowed product credentials", async () => {
    const environment = await withLocalAgentEnvironment(
      {
        HOME: "/operator",
        PATH: "/bin",
        FACTORY_AGENT_ALLOW_ENV: "PRODUCT_API_TOKEN",
        PRODUCT_API_TOKEN: "synthetic-product-token",
        SLACK_BOT_TOKEN: "synthetic-bot-token",
        SLACK_APP_TOKEN: "synthetic-app-token",
      },
      "/run",
      async (childEnvironment) => childEnvironment,
    );

    const { TMPDIR, ...settings } = environment;

    expect(TMPDIR).toMatch(/^\/tmp\/fa-/u);
    expect(settings).toEqual({
      PATH: "/bin",
      HOME: "/run",
      CODEX_HOME: "/operator/.codex",
      PRODUCT_API_TOKEN: "synthetic-product-token",
    });
  });

  it("adds the process-group marker only to the QA launcher environment", () => {
    expect(qaWorkerEnvironment({})[QA_PROCESS_GROUP_LEADER_ENV]).toBe("1");
    expect(softwareWorkerEnvironment({})[QA_PROCESS_GROUP_LEADER_ENV]).toBeUndefined();
  });

  it("runs software workers as non-interactive CI processes", () => {
    expect(
      softwareWorkerEnvironment({
        CI: "false",
        PNPM_CONFIG_STRICT_DEP_BUILDS: "true",
      }),
    ).toMatchObject({
      CI: "true",
      PNPM_CONFIG_STRICT_DEP_BUILDS: "false",
    });
  });
});
