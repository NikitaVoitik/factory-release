import { describe, expect, it } from "vitest";
import { qaWorkerEnvironment, QA_PROCESS_GROUP_LEADER_ENV } from "./local-qa-process-launcher.ts";
import { softwareWorkerEnvironment } from "./local-software-process-launcher.ts";

describe("worker process environments", () => {
  it.each([
    ["software", softwareWorkerEnvironment],
    ["QA", qaWorkerEnvironment],
  ])("removes every current and future Notion setting from the %s launcher", (_, build) => {
    const environment = build({
      PATH: "/bin",
      FACTORY_QA_WORKSPACE_ROOT: "/qa",
      PRODUCT_API_URL: "http://product",
      NOTION_ACCESS_TOKEN: "secret",
      NOTION_TASKS_DATA_SOURCE_ID: "tasks",
      NOTION_FUTURE_SECRET: "future",
      FACTORY_NOTION_POLL_INTERVAL_MS: "1000",
      FACTORY_NOTION_FUTURE_VALUE: "future",
    });

    expect(environment).toMatchObject({
      PATH: "/bin",
      FACTORY_QA_WORKSPACE_ROOT: "/qa",
      PRODUCT_API_URL: "http://product",
    });
    expect(Object.keys(environment).filter((name) => /^(?:FACTORY_)?NOTION_/u.test(name))).toEqual(
      [],
    );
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
