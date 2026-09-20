/** @type {import("@stryker-mutator/api/core").StrykerOptions} */
const config = {
  coverageAnalysis: "perTest",
  mutate: [
    "src/config-values.ts",
    "src/dispatcher/local-dispatcher.ts",
    "src/persistence/database.ts",
    "src/persistence/workflow-store.ts",
    "src/workflow/attempt.ts",
    "src/workflow/qa.ts",
    "src/workflow/software.ts",
    "src/workflow/workflow.ts",
  ],
  packageManager: "pnpm",
  plugins: ["@stryker-mutator/vitest-runner"],
  reporters: ["clear-text", "html", "progress"],
  testRunner: "vitest",
  thresholds: {
    break: 80,
    high: 90,
    low: 80,
  },
  vitest: {
    configFile: "vitest.config.ts",
  },
};

export default config;
