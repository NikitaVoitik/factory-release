import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    coverage: {
      include: ["src/config-values.ts"],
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
