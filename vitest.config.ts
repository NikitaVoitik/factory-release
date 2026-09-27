import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    coverage: {
      include: [
        "src/api/coordinator-server.ts",
        "src/cli/run-cli.ts",
        "src/config-values.ts",
        "src/dispatcher/local-dispatcher.ts",
        "src/dispatcher/local-software-process-launcher.ts",
        "src/notion/notion-task-source.ts",
        "src/persistence/database.ts",
        "src/persistence/workflow-store.ts",
        "src/tasks/task-input.ts",
        "src/worker/product-software-workspace.ts",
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
      provider: "v8",
      reporter: ["text", "html", "json"],
      thresholds: {
        branches: 90,
        functions: 90,
        lines: 90,
        statements: 90,
      },
    },
    include: ["src/**/*.test.ts"],
  },
});
