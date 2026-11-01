import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { test, expect, type APIRequestContext } from "@playwright/test";
import * as v from "valibot";
import { signIn } from "./session";

// Public QA evidence on the Factory domain can fail in these ways; each is asserted below.
//  1. Anonymous readers are sent to sign-in instead of seeing the report.
//  2. A task URL shows another task's attempt, or an unknown attempt renders.
//  3. Screenshot bytes are altered or mislabelled, so images do not decode.
//  4. Video cannot play or seek because byte ranges are not honoured.
//  5. Served files differ from the uploaded evidence bytes.
//  6. An untrusted HTML artifact renders on the Factory origin instead of downloading.
//  7. Keys outside the accepted manifest (other files, traversal) are reachable.
//  8. Search engines are allowed to index evidence pages.
//  9. A report without uploaded files hides its verdict or pretends to have files.
//     A pass with a check it could not finish hides what remains unverified.
// 10. The console still sends operators to the S3 viewer instead of the Factory page.
// 11. A file cannot be opened by its manifest path, which is all an agent knows.

const fixtures = new URL("../../../tools/fixtures/qa-evidence/", import.meta.url);

const fixture = (name: string) => readFile(new URL(name, fixtures));

const passedTask = "00000000-0000-4000-8000-000000003163",
  otherPassedTask = "00000000-0000-4000-8000-000000003183",
  blockedTask = "00000000-0000-4000-8000-000000003180";

async function latestAttempt(request: APIRequestContext, taskId: string) {
  const response = await request.get(`/api/factory/tasks/${taskId}`);
  expect(response.status()).toBe(200);

  const detail = v.parse(
    v.object({ reports: v.array(v.object({ attemptId: v.string() })) }),
    await response.json(),
  );

  const attemptId = detail.reports[0]?.attemptId;

  if (!attemptId) {
    throw new Error(`Preview task ${taskId} has no accepted QA report`);
  }

  return attemptId;
}

test("a signed-out reader reviews a QA attempt's evidence on the Factory domain", async ({
  context,
  page,
}, testInfo) => {
  await signIn(context);
  await page.goto("/tasks");
  await page.getByPlaceholder("Search tasks, IDs or repositories").fill("ECM-3163");
  await page.getByRole("button", { name: /^ECM-3163 Add an activity tab$/ }).click();
  await page.getByRole("tab", { name: "Evidence" }).click();
  await page.getByRole("link", { name: "Open full report" }).click();
  await expect(page).toHaveURL(new RegExp(`/evidence/${passedTask}/[0-9a-f-]{36}$`));
  const evidenceUrl = page.url();

  await context.clearCookies();
  const opened = await page.goto(evidenceUrl);
  expect(opened?.status()).toBe(200);
  await expect(page).toHaveURL(evidenceUrl);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Add an activity tab");
  await expect(page.getByRole("heading", { name: "QA passed", exact: true })).toBeVisible();
  await expect(page.getByText("2 passed · 0 failed · 0 blocked")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Desktop interaction" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Mobile layout" })).toBeVisible();
  await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content", /noindex/);

  const desktop = page.getByRole("img", { name: "screenshots/desktop.png" });
  await desktop.scrollIntoViewIfNeeded();
  await expect
    .poll(() => desktop.evaluate((image: HTMLImageElement) => image.naturalWidth))
    .toBe(720);
  const desktopSource = await desktop.getAttribute("src");
  expect(desktopSource).toMatch(/^\/evidence\//);

  const video = page.locator('video[aria-label="video/interaction.webm"]');
  await video.scrollIntoViewIfNeeded();
  await video.evaluate(async (element: HTMLVideoElement) => {
    element.muted = true;
    await element.play();
  });
  await expect
    .poll(() => video.evaluate((element: HTMLVideoElement) => element.currentTime))
    .toBeGreaterThan(0);
  await video.evaluate((element: HTMLVideoElement) => element.pause());

  const videoSource = await video.getAttribute("src");
  const expectedVideo = await fixture("interaction.webm");
  const whole = await page.request.get(videoSource ?? "");
  expect(whole.status()).toBe(200);
  expect(whole.headers()["content-type"]).toBe("video/webm");
  expect(Buffer.compare(await whole.body(), expectedVideo)).toBe(0);

  const partial = await page.request.get(videoSource ?? "", {
    headers: { range: "bytes=100-199" },
  });

  expect(partial.status()).toBe(206);
  expect(partial.headers()["content-range"]).toBe(`bytes 100-199/${expectedVideo.length}`);
  expect(Buffer.compare(await partial.body(), expectedVideo.subarray(100, 200))).toBe(0);

  const screenshot = await page.request.get(desktopSource ?? "");
  expect(Buffer.compare(await screenshot.body(), await fixture("desktop.png"))).toBe(0);

  const snapshotLink = page.getByRole("link", { name: "snapshots/page.html" });
  const snapshot = await page.request.get((await snapshotLink.getAttribute("href")) ?? "");
  expect(snapshot.status()).toBe(200);

  expect(snapshot.headers()["content-type"]).toBe("application/octet-stream");
  expect(snapshot.headers()["content-disposition"]).toMatch(/^attachment/);
  expect(snapshot.headers()["x-content-type-options"]).toBe("nosniff");
  expect(snapshot.headers()["content-security-policy"]).toContain("sandbox");
  expect(Buffer.compare(await snapshot.body(), await fixture("page.html"))).toBe(0);

  const log = await page.request.get(
    (await page.getByRole("link", { name: "diagnostics/console.log" }).getAttribute("href")) ?? "",
  );

  expect(log.headers()["content-type"]).toBe("text/plain; charset=utf-8");
  expect(Buffer.compare(await log.body(), await fixture("console.txt"))).toBe(0);

  // Agents fixing a failed check know a file's path, not its ID.
  const byPath = await page.request.get(
    `${new URL(evidenceUrl).pathname}/artifacts/${encodeURIComponent("diagnostics/console.log")}`,
  );

  expect(byPath.status()).toBe(200);
  expect(Buffer.compare(await byPath.body(), await fixture("console.txt"))).toBe(0);

  const json = await page.request.get(
    (await page.getByRole("link", { name: "JSON report" }).getAttribute("href")) ?? "",
  );

  const packaged = v.parse(
    v.object({ task: v.object({ id: v.string() }), attempt: v.object({ id: v.string() }) }),
    await json.json(),
  );

  expect(packaged.task.id).toBe(passedTask);
  expect(evidenceUrl.endsWith(`/${packaged.attempt.id}`)).toBe(true);

  await testInfo.attach("public-evidence-page", {
    body: await page.screenshot({ fullPage: true }),
    contentType: "image/png",
  });
  await testInfo.attach("public-evidence-receipt", {
    body: JSON.stringify(
      {
        anonymous: true,
        robots: await page.locator('meta[name="robots"]').getAttribute("content"),
        screenshotWidth: 720,
        videoPlayed: true,
        rangeStatus: partial.status(),
        untrustedHtml: snapshot.headers()["content-disposition"],
      },
      null,
      2,
    ),
    contentType: "application/json",
  });
});

