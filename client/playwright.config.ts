import { defineConfig, devices } from "@playwright/test";

// The isolated preview backend; override when another local preview already uses 3218.
const demoOrigin = `http://127.0.0.1:${process.env.FACTORY_DEMO_PORT ?? "3218"}`;

export default defineConfig({
  testDir: "./tests/e2e",
  fullyParallel: false,
  workers: 1,
  forbidOnly: true,
  retries: 0,
  reporter: [["list"], ["html", { open: "never" }]],
  use: {
    baseURL: "http://127.0.0.1:3100",
    screenshot: "only-on-failure",
    trace: "retain-on-failure",
    video: "retain-on-failure",
  },
  projects: [
    {
      name: "web-chromium",
      use: { ...devices["Desktop Chrome"] },
    },
    {
      name: "mobile-chromium",
      use: { ...devices["Pixel 7"] },
    },
  ],
  webServer: [
    {
      command: "node ../tools/control-plane-demo.ts",
      url: `${demoOrigin}/control-plane/v1/snapshot`,
      timeout: 30_000,
      reuseExistingServer: false,
    },
    {
      command: "pnpm start",
      url: "http://127.0.0.1:3100",
      reuseExistingServer: false,
      timeout: 30_000,
      env: {
        FACTORY_UI_URL: "http://127.0.0.1:3100",
        FACTORY_API_ORIGIN: demoOrigin,
        FACTORY_CONTROL_PLANE_TOKEN: "synthetic-demo-management-token-1234567890",
        FACTORY_UI_SESSION_SECRET: "isolated-ui-session-secret-1234567890abcdef",
        FACTORY_UI_DEMO: "0",
      },
    },
  ],
});
