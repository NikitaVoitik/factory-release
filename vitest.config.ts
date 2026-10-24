import { availableParallelism } from "node:os";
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
    // Most suites wait on child processes and local servers rather than CPU. Vitest's
    // default (CPUs - 1) gives a 2-vCPU CI runner one worker; four ran the coverage
    // suite in about 70 s there instead of 182 s.
    maxWorkers: Math.max(4, availableParallelism() - 1),
    // A hang guard, not a speed assertion: integration tests start real processes,
    // which take over 5 s when four workers share two CPUs.
    testTimeout: 15_000,
  },
});
