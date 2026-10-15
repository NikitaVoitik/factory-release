import * as v from "valibot";
import { describe, expect, it } from "vitest";
import {
  QA_AGENT_REPORT_SCHEMA,
  QA_REPORT_SCHEMA,
  assembleQaReport,
  parseQaFinalVerdict,
  parseQaReport,
  type QaCheck,
  type QaEvidencePackage,
  type QaFinalVerdict,
} from "./qa-report.ts";

const PASSED_VERDICT: QaFinalVerdict = {
  outcome: "passed",
  summary: "The requested behavior works.",
  blockingReason: null,
};

describe("QA reports", () => {
  it.each(["browser", "http", "command"] as const)(
    "retains the %s verification method through journal assembly and report delivery",
    (method) => {
      const report = assembleQaReport(
        PASSED_VERDICT,
        journal(
          {
            event: "check_started",
            checkId: "method-check",
            recordedAt: "2026-04-20T10:00:00.000Z",
            name: "Method check",
            expected: "The verification method survives delivery.",
            method,
          },
          {
            event: "check_completed",
            checkId: "method-check",
            recordedAt: "2026-04-20T10:01:00.000Z",
            status: "passed",
            observed: "Verified using the selected method.",
          },
        ),
      );

      expect(report).toMatchObject({ outcome: "passed", checks: [{ method }] });
      expect(
        parseQaReport(
          JSON.stringify({
            ...report,
            evidencePackage: { status: "unavailable", warnings: ["Not packaged yet."] },
          }),
        ),
      ).toMatchObject({ checks: [{ method }] });
    },
  );

  it("blocks unsupported verification methods rather than treating them as historical checks", () => {
    const report = assembleQaReport(
      PASSED_VERDICT,
      journal({
        event: "check_started",
        checkId: "unsupported",
        recordedAt: "2026-04-20T10:00:00.000Z",
        name: "Unsupported method",
        expected: "Only supported methods are accepted.",
        method: "inferred",
      }),
    );

    expect(report.blockingReason).toContain("invalid journal");
    expect(report.checks).toEqual([]);
  });

  it.each(["passed", "failed"] as const)(
    "retains valid %s checks but never passes a journal containing an unsupported event",
    (status) => {
      const report = assembleQaReport(
        { outcome: status, summary: "Recorded UI result.", blockingReason: null },
        journal(
          {
            event: "check_started",
            checkId: "reload-undo",
            recordedAt: "2026-04-20T10:00:00.000Z",
            name: "Undo after reload",
            expected: "Group size is restored.",
          },
          {
            event: "check_completed",
            checkId: "reload-undo",
            recordedAt: "2026-04-20T10:01:00.000Z",
            status,
            observed: "Recorded geometry result.",
            evidence: ["video/session.webm"],
          },
          { event: "diagnostic", checkId: "reload-undo", message: "Unsupported diagnostic" },
          {
            event: "check_started",
            checkId: "cleanup",
            recordedAt: "2026-04-20T10:02:00.000Z",
            name: "Cleanup",
            expected: "The isolated board is removed.",
          },
          {
            event: "check_completed",
            checkId: "cleanup",
            recordedAt: "2026-04-20T10:03:00.000Z",
            status: "passed",
            observed: "Removed the test board.",
            evidence: [],
          },
        ),
      );

      expect(report.outcome).toBe("blocked");
      expect(report.blockingReason).toContain("invalid journal");
      expect(report.checks).toMatchObject([
        { checkId: "reload-undo", status, observed: "Recorded geometry result." },
        { checkId: "cleanup", status: "passed" },
      ]);
    },
  );

  it.each([false, true])(
    "assembles ordered checks with completed limitations: %s",
    (limitations) => {
      const limitationEvents = limitations
        ? [
            {
              event: "check_started",
              checkId: "offline",
              recordedAt: "2026-04-20T10:02:00.000Z",
              name: "Offline behavior",
              expected: "Changes survive offline use.",
            },
            {
              event: "check_completed",
              checkId: "offline",
              recordedAt: "2026-04-20T10:03:00.000Z",
              status: "blocked",
              observed: "The environment cannot simulate offline use.",
              evidence: ["logs/offline.txt"],
            },
          ]
        : [];

      expect(
        assembleQaReport(
          PASSED_VERDICT,
          journal(
            {
              event: "check_started",
              checkId: "create-group",
              recordedAt: "2026-04-20T10:00:00.000Z",
              name: "Create group",
              expected: "The description is preserved.",
            },
            {
              event: "check_completed",
              checkId: "create-group",
              recordedAt: "2026-04-20T10:01:00.000Z",
              status: "passed",
              observed: "The description remained visible.",
              evidence: ["screenshots/group.png", "videos/session.webm"],
            },
            ...limitationEvents,
          ),
        ),
      ).toEqual({
        ...PASSED_VERDICT,
        repositories: [],
        checks: [
          {
            checkId: "create-group",
            name: "Create group",
            status: "passed",
            expected: "The description is preserved.",
            observed: "The description remained visible.",
            evidence: ["screenshots/group.png", "videos/session.webm"],
            startedAt: "2026-04-20T10:00:00.000Z",
            completedAt: "2026-04-20T10:01:00.000Z",
          },
          ...(limitations
            ? [
                {
                  checkId: "offline",
                  name: "Offline behavior",
                  status: "blocked",
                  expected: "Changes survive offline use.",
                  observed: "The environment cannot simulate offline use.",
                  evidence: ["logs/offline.txt"],
                  startedAt: "2026-04-20T10:02:00.000Z",
                  completedAt: "2026-04-20T10:03:00.000Z",
                },
              ]
            : []),
        ],
      });
    },
  );

  it.each([
    ["completed limitation", ["passed", "blocked"], true],
    ["failed check", ["passed", "failed"], false],
    ["unfinished limitation", ["passed", null], false],
    ["unfinished passed check", [null], false],
    ["all blocked", ["blocked"], false],
    ["no checks", [], false],
  ] as const)(
    "validates a passed verdict with %s at assembly and ingestion",
    (_name, statuses, valid) => {
      const checks: QaCheck[] = statuses.map((status, index) => ({
        checkId: `check-${index}`,
        name: `Check ${index}`,
        status: status ?? (index === 0 ? "passed" : "blocked"),
        expected: "The behavior works.",
        observed: "Recorded result.",
        evidence: [],
        startedAt: "2026-04-20T10:00:00.000Z",
        completedAt: status === null ? null : "2026-04-20T10:01:00.000Z",
      }));

      const events = checks.flatMap((check) => [
        {
          event: "check_started",
          checkId: check.checkId,
          recordedAt: check.startedAt,
          name: check.name,
          expected: check.expected,
        },
        ...(check.completedAt === null
          ? []
          : [
              {
                event: "check_completed",
                checkId: check.checkId,
                recordedAt: check.completedAt,
                status: check.status,
                observed: check.observed,
                evidence: check.evidence,
              },
            ]),
      ]);

      expect(assembleQaReport(PASSED_VERDICT, journal(...events)).outcome).toBe(
        valid ? "passed" : "blocked",
      );

      const agentReport = { ...PASSED_VERDICT, checks, repositories: [] };

      const deliveredReport = {
        ...agentReport,
        evidencePackage: { status: "unavailable", warnings: ["Not packaged yet."] },
      };

      expect(v.safeParse(QA_AGENT_REPORT_SCHEMA, agentReport).success).toBe(valid);
      expect(v.safeParse(QA_REPORT_SCHEMA, deliveredReport).success).toBe(valid);
    },
  );

  it("defaults omitted completion evidence to an empty list", () => {
    expect(
      assembleQaReport(
        PASSED_VERDICT,
        [
          {
            event: "check_started",
            checkId: "check",
            recordedAt: "2026-04-20T10:00:00.000Z",
            name: "Check",
            expected: "It works.",
          },
          {
            event: "check_completed",
            checkId: "check",
            recordedAt: "2026-04-20T10:01:00.000Z",
            status: "passed",
            observed: "It worked.",
          },
        ]
          .map((event) => JSON.stringify(event))
          .join("\n"),
      ).checks[0]?.evidence,
    ).toEqual([]);
  });

  it("preserves an incomplete check in a blocked report", () => {
    const report = assembleQaReport(
      PASSED_VERDICT,
      journal({
        event: "check_started",
        checkId: "open-board",
        recordedAt: "2026-04-20T10:00:00.000Z",
        name: "Open board",
        expected: "The board opens.",
      }),
    );

    expect(report).toMatchObject({
      outcome: "blocked",
      blockingReason: "The QA agent did not complete every started check.",
      checks: [
        {
          checkId: "open-board",
          status: "blocked",
          completedAt: null,
        },
      ],
    });
  });

  it("uses append order when an agent records a completion time before its start time", () => {
    const report = assembleQaReport(
      PASSED_VERDICT,
      journal(
        {
          event: "check_started",
          checkId: "clock-skew",
          recordedAt: "2026-04-20T10:01:00.000Z",
          name: "Clock skew",
          expected: "The completed check is retained.",
        },
        {
          event: "check_completed",
          checkId: "clock-skew",
          recordedAt: "2026-04-20T10:00:00.000Z",
          status: "passed",
          observed: "The check completed.",
          evidence: [],
        },
      ),
    );

    expect(report).toMatchObject({
      outcome: "passed",
      checks: [
        {
          checkId: "clock-skew",
          startedAt: "2026-04-20T10:01:00.000Z",
          completedAt: "2026-04-20T10:01:00.000Z",
        },
      ],
    });
  });

  it("blocks missing, conflicting, or unsupported verdicts", () => {
    const passedCheck = journal(
      {
        event: "check_started",
        checkId: "check",
        recordedAt: "2026-04-20T10:00:00.000Z",
        name: "Check",
        expected: "It works.",
      },
      {
        event: "check_completed",
        checkId: "check",
        recordedAt: "2026-04-20T10:01:00.000Z",
        status: "passed",
        observed: "It worked.",
        evidence: [],
      },
    );

    expect(assembleQaReport(null, passedCheck).outcome).toBe("blocked");
    expect(assembleQaReport(PASSED_VERDICT, null).outcome).toBe("blocked");
    expect(
      assembleQaReport(
        {
          outcome: "failed",
          summary: "It failed.",
          blockingReason: null,
        },
        passedCheck,
      ).outcome,
    ).toBe("blocked");
  });

  it("keeps a failed verdict that also names blocked checks", () => {
    const checks = journal(
      {
        event: "check_started",
        checkId: "broken",
        recordedAt: "2026-04-20T10:00:00.000Z",
        name: "Broken",
        expected: "It works.",
      },
      {
        event: "check_completed",
        checkId: "broken",
        recordedAt: "2026-04-20T10:01:00.000Z",
        status: "failed",
        observed: "It did not work.",
        evidence: [],
      },
      {
        event: "check_started",
        checkId: "unreachable",
        recordedAt: "2026-04-20T10:02:00.000Z",
        name: "Unreachable",
        expected: "It loads.",
      },
      {
        event: "check_completed",
        checkId: "unreachable",
        recordedAt: "2026-04-20T10:03:00.000Z",
        status: "blocked",
        observed: "No account could reach it.",
        evidence: [],
      },
    );

    const failed = assembleQaReport(
      { outcome: "failed", summary: "It failed.", blockingReason: "One check was blocked." },
      checks,
    );

    expect(failed).toMatchObject({ outcome: "failed", blockingReason: null });
    expect(failed.checks.map((check) => check.status)).toEqual(["failed", "blocked"]);
    expect(
      assembleQaReport({ ...PASSED_VERDICT, blockingReason: "Contradictory." }, checks).outcome,
    ).toBe("blocked");
  });

  it("treats exact duplicate journal events as idempotent", () => {
    const started = {
      event: "check_started",
      checkId: "duplicate",
      recordedAt: "2026-04-20T10:00:00.000Z",
      name: "Duplicate check",
      expected: "It works.",
    } as const;

    const completed = {
      event: "check_completed",
      checkId: "duplicate",
      recordedAt: "2026-04-20T10:01:00.000Z",
      status: "passed",
      observed: "It worked.",
      evidence: [],
    } as const;

    expect(
      assembleQaReport(PASSED_VERDICT, journal(started, started, completed, completed)),
    ).toMatchObject({
      outcome: "passed",
      checks: [{ checkId: "duplicate", status: "passed" }],
    });
  });

  it.each([
    [
      "blocked then passed",
      "completion",
      "QA check pro-checkout-setup was completed more than once",
    ],
    [
      "passed then blocked",
      "reverse-completion",
      "QA check pro-checkout-setup was completed more than once",
    ],
    ["duplicate start", "start", "QA check pro-checkout-setup was started more than once"],
    [
      "completion without start",
      "orphan",
      "QA check pro-checkout-setup completed before it started",
    ],
    [
      "completion before a later start",
      "early-completion",
      "QA check pro-checkout-setup completed before it started",
    ],
    ["invalid JSON", "json", "invalid JSON"],
    ["invalid schema", "schema", "invalid event schema"],
  ])("blocks %s while retaining independent checks and evidence", (_name, scenario, diagnostic) => {
    const started = {
      event: "check_started",
      checkId: "pro-checkout-setup",
      recordedAt: "2026-04-20T10:00:00.000Z",
      name: "Pro checkout setup",
      expected: "Checkout is available.",
    };

    const completed = {
      event: "check_completed",
      checkId: started.checkId,
      recordedAt: "2026-04-20T10:01:00.000Z",
      status: "passed",
      observed: "Checkout is available.",
      evidence: ["screenshots/checkout.png"],
    };

    const blocked = { ...completed, status: "blocked", observed: "Checkout is unavailable." };

    const invalidLines =
      scenario === "completion"
        ? journal(started, blocked, completed)
        : scenario === "reverse-completion"
          ? journal(started, completed, blocked)
          : scenario === "start"
            ? journal(started, { ...started, name: "Retry setup" }, completed)
            : scenario === "orphan"
              ? journal(completed)
              : scenario === "early-completion"
                ? journal(completed, started, { ...completed, observed: "Retry passed." })
                : scenario === "json"
                  ? "{"
                  : journal({ ...completed, status: "unknown" });

    const independent = journal(
      { ...started, checkId: "independent" },
      { ...completed, checkId: "independent", evidence: ["screenshots/independent.png"] },
    );

    const report = assembleQaReport(
      PASSED_VERDICT,
      [independent, invalidLines, independent.replaceAll("independent", "cleanup")].join("\n"),
    );

    expect(report.outcome).toBe("blocked");
    expect(report.blockingReason).toContain("invalid journal");
    expect(report.blockingReason).toContain("line ");
    expect(report.blockingReason).toContain(diagnostic);
    expect(report.checks).toMatchObject([
      { checkId: "independent", status: "passed", evidence: ["screenshots/independent.png"] },
      { checkId: "cleanup", status: "passed", evidence: ["screenshots/cleanup.png"] },
    ]);
    expect(report.checks).toHaveLength(2);
  });

  it("rejects unsafe evidence paths in delivered reports", () => {
    expect(() =>
      parseQaReport(
        JSON.stringify({
          ...PASSED_VERDICT,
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

  it("parses only complete final verdicts", () => {
    expect(parseQaFinalVerdict(JSON.stringify(PASSED_VERDICT))).toEqual(PASSED_VERDICT);
    expect(parseQaFinalVerdict('{"outcome":"passed"}')).toBeNull();
    expect(parseQaFinalVerdict("not JSON")).toBeNull();
    expect(parseQaFinalVerdict(null)).toBeNull();
  });

  it("requires evidence-package metadata on delivered reports", () => {
    const agentReport = assembleQaReport(
      PASSED_VERDICT,
      journal(
        {
          event: "check_started",
          checkId: "check",
          recordedAt: "2026-04-20T10:00:00.000Z",
          name: "Check",
          expected: "It works.",
        },
        {
          event: "check_completed",
          checkId: "check",
          recordedAt: "2026-04-20T10:01:00.000Z",
          status: "passed",
          observed: "It worked.",
          evidence: [],
        },
      ),
    );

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
