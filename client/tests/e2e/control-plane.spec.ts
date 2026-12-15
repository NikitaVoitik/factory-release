import { test, expect, type Page } from "@playwright/test";
import { SignJWT } from "jose";
import { secret, signIn } from "./session";

// On narrow screens the sidebar is an off-canvas sheet that the operator opens first.
async function navigate(page: Page, isMobile: boolean, name: string) {
  if (isMobile) {
    await page.getByRole("button", { name: "Toggle Sidebar" }).click();
  }

  await page
    .getByRole("navigation", { name: "Main navigation" })
    .getByRole("link", { name, exact: true })
    .click();
}

test.beforeEach(async ({ context }) => {
  await signIn(context);
});

test("operator can inspect evidence, filter tasks, and pause admission without cancelling active work", async ({
  page,
  isMobile,
}, testInfo) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Overview", exact: true })).toBeVisible();
  await navigate(page, isMobile, "Tasks");
  await page.getByPlaceholder("Search tasks, IDs or repositories").fill("ECM-3163");
  await page.getByRole("button", { name: /^ECM-3163 Add an activity tab$/ }).click();
  await expect(
    page.getByRole("heading", { name: "Add an activity tab", exact: true }),
  ).toBeVisible();
  await page.getByRole("tab", { name: "Evidence" }).click();
  await expect(page.getByText("All evidence verified", { exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "Open full report" })).toHaveAttribute(
    "href",
    /^\/evidence\/00000000-0000-4000-8000-000000003163\/[0-9a-f-]{36}$/,
  );
  await page.keyboard.press("Escape");
  await navigate(page, isMobile, "Overview");
  await page.getByRole("button", { name: "Pause admission", exact: true }).click();
  await expect(page.getByRole("alertdialog")).toContainText(
    "Running agents will finish their current work.",
  );
  await page.getByRole("button", { name: "Confirm pause", exact: true }).click();
  await expect(page.getByText("Admission paused", { exact: true }).first()).toBeVisible();
  const paused = await page.request.get("/api/factory/snapshot");
  const preserved = await paused.text();
  expect(preserved).toContain('"active":2');
  expect(preserved).toContain('"draining":true');
  await page.getByRole("button", { name: "Resume admission", exact: true }).click();
  await expect(page.getByText("Accepting new work", { exact: true }).first()).toBeVisible();
  await testInfo.attach("factory-console", {
    body: await page.screenshot({ fullPage: true }),
    contentType: "image/png",
  });
});

test("supported controls import a task and retry a settled implementation through Factory", async ({
  page,
  isMobile,
}, testInfo) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Import task", exact: true }).click();
  const suffix = testInfo.project.name === "web-chromium" ? "01" : "02";

  const taskOrigin =
    testInfo.project.name === "web-chromium"
      ? "https://app.notion.com/p/"
      : "https://www.notion.so/";

  await page.getByLabel("Task URL").fill(taskOrigin + "000000000000400080000000000000" + suffix);
  await page.getByRole("dialog").getByRole("button", { name: "Import task", exact: true }).click();
  await expect(page.getByText("Task imported into Factory.", { exact: true })).toBeVisible();
  await navigate(page, isMobile, "Tasks");
  const id = testInfo.project.name === "web-chromium" ? "3180" : "3184";
  await page.getByPlaceholder("Search tasks, IDs or repositories").fill("ECM-" + id);
  await page.getByRole("button", { name: new RegExp("^ECM-" + id + " ") }).click();
  await page.getByRole("button", { name: "Retry implementation", exact: true }).click();
  await page.getByRole("button", { name: "Confirm retry", exact: true }).click();
  await expect(page.getByText("Implementation queued.", { exact: true })).toBeVisible();
  await expect(page.getByRole("dialog").getByText("Queued", { exact: true })).toBeVisible();
  await testInfo.attach("implementation-retry", {
    body: await page.screenshot(),
    contentType: "image/png",
  });
});

test("operator can replay a completed QA trigger without losing its previous result", async ({
  page,
  isMobile,
}, testInfo) => {
  await page.goto("/");
  await navigate(page, isMobile, "Tasks");
  const id = isMobile ? "3183" : "3163";
  await page.getByPlaceholder("Search tasks, IDs or repositories").fill("ECM-" + id);
  await page.getByRole("button", { name: new RegExp("^ECM-" + id + " ") }).click();
  await page.getByRole("button", { name: "Retry QA", exact: true }).click();
  await expect(page.getByRole("alertdialog")).toContainText("same trigger");
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(page.getByRole("button", { name: "Retry QA", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Retry QA", exact: true }).click();
  await page.getByRole("button", { name: "Confirm QA retry", exact: true }).click();
  await expect(page.getByText("QA queued.", { exact: true })).toBeVisible();
  await expect(page.getByRole("dialog").getByText("QA queued", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Retry QA", exact: true })).toHaveCount(0);
  await page.getByRole("tab", { name: "Evidence", exact: true }).click();
  await expect(page.getByRole("link", { name: "Open full report" })).toBeVisible();
  await testInfo.attach("qa-trigger-retry", {
    body: await page.screenshot(),
    contentType: "image/png",
  });
});

test("unauthenticated and cross-origin management requests are rejected", async ({
  context,
  request,
}) => {
  await context.clearCookies();
  const denied = await context.request.get("/api/factory/snapshot");
  expect(denied.status()).toBe(401);

  const rejected = await request.post("/api/factory/actions", {
    headers: { origin: "https://untrusted.example" },
    data: { action: "pause" },
  });

  expect(rejected.status()).toBe(403);
});

test("expired sessions and identities outside the organization cannot access Factory", async ({
  context,
  page,
}) => {
  const outsider = await new SignJWT({
    email: "operator@outside.example",
    name: "Outsider",
    emailVerified: true,
  })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuer("product-factory-ui")
    .setAudience("product-factory-ui")
    .setSubject("outside")
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(new TextEncoder().encode(secret));

  await context.addCookies([
    {
      name: "factory-session",
      value: outsider,
      url: "http://127.0.0.1:3100",
      httpOnly: true,
      sameSite: "Lax",
    },
  ]);
  expect((await context.request.get("/api/factory/snapshot")).status()).toBe(401);

  const expired = await new SignJWT({
    email: "operator@example.com",
    name: "Operator",
    emailVerified: true,
  })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuer("product-factory-ui")
    .setAudience("product-factory-ui")
    .setSubject("expired")
    .setIssuedAt(1)
    .setExpirationTime(2)
    .sign(new TextEncoder().encode(secret));

  await context.addCookies([
    {
      name: "factory-session",
      value: expired,
      url: "http://127.0.0.1:3100",
      httpOnly: true,
      sameSite: "Lax",
    },
  ]);
  expect((await context.request.get("/api/factory/snapshot")).status()).toBe(401);
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Sign in to Factory" })).toBeVisible();
});
