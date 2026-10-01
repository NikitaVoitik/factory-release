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

  it("blocks publication of a pass when browser evidence is incomplete", async () => {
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
          warnings: ["No browser video was finalized.", "No browser screenshot was captured."],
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
