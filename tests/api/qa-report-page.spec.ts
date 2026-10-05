import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { finalizeQaArtifacts } from "../../src/worker/qa-artifacts.ts";
import type { QaWorkerProcessInput } from "../../src/dispatcher/local-qa-process-launcher.ts";

// This browser boundary owns layout, escaping, canonical links and actual media
// playback. Upload metadata and independent acceptance have separate owners.
test("a finalized QA page lets a reviewer inspect checks, screenshots, video and every artifact", async ({
  browser,
  page,
}, testInfo) => {
  const root = await mkdtemp(join(tmpdir(), "qa-report-page-"));
  const artifacts = join(root, "artifacts");
  const title = 'Report <script>window.reportInjected = true</script> & "review"';
  const observed = '<img src=x onerror="window.reportInjected = true"> is literal evidence';
  const requested: string[] = [];

  const server = createServer((request, response) => {
    void (async () => {
      const path = decodeURIComponent(new URL(request.url ?? "/", "http://fixture").pathname);
      requested.push(path);

      if (path === "/capture") {
        response.writeHead(200, { "content-type": "text/html" }).end("<h1>Synthetic capture</h1>");

        return;
      }

      if (!path.startsWith("/evidence/") || path.split("/").includes("..")) {
        response.writeHead(404).end();

        return;
      }

      const file = path.slice("/evidence/".length);
      const bytes = await readFile(join(artifacts, file));

      const mime = file.endsWith(".html")
        ? "text/html; charset=utf-8"
        : file.endsWith(".png")
          ? "image/png"
          : file.endsWith(".webm")
            ? "video/webm"
            : "text/plain; charset=utf-8";

      response.writeHead(200, { "content-type": mime, "content-length": bytes.length }).end(bytes);
    })().catch(() => response.writeHead(404).end());
  });

  let capture: Awaited<ReturnType<typeof browser.newContext>> | undefined;

  try {
    await mkdir(join(artifacts, "video"), { recursive: true });
    await mkdir(join(artifacts, "screenshots"));
    await mkdir(join(artifacts, "snapshots"));
    await writeFile(join(artifacts, "snapshots", "view #1?.yml"), observed);
    await writeFile(join(artifacts, "unclaimed.log"), "Unassociated diagnostics\n");
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();

    if (!address || !(address instanceof Object)) {
      throw new Error("Missing report fixture port");
    }

    const origin = `http://127.0.0.1:${address.port}`;
    capture = await browser.newContext({
      recordVideo: { dir: join(artifacts, "video"), size: { width: 640, height: 480 } },
    });
    const capturedPage = await capture.newPage();
    await capturedPage.goto(`${origin}/capture`);
    await expect(capturedPage.getByRole("heading", { name: "Synthetic capture" })).toBeVisible();
    await capturedPage.screenshot({ path: join(artifacts, "screenshots", "review #1?.png") });
    await capture.close();
    capture = undefined;

    const input: QaWorkerProcessInput = {
      request: {
        attemptId: "attempt-browser-report",
        claim: {
          id: "claim-report",
          taskId: "task-report",
          taskVersion: 1,
          workType: "qa",
          claimId: "claim-report",
          status: "claimed",
          claimedAt: "2026-10-03T00:00:00Z",
          createdAt: "2026-10-03T00:00:00Z",
          consumedAt: null,
        },
        task: {
          id: "task-report",
          title,
          description: "Synthetic viewer proof",
          summary: null,
          source: "notion",
          sourceId: "synthetic-page",
          externalId: null,
          complexity: "S",
          taskTypes: [],
          pullRequests: [],
          state: "in_qa",
          version: 1,
          queueEntry: null,
          activeAttempt: null,
          createdAt: "2026-10-03T00:00:00Z",
          updatedAt: "2026-10-03T00:00:00Z",
        },
      },
      authorization: { bearerToken: "synthetic-report-token" },
      artifactDirectory: artifacts,
      runtimeSelection: { client: "staging", backend: "staging" },
      resultUrls: { passed: "unused", failed: "unused", blocked: "unused" },
    };

    const finalized = await finalizeQaArtifacts(input, {
      outcome: "passed",
      summary: "The synthetic check passed; markup must remain text.",
      blockingReason: null,
      repositories: [],
      checks: [
        {
          checkId: "literal-evidence",
          name: "Review literal evidence",
          expected: "Markup cannot execute",
          observed,
          status: "passed",
          startedAt: "2020-01-01T00:00:00Z",
          completedAt: "2099-01-01T00:00:00Z",
          evidence: ["snapshots/view #1?.yml"],
        },
      ],
    });

    // A missing page is the escaped defect, not a fabricated renderer fixture.
    await expect(readFile(join(artifacts, "report.html"), "utf8")).resolves.toContain(
      "<!doctype html>",
    );
    await page.goto(`${origin}/evidence/report.html`);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(title);
    await expect(page.getByText("1 passed · 0 failed · 0 blocked", { exact: true })).toBeVisible();
    await expect(page.getByText(observed, { exact: true })).toBeVisible();
    expect(await page.evaluate(() => "reportInjected" in window)).toBe(false);
    await expect(page.locator("script, iframe, object, embed")).toHaveCount(0);

    const image = page.getByRole("img", { name: "screenshot-001" });
    await image.scrollIntoViewIfNeeded();
    await expect(image).toBeVisible();
    expect(
      await image.evaluate((element: HTMLImageElement) => element.naturalWidth),
    ).toBeGreaterThan(0);
    const fullImage = page.getByRole("link", { name: "Open screenshot-001" });
    expect(await fullImage.getAttribute("href")).toContain("%23");
    expect(await fullImage.getAttribute("href")).toContain("%3F");

    const video = page.locator("video");
    await video.scrollIntoViewIfNeeded();
    await expect(video).toHaveCount(1);
    await video.evaluate(async (element: HTMLVideoElement) => {
      element.muted = true;
      await element.play();
    });
    await expect
      .poll(() => video.evaluate((element: HTMLVideoElement) => element.currentTime))
      .toBeGreaterThan(0);
    await video.evaluate((element: HTMLVideoElement) => element.pause());

    const inventory = page.getByRole("region", { name: "All artifacts" });
    await expect(inventory.getByRole("link")).toHaveCount(finalized.manifest.artifacts.length);

    await Promise.all(
      finalized.manifest.artifacts.map(async (artifact) => {
        const response = await page.request.get(
          `${origin}/evidence/${artifact.path.split("/").map(encodeURIComponent).join("/")}`,
        );

        expect(response.status()).toBe(200);
        expect((await response.body()).length).toBe(artifact.bytes);
      }),
    );

    await Promise.all(
      ["Markdown report", "JSON report", "Artifact manifest"].map(async (name) => {
        const href = await page.getByRole("link", { name, exact: true }).getAttribute("href");

        expect((await page.request.get(new URL(href ?? "", page.url()).href)).status()).toBe(200);
      }),
    );

    await page.setViewportSize({ width: 390, height: 844 });
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    ).toBe(true);
    await testInfo.attach("qa-report-page", {
      body: await readFile(join(artifacts, "report.html")),
      contentType: "text/html",
    });
    await testInfo.attach("qa-report-mobile", {
      body: await page.screenshot({ fullPage: true }),
      contentType: "image/png",
    });
    await testInfo.attach("qa-report-receipt", {
      body: JSON.stringify({
        outcome: finalized.deliveryReport.outcome,
        artifacts: finalized.manifest.artifacts.length,
        requested,
        videoPlayed: true,
        markupExecuted: false,
      }),
      contentType: "application/json",
    });

    const limitation = {
      checkId: "external-access",
      name: "External <script>window.reportInjected = true</script> access",
      expected: "External access can be verified",
      observed: '<img src=x onerror="window.reportInjected = true"> Access denied by sandbox',
      status: "blocked" as const,
      startedAt: "2020-01-01T00:00:00Z",
      completedAt: "2099-01-01T00:00:00Z",
      evidence: [],
    };

    const limited = await finalizeQaArtifacts(input, {
      ...finalized.deliveryReport,
      checks: [...finalized.deliveryReport.checks, limitation],
    });

    expect(limited.deliveryReport.outcome).toBe("passed");
    expect(limited.deliveryReport.checks[1]?.status).toBe("blocked");
    await page.reload();
    await expect(
      page.getByRole("heading", { name: "QA Passed with limitations", exact: true }),
    ).toBeVisible();
    const unverified = page.getByRole("region", { name: "What remains unverified" });
    await expect(unverified.getByRole("listitem")).toHaveText(
      `${limitation.name} — ${limitation.observed}`,
    );
    await expect(
      page.getByRole("heading", { name: `2. ${limitation.name} — blocked`, exact: true }),
    ).toBeVisible();
    expect(await page.evaluate(() => "reportInjected" in window)).toBe(false);
    const markdown = await page.request.get(`${origin}/evidence/report.md`);
    expect(await markdown.text()).toContain("**Outcome:** Passed with limitations");
    expect(await markdown.text()).toContain("## What remains unverified");
    await testInfo.attach("qa-report-limitations", {
      body: await readFile(join(artifacts, "report.html")),
      contentType: "text/html",
    });
    await testInfo.attach("qa-report-limitations-screenshot", {
      body: await page.screenshot({ fullPage: true }),
      contentType: "image/png",
    });

    const historical = await finalizeQaArtifacts(input, {
      ...limited.deliveryReport,
      outcome: "blocked",
      blockingReason: "Historical blocked result",
    });

    expect(historical.deliveryReport.outcome).toBe("blocked");
    await page.reload();
    await expect(page.getByRole("heading", { name: "QA blocked", exact: true })).toBeVisible();
    expect(await readFile(join(artifacts, "report.md"), "utf8")).toContain("**Outcome:** Blocked");
    // A passing agent check is not a passing handoff when required media is
    // missing. The page must show the producer's effective blocked outcome.
    await rm(join(artifacts, "screenshots"), { recursive: true });
    await rm(join(artifacts, "video"), { recursive: true });
    const incomplete = await finalizeQaArtifacts(input, limited.deliveryReport);
    expect(incomplete.deliveryReport.outcome).toBe("blocked");
    await page.reload();
    await expect(page.getByRole("heading", { name: "QA blocked", exact: true })).toBeVisible();
    expect(await readFile(join(artifacts, "report.md"), "utf8")).toContain("**Outcome:** Blocked");
    await expect(page.getByRole("region", { name: "What remains unverified" })).toHaveCount(0);

    const warnings = page
      .getByRole("region", { name: "Evidence package — incomplete", exact: true })
      .getByRole("listitem");

    await expect(
      warnings.filter({ hasText: /^Check literal-evidence .*: No browser video was finalized\.$/ }),
    ).toBeVisible();
    await expect(
      warnings.filter({
        hasText: /^Check literal-evidence .*: No browser screenshot was captured\.$/,
      }),
    ).toBeVisible();
    await testInfo.attach("qa-report-incomplete", {
      body: await readFile(join(artifacts, "report.html")),
      contentType: "text/html",
    });
  } finally {
    await capture?.close();
    // Reloaded video requests can keep sockets active after the assertions.
    // This fixture owns those connections; finish them before awaiting close.
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await rm(root, { recursive: true, force: true });
  }
});