test("evidence routes refuse other tasks' attempts, unknown attempts and keys outside the manifest", async ({
  context,
  request,
}) => {
  await signIn(context);
  const attempt = await latestAttempt(context.request, passedTask);
  const otherAttempt = await latestAttempt(context.request, otherPassedTask);
  await context.clearCookies();
  const base = `/evidence/${passedTask}/${attempt}`;

  expect((await request.get(base)).status()).toBe(200);
  expect((await request.get(`/evidence/${passedTask}/${otherAttempt}`)).status()).toBe(404);
  expect((await request.get(`/evidence/${otherPassedTask}/${attempt}`)).status()).toBe(404);
  expect((await request.get(`/evidence/${passedTask}/${randomUUID()}`)).status()).toBe(404);

  const outside = [
    "artifacts/screenshot-999",
    "artifacts/..%2Fmanifest.json",
    "files/manifest.json",
    "files/report.html",
  ];

  const statuses = await Promise.all(
    outside.map(async (path) => [path, (await request.get(`${base}/${path}`)).status()]),
  );

  expect(statuses).toEqual(outside.map((path) => [path, 404]));

  expect(
    (
      await request.get(`/evidence/${otherPassedTask}/${attempt}/artifacts/screenshot-001`)
    ).status(),
  ).toBe(404);
});

test("a blocked report without uploaded files still shows its verdict", async ({
  context,
  page,
}) => {
  await signIn(context);
  const attempt = await latestAttempt(context.request, blockedTask);
  await context.clearCookies();
  await page.goto(`/evidence/${blockedTask}/${attempt}`);
  await expect(page.getByRole("heading", { name: "QA blocked", exact: true })).toBeVisible();
  await expect(
    page.getByText("Deployment identity requires review before the UI checks can begin."),
  ).toBeVisible();
  await expect(page.getByText("Evidence files were not uploaded")).toBeVisible();
  await expect(page.getByRole("img")).toHaveCount(0);
  await expect(page.getByRole("link", { name: "JSON report" })).toHaveCount(0);
});

test("a pass with an unfinished check says what remains unverified", async ({ context, page }) => {
  await signIn(context);
  const attempt = await latestAttempt(context.request, otherPassedTask);
  await context.clearCookies();
  await page.goto(`/evidence/${otherPassedTask}/${attempt}`);
  await expect(
    page.getByRole("heading", { name: "QA passed with limitations", exact: true }),
  ).toBeVisible();
  await expect(page.getByText("2 passed · 0 failed · 1 blocked")).toBeVisible();
  await expect(
    page.getByRole("alert").filter({ hasText: "What remains unverified" }),
  ).toContainText(
    "External storage upload — The sandbox has no access to the external storage provider.",
  );
});
