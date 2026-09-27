/** @type {import("@stryker-mutator/api/core").StrykerOptions} */
const config = {
  coverageAnalysis: "perTest",
  mutate: [
    "src/api/coordinator-server.ts",
    "src/cli/run-cli.ts",
    "src/config-values.ts",
    "src/dispatcher/local-dispatcher.ts",
    "src/dispatcher/local-software-process-launcher.ts",
    "src/notion/notion-task-source.ts",
    "src/persistence/database.ts",
    "src/persistence/workflow-store.ts",
    "src/tasks/task-input.ts",
    "src/worker/adapters/structured-software.ts",
    "src/worker/command-runner.ts",
    "src/worker/git-repository.ts",
    "src/worker/software-publisher.ts",
    "src/worker/software-worker.ts",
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
