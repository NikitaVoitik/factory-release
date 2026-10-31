import { expect, test } from "@playwright/test";
import { signIn } from "./session";

test("every operator sees shared GitHub setup with honest unconfigured status", async ({
  page,
  context,
}, testInfo) => {
  await signIn(context);
  await page.goto("/connections");
  await expect(page.getByRole("heading", { name: "GitHub", exact: true })).toBeVisible();
  await expect(page.getByText("GitHub App setup required", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Connect GitHub" })).toBeDisabled();
  await expect(
    page.getByText("Every workspace user can connect GitHub for Factory."),
  ).toBeVisible();

  const rejected = await page.request.get("/auth/github/callback?installation_id=42&state=forged", {
    maxRedirects: 0,
  });

  expect(rejected.headers().location).toBe("http://127.0.0.1:3100/connections?github=failed");
  await page.goto("/connections?github=failed");
  await expect(
    page.getByRole("alert").filter({ hasText: "GitHub connection could not be verified" }),
  ).toBeVisible();
  await testInfo.attach("shared-github-setup", {
    body: await page.screenshot({ fullPage: true }),
    contentType: "image/png",
  });
});
