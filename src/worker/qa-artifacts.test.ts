import {
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import * as v from "valibot";
import type { QaWorkerProcessInput } from "../dispatcher/local-qa-process-launcher.ts";
import {
  finalizeQaArtifacts,
  prepareQaArtifactDirectory,
  QA_MANIFEST_FILENAME,
  QA_REPORT_JSON_FILENAME,
  QA_REPORT_MARKDOWN_FILENAME,
} from "./qa-artifacts.ts";
import type { QaAgentReport } from "./qa-report.ts";

describe("QA artifacts", () => {
  it("generates an attempt-specific Playwright config with video recording", async () => {
    await withTemporaryAttempt(async (artifactDirectory) => {
      const baseConfigPath = join(artifactDirectory, "base-config.json");

      await writeFile(
        baseConfigPath,
        JSON.stringify({
          capabilities: ["core"],
          saveSession: true,
          console: { level: "info" },
        }),
      );

      const generatedPath = await prepareQaArtifactDirectory(artifactDirectory, baseConfigPath);

      const generated = v.parse(
        v.object({
          outputDir: v.string(),
          browser: v.object({
            contextOptions: v.object({
              recordVideo: v.object({
                dir: v.string(),
                size: v.object({ width: v.number(), height: v.number() }),
              }),
              recordHar: v.object({
                path: v.string(),
                content: v.string(),
                mode: v.string(),
              }),
            }),
          }),
        }),
        JSON.parse(await readFile(generatedPath, "utf8")),
      );

      expect(generated.outputDir).toBe(join(artifactDirectory, "internal/playwright-output"));
      expect(generated.browser.contextOptions.recordVideo).toEqual({
        dir: join(artifactDirectory, "video"),
        size: { width: 1440, height: 1000 },
      });
      expect(generated.browser.contextOptions.recordHar).toEqual({
        path: join(artifactDirectory, "internal/network.har"),
        content: "embed",
        mode: "minimal",
      });
      expect(generated).not.toHaveProperty("saveVideo");
    });
  });

  it("normalizes MCP output and writes a complete, reviewable evidence package", async () => {
    await withTemporaryAttempt(async (artifactDirectory) => {
      const rawOutput = join(artifactDirectory, "internal/playwright-output");

      await mkdir(join(rawOutput, "session-1"), { recursive: true });
      await mkdir(join(artifactDirectory, "video"), { recursive: true });
      await writeFile(join(rawOutput, "page-2026-04-20.png"), "image");
      await writeFile(join(rawOutput, "page-2026-04-20.yml"), "snapshot");
      await writeFile(join(rawOutput, "page-duplicate.yml"), "snapshot");
      await writeFile(join(rawOutput, "console-2026-04-20.log"), "console");
      await writeFile(join(rawOutput, "session-1", "session.md"), "session");
      await writeFile(join(rawOutput, "unclassified.txt"), "preserved");
      await writeFile(join(artifactDirectory, "video", "recording.webm"), "video");
      await writeFile(join(artifactDirectory, "internal", "qa-checks.jsonl"), "journal");
      await writeFile(
        join(artifactDirectory, "internal", "network.har"),
        JSON.stringify({
          log: {
            entries: [
              {
                startedDateTime: "2026-04-20T10:00:10.000Z",
                time: 42,
                request: {
                  method: "GET",
                  url: "https://client.test/api/videos?token=secret",
                  headers: [{ name: "authorization", value: "secret" }],
                },
                response: {
                  status: 200,
                  statusText: "OK",
                  headers: [{ name: "set-cookie", value: "secret" }],
                  content: { mimeType: "application/json", text: "private response" },
                },
              },
            ],
          },
        }),
      );
      await utimes(
        join(rawOutput, "page-2026-04-20.yml"),
        new Date("2026-04-20T10:00:20.000Z"),
        new Date("2026-04-20T10:00:20.000Z"),
      );
      await utimes(
        join(rawOutput, "page-duplicate.yml"),
        new Date("2026-04-20T10:01:20.000Z"),
        new Date("2026-04-20T10:01:20.000Z"),
      );

      const finalized = await finalizeQaArtifacts(
        qaInput(artifactDirectory),
        qaReport("passed"),
        new Date("2026-04-20T10:02:00.000Z"),
      );

      expect(finalized.deliveryReport.outcome).toBe("passed");
      expect(finalized.deliveryReport.evidencePackage).toEqual({
        status: "complete",
        warnings: [],
        directory: artifactDirectory,
        report: "report.json",
        manifest: "manifest.json",
      });
      expect(finalized.report.evidence).toEqual({
        status: "complete",
        warnings: [],
      });
      expect(finalized.manifest.artifacts.map(({ kind }) => kind)).toEqual(
        expect.arrayContaining([
          "console",
          "internal",
          "network",
          "screenshot",
          "session",
          "snapshot",
          "video",
        ]),
      );

      const screenshot = finalized.manifest.artifacts.find(
        (artifact) => artifact.kind === "screenshot",
      );

      expect(screenshot?.id).toMatch(/^screenshot-\d{3}$/u);
      expect(screenshot?.path).toMatch(/^screenshots\/\d{3}-page-2026-04-20\.png$/u);
      expect(screenshot?.sha256).toMatch(/^[a-f0-9]{64}$/u);
      expect(finalized.manifest.artifacts).toContainEqual(
        expect.objectContaining({
          kind: "internal",
          path: "internal/playwright-output/unclassified.txt",
        }),
      );

      const snapshots = finalized.manifest.artifacts.filter(
        (artifact) => artifact.kind === "snapshot",
      );

      expect(snapshots).toHaveLength(1);
      expect(snapshots[0]?.capturedAt).toEqual([
        "2026-04-20T10:00:20.000Z",
        "2026-04-20T10:01:20.000Z",
      ]);
      expect(finalized.manifest.artifacts.map(({ path }) => path)).not.toEqual(
        expect.arrayContaining([
          QA_MANIFEST_FILENAME,
          QA_REPORT_JSON_FILENAME,
          QA_REPORT_MARKDOWN_FILENAME,
          "internal/playwright-mcp.json",
        ]),
      );
      expect(finalized.report.checks[0]?.evidenceIds).toEqual(
        expect.arrayContaining([
          expect.stringMatching(/^console-/u),
          expect.stringMatching(/^network-/u),
          expect.stringMatching(/^screenshot-/u),
          expect.stringMatching(/^snapshot-/u),
          expect.stringMatching(/^video-/u),
        ]),
      );

      const markdown = await readFile(join(artifactDirectory, QA_REPORT_MARKDOWN_FILENAME), "utf8");

      const serializedReport = v.parse(
        v.object({ verdict: v.object({ outcome: v.string() }) }),
        JSON.parse(await readFile(join(artifactDirectory, QA_REPORT_JSON_FILENAME), "utf8")),
      );

      expect(markdown).toContain("# QA report — Repair board loading");
      expect(markdown).toContain("**Outcome:** Passed");
      expect(markdown).toContain("[screenshot — screenshot-");
      expect(markdown).toContain("[Artifact manifest](manifest.json)");
      // Factory evidence pages replace the static HTML viewer.
      expect(finalized.manifest.reportFiles["report.html"]).toBeUndefined();
      await expect(readFile(join(artifactDirectory, "report.html"))).rejects.toThrow(/ENOENT/u);

      // A pass that records a check it could not finish says so in the Markdown report.
      const passed = qaReport("passed");

      await finalizeQaArtifacts(
        qaInput(artifactDirectory),
        {
          ...passed,
          checks: [
            ...passed.checks,
            {
              checkId: "external-access",
              name: "External access",
              status: "blocked",
              expected: "External access can be verified",
              observed: "Access denied by sandbox",
              startedAt: "2026-04-20T10:01:00.000Z",
              completedAt: "2026-04-20T10:01:30.000Z",
              evidence: [],
            },
          ],
        },
        new Date("2026-04-20T10:02:00.000Z"),
      );

      const limited = await readFile(join(artifactDirectory, QA_REPORT_MARKDOWN_FILENAME), "utf8");

      expect(limited).toContain("**Outcome:** Passed with limitations");
      expect(limited).toContain(
        "## What remains unverified\n\n- External access — Access denied by sandbox",
      );
      expect(serializedReport.verdict.outcome).toBe("passed");
      await expect(
        readFile(join(artifactDirectory, "diagnostics/network.jsonl"), "utf8"),
      ).resolves.toBe(
        `${JSON.stringify({
          startedAt: "2026-04-20T10:00:10.000Z",
          durationMs: 42,
          method: "GET",
          url: "https://client.test/api/videos",
          status: 200,
          statusText: "OK",
          mimeType: "application/json",
        })}\n`,
      );
      await expect(
        readFile(join(artifactDirectory, "internal/network.har"), "utf8"),
      ).rejects.toMatchObject({ code: "ENOENT" });
    });
  });

  it("associates one deduplicated artifact with every matching check interval", async () => {
    await withTemporaryAttempt(async (artifactDirectory) => {
      const rawOutput = join(artifactDirectory, "internal/playwright-output");
      const firstSnapshot = join(rawOutput, "page-first.yml");
      const secondSnapshot = join(rawOutput, "page-second.yml");

      await mkdir(rawOutput, { recursive: true });
      await writeFile(firstSnapshot, "same snapshot");
      await writeFile(secondSnapshot, "same snapshot");
      await utimes(
        firstSnapshot,
        new Date("2026-04-20T10:00:30.000Z"),
        new Date("2026-04-20T10:00:30.000Z"),
      );
      await utimes(
        secondSnapshot,
        new Date("2026-04-20T10:02:30.000Z"),
        new Date("2026-04-20T10:02:30.000Z"),
      );

      const input = qaInput(artifactDirectory);

      const report: QaAgentReport = {
        outcome: "passed",
        summary: "Both states were observed.",
        blockingReason: null,
        repositories: [],
        checks: [
          qaCheck("first", "2026-04-20T10:00:00.000Z", "2026-04-20T10:01:00.000Z"),
          qaCheck("second", "2026-04-20T10:02:00.000Z", "2026-04-20T10:03:00.000Z"),
        ],
      };

      const finalized = await finalizeQaArtifacts(
        {
          ...input,
          request: {
            ...input.request,
            task: input.request.task,
          },
        },
        report,
      );

      const snapshotArtifacts = finalized.manifest.artifacts.filter(
        (artifact) => artifact.kind === "snapshot",
      );

      expect(snapshotArtifacts).toHaveLength(1);
      expect(finalized.report.checks.map(({ evidenceIds }) => evidenceIds)).toEqual([
        ["snapshot-001"],
        ["snapshot-001"],
      ]);
      expect(
        (await readdir(join(artifactDirectory, "snapshots"))).filter((path) =>
          path.endsWith(".yml"),
        ),
      ).toHaveLength(1);
    });
  });

  it.each([
    { capturedAt: "2026-04-20T09:59:59Z", method: "browser", claimed: true, pass: false },
    { capturedAt: "2026-04-20T10:01:01Z", method: "browser", claimed: true, pass: false },
    { capturedAt: "2026-04-20T10:00:30Z", method: "browser", claimed: true, pass: true },
    { capturedAt: "2026-04-20T09:59:59Z", method: undefined, claimed: true, pass: true },
    { capturedAt: "2026-04-20T09:59:59Z", method: undefined, claimed: false, pass: true },
    { capturedAt: "2026-04-20T09:59:59Z", method: "browser", claimed: false, pass: false },
  ] as const)(
    "times browser screenshots while preserving historical capture compatibility: $capturedAt $method claimed=$claimed",
    async ({ capturedAt, method, claimed, pass }) => {
      await withTemporaryAttempt(async (artifactDirectory) => {
        await mkdir(join(artifactDirectory, "screenshots"));
        await mkdir(join(artifactDirectory, "video"));
        const path = "screenshots/claimed.png";
        await writeFile(join(artifactDirectory, path), "screenshot");
        await writeFile(join(artifactDirectory, "video/session.webm"), "session video");
        await utimes(join(artifactDirectory, path), new Date(capturedAt), new Date(capturedAt));

        const finalized = await finalizeQaArtifacts(qaInput(artifactDirectory), {
          ...qaReport("passed"),
          checks: [
            {
              ...qaCheck("browser", "2026-04-20T10:00:00Z", "2026-04-20T10:01:00Z"),
              method,
              evidence: claimed ? [path] : [],
            },
          ],
        });

        expect(finalized.deliveryReport.outcome).toBe(pass ? "passed" : "blocked");
        expect(finalized.report.checks[0]?.evidenceIds.includes("screenshot-001")).toBe(
          pass && claimed,
        );
      });
    },
  );

  it("preserves separately claimed identical command logs and still deduplicates ambient logs", async () => {
    await withTemporaryAttempt(async (artifactDirectory) => {
      await mkdir(join(artifactDirectory, "diagnostics"));
      const paths = ["diagnostics/console-command-a.log", "diagnostics/console-command-b.log"];
      const captures = ["2026-04-20T10:00:30Z", "2026-04-20T10:02:30Z"];

      await Promise.all(
        paths.map(async (path, index) => {
          const time = new Date(captures[index] ?? "");
          await writeFile(join(artifactDirectory, path), "command succeeded");
          await utimes(join(artifactDirectory, path), time, time);
        }),
      );

      await writeFile(join(artifactDirectory, "diagnostics/console-ambient-a.log"), "ambient");
      await writeFile(join(artifactDirectory, "diagnostics/console-ambient-b.log"), "ambient");

      const checks = [
        qaCheck("first", "2026-04-20T10:00:00Z", "2026-04-20T10:01:00Z"),
        qaCheck("second", "2026-04-20T10:02:00Z", "2026-04-20T10:03:00Z"),
      ].map((check, index) => ({
        ...check,
        method: "command" as const,
        evidence: [paths[index] ?? ""],
      }));

      const finalized = await finalizeQaArtifacts(qaInput(artifactDirectory), {
        ...qaReport("passed"),
        checks,
      });

      expect(finalized.deliveryReport.outcome).toBe("passed");
      expect(finalized.report.evidence.warnings).toEqual([]);
      expect(
        finalized.manifest.artifacts
          .filter((artifact) => artifact.kind === "console")
          .map((artifact) => artifact.path),
      ).toEqual(["diagnostics/console-ambient-a.log", ...paths]);
      expect(await readFile(join(artifactDirectory, paths[1] ?? ""), "utf8")).toBe(
        "command succeeded",
      );
    });
  });

  it.each([
    { method: "browser", files: ["video/run.webm", "screenshots/state.png"], pass: true },
    { method: "browser", files: ["video/run.webm"], pass: false },
    { method: "browser", files: ["screenshots/state.png"], pass: false },
    { method: "http", files: ["diagnostics/backend-network-requests.jsonl"], pass: true },
    { method: "http", files: [], pass: false },
    { method: "http", files: ["diagnostics/network.json"], pass: false },
    { method: "http", files: ["video/run.webm", "screenshots/state.png"], pass: false },
    { method: "command", files: ["diagnostics/command.log"], pass: true },
    { method: "command", files: ["diagnostics/console-command.log"], pass: true },
    { method: "command", files: [], pass: false },
    { method: "command", files: ["internal/qa-checks.jsonl"], pass: false },
    { method: "command", files: ["video/run.webm", "screenshots/state.png"], pass: false },
    { method: undefined, files: ["video/run.webm", "screenshots/state.png"], pass: true },
    { method: undefined, files: ["diagnostics/backend-network-requests.jsonl"], pass: false },
    { method: undefined, files: [], pass: false },
  ] as const)(
    "gates $method checks on their relevant saved evidence: $files",
    async ({ method, files, pass }) => {
      await withTemporaryAttempt(async (artifactDirectory) => {
        await Promise.all(
          files.map(async (path) => {
            await mkdir(join(artifactDirectory, path, ".."), { recursive: true });
            await writeFile(
              join(artifactDirectory, path),
              path === "diagnostics/backend-network-requests.jsonl"
                ? JSON.stringify({
                    startedAt: "2026-04-20T10:00:10.000Z",
                    finishedAt: "2026-04-20T10:00:20.000Z",
                    method: "GET",
                    path: "boards",
                  }) + "\n"
                : "captured verification evidence",
            );
          }),
        );

        const report = qaReport("passed");

        const finalized = await finalizeQaArtifacts(qaInput(artifactDirectory), {
          ...report,
          checks: report.checks.map((check) => ({ ...check, method, evidence: [...files] })),
        });

        expect(finalized.deliveryReport.outcome).toBe(pass ? "passed" : "blocked");
        expect(finalized.report.evidence.status).toBe(pass ? "complete" : "incomplete");
        expect(finalized.report.checks[0]).toMatchObject(
          method ? { method } : { checkId: "task-check" },
        );

        const saved = v.parse(
          v.object({ checks: v.array(v.object({ method: v.optional(v.string()) })) }),
          JSON.parse(await readFile(join(artifactDirectory, "report.json"), "utf8")),
        );

        expect(saved.checks[0]?.method).toBe(method);
      });
    },
  );

  it.each([
    { method: "http", path: "diagnostics/backend-network-requests.jsonl", contents: "" },
    { method: "command", path: "diagnostics/command.log", contents: "" },
    { method: "command", path: "diagnostics/command.log", contents: null },
  ] as const)("blocks missing or empty $method evidence", async ({ method, path, contents }) => {
    await withTemporaryAttempt(async (artifactDirectory) => {
      if (contents !== null) {
        await mkdir(join(artifactDirectory, "diagnostics"), { recursive: true });
        await writeFile(join(artifactDirectory, path), contents);
      }

      const report = qaReport("passed");

      const finalized = await finalizeQaArtifacts(qaInput(artifactDirectory), {
        ...report,
        checks: report.checks.map((check) => ({ ...check, method, evidence: [path] })),
      });

      expect(finalized.deliveryReport.outcome).toBe("blocked");
      expect(finalized.report.evidence.status).toBe("incomplete");
    });
  });

  it.each([
    "not JSON",
    JSON.stringify({ startedAt: "2026-04-20T10:00:10Z" }),
    JSON.stringify({ startedAt: "invalid", finishedAt: "invalid" }),
    JSON.stringify({ startedAt: "2026-04-20T10:00:20Z", finishedAt: "2026-04-20T10:00:10Z" }),
    JSON.stringify({ startedAt: "2026-04-20T09:59:59Z", finishedAt: "2026-04-20T10:00:10Z" }),
    JSON.stringify({ startedAt: "2026-04-20T10:00:10Z", finishedAt: "2026-04-20T10:01:01Z" }),
  ])("does not accept broken or out-of-check HTTP receipts: %s", async (receipt) => {
    await withTemporaryAttempt(async (artifactDirectory) => {
      await mkdir(join(artifactDirectory, "diagnostics"), { recursive: true });
      await writeFile(
        join(artifactDirectory, "diagnostics/backend-network-requests.jsonl"),
        receipt + "\n",
      );

      const finalized = await finalizeQaArtifacts(qaInput(artifactDirectory), {
        ...qaReport("passed"),
        checks: [
          {
            ...qaCheck("http", "2026-04-20T10:00:00Z", "2026-04-20T10:01:00Z"),
            method: "http" as const,
          },
        ],
      });

      expect(finalized.deliveryReport.outcome).toBe("blocked");
    });
  });

  it("associates timed HTTP receipts with matching checks, not later checks or stale captures", async () => {
    await withTemporaryAttempt(async (artifactDirectory) => {
      await mkdir(join(artifactDirectory, "diagnostics"), { recursive: true });
      const path = join(artifactDirectory, "diagnostics/backend-network-requests.jsonl");
      await writeFile(
        path,
        JSON.stringify({
          startedAt: "2026-04-20T10:00:10Z",
          finishedAt: "2026-04-20T10:00:20Z",
          method: "GET",
          path: "boards",
        }) + "\n",
      );

      const http = {
        ...qaCheck("http", "2026-04-20T10:00:00Z", "2026-04-20T10:01:00Z"),
        method: "http" as const,
      };

      const report = { ...qaReport("passed"), checks: [http, { ...http, checkId: "overlap" }] };
      const accepted = await finalizeQaArtifacts(qaInput(artifactDirectory), report);

      expect(accepted.deliveryReport.outcome).toBe("passed");

      const associations = accepted.report.checks.map((check) => check.evidenceIds);

      expect(associations[0]).not.toEqual(associations[1]);

      const rejected = await finalizeQaArtifacts(qaInput(artifactDirectory), {
        ...report,
        checks: [
          ...report.checks,
          {
            ...http,
            checkId: "later",
            startedAt: "2026-04-20T10:02:00Z",
            completedAt: "2026-04-20T10:03:00Z",
          },
        ],
      });

      expect(rejected.deliveryReport.outcome).toBe("blocked");
      expect(rejected.report.evidence.warnings.join(" ")).toContain("later");

      await writeFile(path, "");
      const stale = await finalizeQaArtifacts(qaInput(artifactDirectory), report);
      expect(stale.deliveryReport.outcome).toBe("blocked");
    });
  });

  it("requires browser evidence for each browser check without burdening an HTTP check", async () => {
    await withTemporaryAttempt(async (artifactDirectory) => {
      const files = [
        "video/run.webm",
        "screenshots/first.png",
        "diagnostics/backend-network-requests.jsonl",
      ];

      await Promise.all(
        files.map(async (path) => {
          await mkdir(join(artifactDirectory, path, ".."), { recursive: true });
          await writeFile(
            join(artifactDirectory, path),
            path === "diagnostics/backend-network-requests.jsonl"
              ? JSON.stringify({
                  startedAt: "2026-04-20T10:02:10Z",
                  finishedAt: "2026-04-20T10:02:20Z",
                }) + "\n"
              : "captured evidence",
          );
        }),
      );

      await utimes(
        join(artifactDirectory, "screenshots/first.png"),
        new Date("2026-04-20T10:00:30.000Z"),
        new Date("2026-04-20T10:00:30.000Z"),
      );

      const first = {
        ...qaCheck("first", "2026-04-20T10:00:00.000Z", "2026-04-20T10:01:00.000Z"),
        method: "browser" as const,
      };

      const http = {
        ...qaCheck("http", "2026-04-20T10:02:00.000Z", "2026-04-20T10:03:00.000Z"),
        method: "http" as const,
      };

      const report = { ...qaReport("passed"), checks: [first, http] };
      const accepted = await finalizeQaArtifacts(qaInput(artifactDirectory), report);

      expect(accepted.deliveryReport.outcome).toBe("passed");

      const rejected = await finalizeQaArtifacts(qaInput(artifactDirectory), {
        ...report,
        checks: [first, http, { ...http, checkId: "second", method: "browser" }],
      });

      expect(rejected.deliveryReport.outcome).toBe("blocked");
      expect(rejected.report.evidence.warnings.join(" ")).toContain("second");
    });
  });

  it("does not treat an unclaimed ambient console log as command evidence", async () => {
    await withTemporaryAttempt(async (artifactDirectory) => {
      await mkdir(join(artifactDirectory, "diagnostics"), { recursive: true });
      await writeFile(join(artifactDirectory, "diagnostics/console-browser.log"), "browser noise");
      const report = qaReport("passed");

      const finalized = await finalizeQaArtifacts(qaInput(artifactDirectory), {
        ...report,
        checks: report.checks.map((check) => ({ ...check, method: "command" as const })),
      });

      expect(finalized.deliveryReport.outcome).toBe("blocked");
    });
  });

  it.each([
    { capturedAt: "2026-04-20T10:00:30Z", outcome: "passed" },
    { capturedAt: "2026-04-20T09:59:30Z", outcome: "blocked" },
  ] as const)(
    "requires claimed command logs to be captured during the check: $capturedAt",
    async ({ capturedAt, outcome }) => {
      await withTemporaryAttempt(async (artifactDirectory) => {
        await mkdir(join(artifactDirectory, "diagnostics"), { recursive: true });
        const path = "diagnostics/console-command.log";
        const secret = "fixture-command-credential";
        await writeFile(join(artifactDirectory, path), `captured command result ${secret}`);
        await utimes(join(artifactDirectory, path), new Date(capturedAt), new Date(capturedAt));

        const finalized = await finalizeQaArtifacts(
          qaInput(artifactDirectory),
          {
            ...qaReport("passed"),
            checks: [
              {
                ...qaCheck("command", "2026-04-20T10:00:00Z", "2026-04-20T10:01:00Z"),
                method: "command" as const,
                evidence: [path],
              },
            ],
          },
          new Date(),
          { SERVICE_API_KEY: secret },
        );

        expect(finalized.deliveryReport.outcome).toBe(outcome);
      });
    },
  );

  it("blocks publication of a historical pass when browser evidence is incomplete", async () => {
    await withTemporaryAttempt(async (artifactDirectory) => {
      await mkdir(join(artifactDirectory, "screenshots"), { recursive: true });
      await mkdir(join(artifactDirectory, "video"), { recursive: true });
      await writeFile(join(artifactDirectory, "screenshots", "empty.png"), "");
      await writeFile(join(artifactDirectory, "video", "empty.webm"), "");

      const finalized = await finalizeQaArtifacts(qaInput(artifactDirectory), qaReport("passed"));

      expect(finalized.deliveryReport.outcome).toBe("blocked");
      expect(finalized.deliveryReport.blockingReason).toContain(
        "required evidence package is incomplete",
      );
      expect(finalized.report).toMatchObject({
        verdict: { outcome: "passed" },
        evidence: {
          status: "incomplete",
          warnings: [
            "Check task-check (historical method absent; browser evidence required): No browser video was finalized.",
            "Check task-check (historical method absent; browser evidence required): No browser screenshot was captured.",
          ],
        },
      });
    });
  });

  it.each(["failed", "blocked"] as const)(
    "preserves a %s verdict when browser evidence is incomplete",
    async (outcome) => {
      await withTemporaryAttempt(async (artifactDirectory) => {
        const finalized = await finalizeQaArtifacts(qaInput(artifactDirectory), qaReport(outcome));

        expect(finalized.deliveryReport.outcome).toBe(outcome);
        expect(finalized.report.verdict.outcome).toBe(outcome);
        expect(finalized.report.evidence.status).toBe("incomplete");
      });
    },
  );

  it("reports missing claimed evidence and ignores symlinks", async () => {
    await withTemporaryAttempt(async (artifactDirectory) => {
      const outsideFile = join(artifactDirectory, "..", "outside-secret.txt");

      await mkdir(join(artifactDirectory, "screenshots"), { recursive: true });
      await writeFile(outsideFile, "outside");
      await symlink(outsideFile, join(artifactDirectory, "screenshots", "outside.png"));

      const report = qaReport("failed");

      const finalized = await finalizeQaArtifacts(qaInput(artifactDirectory), {
        ...report,
        checks: report.checks.map((check) => ({
          ...check,
          evidence: ["screenshots/missing.png"],
        })),
      });

      expect(finalized.deliveryReport.outcome).toBe("failed");
      expect(finalized.report.evidence.warnings).toContain(
        "The QA agent referenced files that do not exist: screenshots/missing.png.",
      );
      expect(finalized.manifest.artifacts).not.toContainEqual(
        expect.objectContaining({ path: "screenshots/outside.png" }),
      );

      await rm(outsideFile, { force: true });
    });
  });

  it("redacts reports and text artifacts and removes binary credential leakage", async () => {
    await withTemporaryAttempt(async (artifactDirectory) => {
      const secret = "sensitive-value-123";
      const logPath = join(artifactDirectory, "runtime-logs", "server.log");
      const binaryPath = join(artifactDirectory, "video", "capture.webm");
      await mkdir(join(artifactDirectory, "runtime-logs"), { recursive: true });
      await mkdir(join(artifactDirectory, "video"), { recursive: true });
      await writeFile(logPath, `token=${secret}\n`);
      await writeFile(binaryPath, Buffer.concat([Buffer.from([0]), Buffer.from(secret)]));
      const report = qaReport("passed");

      const finalized = await finalizeQaArtifacts(
        qaInput(artifactDirectory),
        {
          ...report,
          summary: `Observed ${secret}`,
          checks: report.checks.map((check) => ({ ...check, observed: secret })),
        },
        new Date("2026-04-20T10:02:00.000Z"),
        { SERVICE_API_KEY: secret },
      );

      expect(finalized.report.verdict.summary).toBe("Observed [REDACTED]");
      expect(finalized.report.checks[0]?.observed).toBe("[REDACTED]");
      expect(await readFile(logPath, "utf8")).toBe("token=[REDACTED]\n");
      expect(finalized.manifest.artifacts).not.toContainEqual(
        expect.objectContaining({ path: "video/capture.webm" }),
      );
      expect(finalized.deliveryReport.outcome).toBe("blocked");
      await expect(readFile(binaryPath)).rejects.toMatchObject({ code: "ENOENT" });
    });
  });

  it.each([
    { key: "bpc_client_secret", encoding: "raw", source: "snapshot", padding: 65_530 },
    { key: "client_secret", encoding: "value", source: "snapshot", padding: 65_470 },
    { key: "bpc_client_secret", encoding: "url", source: "report", padding: 0 },
    { key: "access_token", encoding: "value", source: "snapshot", padding: 65_530 },
    { key: "code", encoding: "value", source: "task", padding: 0 },
  ])(
    "protects generated $key ($encoding, $source) across finalization without env secrets",
    async ({ key, encoding, source, padding }) => {
      await withTemporaryAttempt(async (artifactDirectory) => {
        const secret = 'SYNTHETIC-only/portal+credential&quote"123';
        const encoded = encodeURIComponent(secret);

        const url = `https://billing.synthetic.invalid/session?view=plans&${key}=${
          encoding === "raw" ? "SYNTHETIC-only-portal-raw-123" : encoded
        }&task=task-1`;

        const value = encoding === "raw" ? "SYNTHETIC-only-portal-raw-123" : secret;

        const lowerEncoded = encodeURIComponent(value).replace(/%[\da-f]{2}/giu, (part) =>
          part.toLowerCase(),
        );

        const capturedUrl = encoding === "url" ? encodeURIComponent(url) : url;
        const snapshotHeading = "\nPortal opened\n";

        const prefixLength = Math.max(
          0,
          padding - snapshotHeading.length - capturedUrl.indexOf(key),
        );

        const snapshotPath = join(artifactDirectory, "snapshots", "portal.yml");
        const logPath = join(artifactDirectory, "runtime-logs", "cleanup.log");
        const jsonPath = join(artifactDirectory, "diagnostics", "capture.json");

        const receiptsPath = join(
          artifactDirectory,
          "diagnostics",
          "backend-network-requests.jsonl",
        );

        await Promise.all(
          [snapshotPath, logPath, jsonPath, receiptsPath].map((path) =>
            mkdir(dirname(path), { recursive: true }),
          ),
        );

        await writeFile(
          snapshotPath,
          `${"x".repeat(prefixLength)}${snapshotHeading}${
            source === "snapshot" ? capturedUrl : value
          }\nTask task-1 cleanup complete\n`,
        );
        // Echoes precede discovery and span the stream boundary too.
        await writeFile(
          logPath,
          `${"x".repeat(65_530)}${value}\nencoded=${lowerEncoded}\nexit=0\n`,
        );
        await writeFile(jsonPath, JSON.stringify({ echo: value, task: "task-1" }));
        const capturedAt = new Date("2026-04-20T10:01:00.000Z");

        const receipt = {
          startedAt: "2026-04-20T10:00:10.000Z",
          finishedAt: "2026-04-20T10:00:11.000Z",
          method: "POST",
          path: "/synthetic/cleanup",
          status: 200,
          echo: value,
        };

        await writeFile(receiptsPath, `${JSON.stringify(receipt)}\n`);
        await utimes(snapshotPath, capturedAt, capturedAt);
        await utimes(logPath, capturedAt, capturedAt);

        await Promise.all(
          ["screenshots/portal.png", "video/portal.webm"].map(async (path) => {
            await mkdir(dirname(join(artifactDirectory, path)), { recursive: true });
            await writeFile(join(artifactDirectory, path), "synthetic binary fixture");
            await utimes(join(artifactDirectory, path), capturedAt, capturedAt);
          }),
        );

        const baseInput = qaInput(artifactDirectory);

        const input = {
          ...baseInput,
          request: {
            ...baseInput.request,
            task: {
              ...baseInput.request.task,
              title: source === "task" ? capturedUrl : baseInput.request.task.title,
            },
          },
        };

        const report = qaReport("passed");

        const finalized = await finalizeQaArtifacts(
          input,
          {
            ...report,
            summary: source === "report" ? capturedUrl : `Cleanup ${value}`,
            checks: [
              { ...report.checks[0], method: "browser", evidence: ["snapshots/portal.yml"] },
              {
                ...report.checks[0],
                checkId: "cleanup-command",
                method: "command",
                evidence: ["runtime-logs/cleanup.log"],
              },
              { ...report.checks[0], checkId: "cleanup-http", method: "http" },
            ],
          },
          new Date("2026-04-20T10:02:00.000Z"),
          {},
        );

        expect(finalized.deliveryReport.outcome).toBe("passed");
        expect(finalized.report.evidence.status).toBe("complete");

        await Promise.all(
          [
            ...finalized.manifest.artifacts.map((artifact) => artifact.path),
            "report.json",
            "report.md",
            "manifest.json",
          ].map(async (file) => {
            const contents = await readFile(join(artifactDirectory, file), "utf8");

            expect(contents).not.toContain(value);
            expect(contents).not.toContain(encodeURIComponent(value));
            expect(contents).not.toContain(lowerEncoded);
            expect(contents).not.toContain(JSON.stringify(value).slice(1, -1));

            if (file.endsWith(".json")) {
              JSON.parse(contents);
            }

            if (file.endsWith(".jsonl")) {
              for (const line of contents.trim().split("\n")) {
                JSON.parse(line);
              }
            }
          }),
        );

        expect(JSON.stringify(finalized)).not.toContain(encodeURIComponent(value));
        expect(await readFile(jsonPath, "utf8")).toBe(
          JSON.stringify({ echo: "[REDACTED]", task: "task-1" }),
        );
        expect(await readFile(logPath, "utf8")).toContain("exit=0");
        expect(await readFile(snapshotPath, "utf8")).toContain("Task task-1 cleanup complete");

        const httpEvidence = finalized.report.checks[2]?.evidenceIds.map((id) =>
          finalized.manifest.artifacts.find((artifact) => artifact.id === id),
        );

        const checkReceipt = httpEvidence?.find((artifact) =>
          artifact?.path.startsWith("diagnostics/backend-network-check-"),
        );

        expect(checkReceipt).toBeDefined();

        if (!checkReceipt) {
          throw new Error("Missing per-check HTTP receipt");
        }

        expect(
          JSON.parse(await readFile(join(artifactDirectory, checkReceipt.path), "utf8")),
        ).toMatchObject({ ...receipt, echo: "[REDACTED]" });

        for (const path of ["snapshots/portal.yml", "runtime-logs/cleanup.log"]) {
          expect(
            finalized.manifest.artifacts.find((artifact) => artifact.path === path),
          ).toMatchObject({
            capturedAt: [capturedAt.toISOString()],
          });
        }
      });
    },
  );

  it.each([
    {
      reason: "oversized",
      syntheticValue: `SYNTHETIC-${"x".repeat(70_000)}`,
      error: "Generated sensitive URL query value exceeds the safe discovery limit",
    },
    {
      reason: "short, ambiguous with ordinary evidence",
      syntheticValue: "0",
      error: "Generated sensitive URL query value cannot be safely redacted",
    },
    {
      reason: "numeric, unsafe to substitute in JSON atoms",
      syntheticValue: "876543210123",
      error: "Generated sensitive URL query value cannot be safely redacted",
    },
  ])("fails closed for a $reason credential", async ({ syntheticValue, error }) => {
    await withTemporaryAttempt(async (artifactDirectory) => {
      await mkdir(join(artifactDirectory, "snapshots"), { recursive: true });
      await mkdir(join(artifactDirectory, "diagnostics"), { recursive: true });
      await writeFile(
        join(artifactDirectory, "diagnostics", "atoms.json"),
        '{"status":200,"syntheticNumber":876543210123}',
      );
      await writeFile(
        join(artifactDirectory, "snapshots", "unsafe.yml"),
        `https://billing.synthetic.invalid/?bpc_client_secret=${syntheticValue}`,
      );
      await expect(
        finalizeQaArtifacts(qaInput(artifactDirectory), qaReport("passed"), new Date(), {}),
      ).rejects.toThrow(error);
      await expect(readFile(join(artifactDirectory, "manifest.json"))).rejects.toMatchObject({
        code: "ENOENT",
      });
    });
  });

  it("retains nonsecret empty query fields", async () => {
    await withTemporaryAttempt(async (artifactDirectory) => {
      const contents = "https://billing.synthetic.invalid/?client_secret=&task=task-1\n";
      const path = join(artifactDirectory, "runtime-logs", "cleanup.log");

      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, contents);
      const report = qaReport("passed");

      const finalized = await finalizeQaArtifacts(
        qaInput(artifactDirectory),
        {
          ...report,
          checks: [
            { ...report.checks[0], method: "command", evidence: ["runtime-logs/cleanup.log"] },
          ],
        },
        new Date(),
        {},
      );

      expect(finalized.deliveryReport.outcome).toBe("passed");
      expect(await readFile(path, "utf8")).toBe(contents);
    });
  });

  it("sanitizes derived and chunk-spanning secrets and removes unsafe paths and binaries", async () => {
    await withTemporaryAttempt(async (artifactDirectory) => {
      const secret = "sensitive/value+123";
      const encoded = encodeURIComponent(secret);
      const base64 = Buffer.from(secret).toString("base64");
      const logPath = join(artifactDirectory, "runtime-logs", "large.log");
      const binaryPath = join(artifactDirectory, "video", "capture.webm");
      const secretDirectory = join(artifactDirectory, "snapshots", `run-${encoded}`);
      const secretPath = join(secretDirectory, "page.yml");
      await mkdir(dirname(logPath), { recursive: true });
      await mkdir(dirname(binaryPath), { recursive: true });
      await mkdir(secretDirectory, { recursive: true });
      await writeFile(
        logPath,
        `${"x".repeat(65_530)}${secret}\nencoded=${encoded}\nbase64=${base64}\n${"y".repeat(1_000_000)}`,
      );
      await writeFile(binaryPath, Buffer.concat([Buffer.from([1, 2, 3]), Buffer.from(secret)]));
      await writeFile(secretPath, "snapshot");
      const report = qaReport("passed");
      const commit = "1234567890abcdef1234567890abcdef12345678";

      const finalized = await finalizeQaArtifacts(
        qaInput(artifactDirectory),
        {
          ...report,
          repositories: [{ repository: "client", branch: "safe", commit }],
        },
        new Date("2026-04-20T10:02:00.000Z"),
        { SERVICE_SESSION: secret, COMMIT_TOKEN: commit },
      );

      const sanitizedLog = await readFile(logPath, "utf8");
      expect(sanitizedLog).not.toContain(secret);
      expect(sanitizedLog).not.toContain(encoded);
      expect(sanitizedLog).not.toContain(base64);
      expect(sanitizedLog.match(/\[REDACTED\]/gu)).toHaveLength(3);
      expect(finalized.report.repositories[0]?.commit).toBe(commit);
      expect(finalized.deliveryReport.outcome).toBe("blocked");
      expect(finalized.deliveryReport.evidencePackage?.warnings).toContain(
        "One or more artifacts containing protected credentials could not be safely retained.",
      );
      await expect(readFile(binaryPath)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(readFile(secretPath)).rejects.toMatchObject({ code: "ENOENT" });
    });
  });
});

async function withTemporaryAttempt(
  run: (artifactDirectory: string) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "factory-qa-artifacts-"));
  const artifactDirectory = join(root, "attempt");

  await mkdir(artifactDirectory, { recursive: true });

  try {
    await run(artifactDirectory);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function qaInput(artifactDirectory: string): QaWorkerProcessInput {
  return {
    authorization: { bearerToken: "worker-token" },
    runtimeSelection: {
      client: "local",
      backend: "staging",
    },
    artifactDirectory,
    request: {
      attemptId: "qa-attempt-1",
      claim: {
        id: "qa-queue-1",
        taskId: "task-1",
        workType: "qa",
        status: "claimed",
        claimId: "claim-1",
        createdAt: "2026-04-20T10:00:00Z",
        claimedAt: "2026-04-20T10:00:00Z",
        consumedAt: null,
        taskVersion: 5,
      },
      task: {
        id: "task-1",
        source: "notion",
        sourceId: "notion-page-1",
        externalId: "ECM-42",
        title: "Repair board loading",
        summary: "Board requests fail",
        description: "Cards must load.",
        complexity: "S",
        taskTypes: ["Bug"],
        pullRequests: [
          {
            repository: "client",
            branch: "factory/task-1",
            url: "https://github.com/example-org/client/pull/42",
          },
        ],
        state: "qa_queued",
        version: 5,
        queueEntry: { id: "qa-queue-1", workType: "qa" },
        activeAttempt: null,
        createdAt: "2026-04-20T10:00:00Z",
        updatedAt: "2026-04-20T10:00:00Z",
      },
    },
    resultUrls: {
      passed: "http://coordinator.test/passed",
      failed: "http://coordinator.test/failed",
      blocked: "http://coordinator.test/blocked",
    },
  };
}

function qaReport(outcome: "passed" | "failed" | "blocked"): QaAgentReport {
  return {
    outcome,
    summary: `QA ${outcome}.`,
    blockingReason: outcome === "blocked" ? "QA was blocked." : null,
    repositories: [],
    checks: [
      {
        checkId: "task-check",
        name: "Task check",
        status: outcome,
        expected: "Cards load.",
        observed: `QA ${outcome}.`,
        evidence: [],
        startedAt: "2020-01-01T00:00:00.000Z",
        completedAt: "2100-01-01T00:00:00.000Z",
      },
    ],
  };
}

function qaCheck(
  checkId: string,
  startedAt: string,
  completedAt: string,
): QaAgentReport["checks"][number] {
  return {
    checkId,
    name: `${checkId} check`,
    status: "passed",
    expected: "The state is visible.",
    observed: "The state was visible.",
    evidence: [],
    startedAt,
    completedAt,
  };
}
