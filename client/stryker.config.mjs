/** @type {import("@stryker-mutator/api/core").StrykerOptions} */
const config = {
  coverageAnalysis: "perTest",
  mutate: ["src/**/*.{ts,tsx}", "!src/**/*.test.{ts,tsx}", "!src/**/*.d.ts"],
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
