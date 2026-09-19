import { test, expect } from "@playwright/test";
import { qaConfig } from "../../src/config.js";

test("@smoke API reports a healthy process", async ({ request }) => {
  const response = await request.get(qaConfig.apiHealthPath);

  expect(response.status(), await response.text()).toBe(200);
  expect(response.headers()["content-type"]).toContain("application/json");

  const health: unknown = await response.json();

  expect(health).toEqual({
    status: "ok",
    timestamp: expect.any(String),
    uptime: expect.any(Number),
  });
});
