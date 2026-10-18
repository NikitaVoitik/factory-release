import { defineConfig } from "oxlint";
import baseConfig from "./tools/oxlint/base-config.ts";

export default defineConfig({
  ...baseConfig,
  env: {
    builtin: true,
    node: true,
  },
  ignorePatterns: [
    "client/**",
    ".agent/**",
    ".agents/**",
    ".claude/**",
    ".codex/**",
    ".continue/**",
    ".cursor/**",
    ".delta/**",
    ".gemini/**",
    ".opencode/**",
    ".pi/**",
    ".roo/**",
    ".stryker-tmp",
    ".windsurf/**",
    "blob-report",
    "coverage",
    "mutation",
    "node_modules",
    "playwright-report",
    "reports",
    "test-results",
    "tools/oxlint/anti-slop/**",
  ],
  options: { typeAware: true },
});
