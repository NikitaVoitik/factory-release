import { test, expect } from "../../src/fixtures.js";

test("@smoke login is usable without browser runtime failures", async ({ page, runtimeIssues }) => {
  await page.goto("/login");

  await expect(page).toHaveURL(/\/login(?:\?.*)?$/);
  await expect(page.getByRole("heading", { name: "Log in to your account" })).toBeVisible();
  await expect(page.getByLabel("Email")).toBeEditable();
  await expect(page.getByRole("textbox", { name: "Password" })).toBeEditable();
  await expect(page.getByRole("button", { name: "Log in", exact: true })).toBeVisible();

  expect(runtimeIssues).toEqual([]);
});
