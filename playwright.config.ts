import { defineConfig, devices } from "@playwright/test";
import { qaConfig } from "./src/config.js";

const isCI = Boolean(process.env.CI);

const artifactDirectory = process.env.FACTORY_QA_ARTIFACT_DIR ?? "test-results";

export default defineConfig({
  testDir: "./tests",
  outputDir: artifactDirectory,
  fullyParallel: true,
  forbidOnly: isCI,
  retries: isCI ? 1 : 0,
  workers: isCI ? 2 : undefined,
  timeout: 30_000,
  expect: {
    timeout: 7_500,
  },
  reporter: isCI
    ? [["line"], ["html", { open: "never" }], ["json", { outputFile: "test-results/results.json" }]]
    : [["list"], ["html", { open: "never" }]],
  use: {
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    video: "on",
  },
  projects: [
    {
      name: "api",
      testMatch: /api\/.*\.spec\.ts/,
      use: {
        baseURL: qaConfig.apiUrl,
      },
    },
    {
      name: "web-chromium",
      testMatch: /web\/.*\.spec\.ts/,
      use: {
        ...devices["Desktop Chrome"],
        baseURL: qaConfig.webUrl,
      },
    },
  ],
});
