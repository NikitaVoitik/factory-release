import { describe, expect, it } from "vitest";
import {
  assembleQaReport,
  parseQaReplySummary,
  parseQaReport,
  type QaEvidencePackage,
} from "./qa-report.ts";

const SUMMARY = "The requested behavior works.";

function recorded(checkId: string, status: "passed" | "failed" | "blocked", evidence?: string[]) {
  return {
    event: "check_recorded",
    checkId,
    startedAt: `2026-04-20T10:0${checkId}:00.000Z`,
    recordedAt: `2026-04-20T10:0${checkId}:30.000Z`,
    name: `Check ${checkId}`,
    expected: "It works.",
    status,
    observed: `Observed ${status}.`,
    evidence,
  };
}

describe("QA reports", () => {
  it("assembles checks from the journal with Factory's IDs, times and attached files", () => {
    const report = assembleQaReport(
      SUMMARY,
      journal(recorded("1", "passed", ["diagnostics/seed.log"]), recorded("2", "passed")),
    );

    expect(report).toEqual({
      outcome: "passed",
      summary: SUMMARY,
      blockingReason: null,
      repositories: [],
      checks: [
        {
          checkId: "1",
          name: "Check 1",
          status: "passed",
          expected: "It works.",
          observed: "Observed passed.",
          evidence: ["diagnostics/seed.log"],
          startedAt: "2026-04-20T10:01:00.000Z",
          completedAt: "2026-04-20T10:01:30.000Z",
        },
        {
          checkId: "2",
          name: "Check 2",
          status: "passed",
          expected: "It works.",
          observed: "Observed passed.",
          evidence: [],
          startedAt: "2026-04-20T10:02:00.000Z",
          completedAt: "2026-04-20T10:02:30.000Z",
        },
      ],
    });
  });

  it.each([
    [["passed", "failed", "blocked"], "failed", null],
    [["passed", "blocked"], "passed", null],
    [["blocked", "blocked"], "blocked", "No check passed. Blocked: Check 1 — Observed blocked."],
    [[], "blocked", "QA recorded no checks."],
  ] as const)("decides the outcome of %j as %s", (statuses, outcome, reason) => {
    const report = assembleQaReport(
      SUMMARY,
      journal(...statuses.map((status, index) => recorded(String(index + 1), status))),
    );

    expect(report.outcome).toBe(outcome);
    expect(report.summary).toBe(SUMMARY);
    expect(report.checks.map((check) => check.status)).toEqual(statuses);
    expect(report.blockingReason?.slice(0, reason?.length) ?? null).toBe(reason);
  });

  it("lets only the newest check in a retry chain decide, keeping earlier results visible", () => {
    const report = assembleQaReport(
      SUMMARY,
      journal(
        recorded("1", "passed"),
        recorded("2", "failed", ["diagnostics/api/001-GET-boards.http"]),
        { ...recorded("3", "blocked"), retryOf: "2" },
        { ...recorded("4", "passed", ["page-4.png"]), retryOf: "3" },
      ),
    );

    expect(report.outcome).toBe("passed");
    expect(report.checks.map((check) => [check.checkId, check.status])).toEqual([
      ["1", "passed"],
      ["4", "passed"],
    ]);
    expect(report.checks[1]?.observed).toBe(
      "Observed passed.\n\nRetry of check 3 (Check 3), which was blocked: Observed blocked.\n\nRetry of check 2 (Check 2), which was failed: Observed failed.",
    );
    expect(report.checks[1]?.evidence).toEqual([
      "diagnostics/api/001-GET-boards.http",
      "page-4.png",
    ]);
  });

  it("keeps a failure when its retry fails too", () => {
    const report = assembleQaReport(
      SUMMARY,
      journal(recorded("1", "passed"), recorded("2", "failed"), {
        ...recorded("3", "failed"),
        retryOf: "2",
      }),
    );

    expect(report.outcome).toBe("failed");
    expect(report.checks.map((check) => check.checkId)).toEqual(["1", "3"]);
  });

  it.each([
    ["an unknown check", [{ ...recorded("1", "passed"), retryOf: "5" }]],
    [
      "an already retried check",
      [
        recorded("1", "failed"),
        { ...recorded("2", "passed"), retryOf: "1" },
        { ...recorded("3", "passed"), retryOf: "1" },
      ],
    ],
  ])("blocks a journal whose check retries %s", (_label, records) => {
    const report = assembleQaReport(SUMMARY, journal(...records));

    expect(report.outcome).toBe("blocked");
    expect(report.blockingReason).toContain("unknown or already retried check");
  });

  it("ignores an outcome the agent states in its reply", () => {
    const summary = parseQaReplySummary(
      JSON.stringify({ outcome: "passed", summary: "All good.", blockingReason: null }),
    );

    expect(summary).toBe("All good.");
    expect(assembleQaReport(summary, journal(recorded("1", "failed"))).outcome).toBe("failed");
  });

  it("reads the summary from JSON or plain prose and treats no reply as missing", () => {
    expect(parseQaReplySummary('{"summary":"Checked."}')).toBe("Checked.");
    expect(parseQaReplySummary("  Checked in prose.  ")).toBe("Checked in prose.");
    expect(parseQaReplySummary("x".repeat(5000))).toHaveLength(4001);
    expect(parseQaReplySummary("   ")).toBeNull();
    expect(parseQaReplySummary(null)).toBeNull();
  });

  it("blocks a run without a reply but keeps its checks", () => {
    const report = assembleQaReport(null, journal(recorded("1", "passed")));

    expect(report).toMatchObject({
      outcome: "blocked",
      blockingReason: "The QA agent did not finish with a reply.",
      checks: [{ checkId: "1", status: "passed" }],
    });
  });

  it.each([
    ["not JSON", "invalid check"],
    [JSON.stringify({ ...recorded("2", "passed"), method: "browser" }), "invalid check"],
    [JSON.stringify(recorded("1", "failed")), "recorded more than once"],
  ])("blocks an invalid journal line %s and keeps the valid checks", (line, diagnostic) => {
    const report = assembleQaReport(
      SUMMARY,
      `${JSON.stringify(recorded("1", "passed"))}\n${line}\n`,
    );

    expect(report.outcome).toBe("blocked");
    expect(report.blockingReason).toContain("invalid check journal");
    expect(report.blockingReason).toContain(diagnostic);
    expect(report.checks).toMatchObject([{ checkId: "1", status: "passed" }]);
  });

  it("still parses delivered reports whose checks carry a historical method", () => {
    const check = {
      checkId: "legacy",
      name: "Legacy",
      method: "http",
      status: "passed",
      expected: "It works.",
      observed: "It worked.",
      evidence: [],
      startedAt: "2026-04-20T10:00:00.000Z",
      completedAt: "2026-04-20T10:01:00.000Z",
    };

    expect(
      parseQaReport(
        JSON.stringify({
          outcome: "passed",
          summary: SUMMARY,
          blockingReason: null,
          checks: [check],
          repositories: [],
          evidencePackage: { status: "unavailable", warnings: ["Not packaged."] },
        }),
      ).checks,
    ).toEqual([check]);
  });

  it("rejects unsafe evidence paths in delivered reports", () => {
    expect(() =>
      parseQaReport(
        JSON.stringify({
          outcome: "passed",
          summary: SUMMARY,
          blockingReason: null,
          checks: [
            {
              checkId: "unsafe",
              name: "Unsafe evidence",
              status: "passed",
              expected: "Evidence stays local.",
              observed: "Evidence escaped.",
              evidence: ["../secret"],
              startedAt: "2026-04-20T10:00:00.000Z",
              completedAt: "2026-04-20T10:01:00.000Z",
            },
          ],
        }),
      ),
    ).toThrow("Evidence paths must stay within");
  });

  it("requires evidence-package metadata on delivered reports", () => {
    const agentReport = assembleQaReport(SUMMARY, journal(recorded("1", "passed")));

    const evidencePackage: QaEvidencePackage = {
      status: "complete",
      warnings: [],
      directory: "/artifacts/task/attempt",
      report: "report.json",
      manifest: "manifest.json",
    };

    expect(() => parseQaReport(JSON.stringify(agentReport))).toThrow("evidencePackage");
    expect(
      parseQaReport(
        JSON.stringify({
          ...agentReport,
          evidencePackage,
        }),
      ),
    ).toEqual({
      ...agentReport,
      evidencePackage,
    });
  });

  it("accepts unavailable evidence only without artifact pointers", () => {
    const unavailable = {
      status: "unavailable",
      warnings: ["The factory could not safely finalize the QA evidence package."],
    } as const;

    const report = {
      outcome: "blocked",
      summary: "Evidence unavailable.",
      blockingReason: "Evidence unavailable.",
      checks: [],
      repositories: [],
      evidencePackage: unavailable,
    };

    expect(parseQaReport(JSON.stringify(report))).toEqual(report);
    expect(() =>
      parseQaReport(
        JSON.stringify({
          ...report,
          evidencePackage: { ...unavailable, directory: "/unsafe" },
        }),
      ),
    ).toThrow("Invalid type");
  });
});

function journal(...events: readonly object[]): string {
  return events.map((event) => JSON.stringify(event)).join("\n");
}
