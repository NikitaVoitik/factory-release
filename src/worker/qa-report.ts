import { isAbsolute as isPosixAbsolute } from "node:path/posix";
import { isAbsolute as isWindowsAbsolute } from "node:path/win32";
import * as v from "valibot";

export const QA_CHECK_JOURNAL_FILENAME = "internal/qa-checks.jsonl";

const REQUIRED_TEXT = v.pipe(v.string(), v.regex(/\S/u, "Must contain non-whitespace text"));

const ISO_TIMESTAMP = v.pipe(
  REQUIRED_TEXT,
  v.check((value) => Number.isFinite(Date.parse(value)), "Must be a valid timestamp"),
);

const EVIDENCE_PATH = v.pipe(
  REQUIRED_TEXT,
  v.check(
    (value) =>
      !isPosixAbsolute(value) && !isWindowsAbsolute(value) && !value.split(/[\\/]/u).includes(".."),
    "Evidence paths must stay within the attempt artifact directory",
  ),
);

const VERIFICATION_METHOD = v.picklist(["browser", "http", "command"]);

const CHECK_STARTED_SCHEMA = v.strictObject({
  event: v.literal("check_started"),
  checkId: REQUIRED_TEXT,
  recordedAt: ISO_TIMESTAMP,
  name: REQUIRED_TEXT,
  expected: REQUIRED_TEXT,
  method: v.optional(VERIFICATION_METHOD),
});

const CHECK_COMPLETED_SCHEMA = v.strictObject({
  event: v.literal("check_completed"),
  checkId: REQUIRED_TEXT,
  recordedAt: ISO_TIMESTAMP,
  status: v.picklist(["passed", "failed", "blocked"]),
  observed: REQUIRED_TEXT,
  evidence: v.optional(v.array(EVIDENCE_PATH), []),
});

const QA_CHECK_EVENT_SCHEMA = v.variant("event", [CHECK_STARTED_SCHEMA, CHECK_COMPLETED_SCHEMA]);

export const QA_REPOSITORY_REVISION_SCHEMA = v.strictObject({
  repository: REQUIRED_TEXT,
  branch: v.nullable(REQUIRED_TEXT),
  commit: v.pipe(v.string(), v.regex(/^[0-9a-f]{40}$/u)),
});

export const QA_FINAL_VERDICT_SCHEMA = v.strictObject({
  outcome: v.picklist(["passed", "failed", "blocked"]),
  summary: REQUIRED_TEXT,
  blockingReason: v.nullable(REQUIRED_TEXT),
});

export const QA_CHECK_SCHEMA = v.strictObject({
  checkId: REQUIRED_TEXT,
  name: REQUIRED_TEXT,
  method: v.optional(VERIFICATION_METHOD),
  status: v.picklist(["passed", "failed", "blocked"]),
  expected: REQUIRED_TEXT,
  observed: REQUIRED_TEXT,
  evidence: v.array(EVIDENCE_PATH),
  startedAt: ISO_TIMESTAMP,
  completedAt: v.nullable(ISO_TIMESTAMP),
});

export const QA_S3_MANIFEST_REF_SCHEMA = v.strictObject({
  bucket: v.pipe(v.string(), v.regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/u)),
  key: v.pipe(
    v.string(),
    v.regex(/^qa\/[^/]+\/[^/]+\/[0-9a-f]{64}-[0-9a-f-]{36}\/manifest\.json$/u),
    v.check((key) => {
      try {
        return key
          .split("/")
          .slice(1, 3)
          .every((segment) => {
            const decoded = decodeURIComponent(segment);

            return decoded !== "." && decoded !== ".." && encodeURIComponent(decoded) === segment;
          });
      } catch {
        return false;
      }
    }, "Manifest task and attempt keys must use canonical encoding"),
  ),
  sha256: v.pipe(v.string(), v.regex(/^[0-9a-f]{64}$/u)),
  versionId: v.optional(REQUIRED_TEXT),
  // Absent on legacy reports. Only advertise the viewer after verified upload.
  reportFile: v.optional(v.literal("report.html")),
});

// This is the untrusted coordinator callback boundary; Valibot validates the input.
export function parseQaS3ManifestRef(
  // eslint-disable-next-line anti-slop/no-unknown-parameters
  value: unknown,
): v.InferOutput<typeof QA_S3_MANIFEST_REF_SCHEMA> {
  return v.parse(QA_S3_MANIFEST_REF_SCHEMA, value);
}

export const QA_EVIDENCE_PACKAGE_SCHEMA = v.union([
  v.strictObject({
    status: v.picklist(["complete", "incomplete"]),
    warnings: v.array(REQUIRED_TEXT),
    directory: REQUIRED_TEXT,
    report: v.literal("report.json"),
    manifest: v.literal("manifest.json"),
  }),
  v.strictObject({
    status: v.literal("unavailable"),
    warnings: v.array(REQUIRED_TEXT),
  }),
  v.strictObject({
    status: v.picklist(["complete", "incomplete"]),
    warnings: v.array(REQUIRED_TEXT),
    manifestRef: QA_S3_MANIFEST_REF_SCHEMA,
  }),
]);

export const QA_AGENT_REPORT_SCHEMA = v.pipe(
  v.strictObject({
    outcome: v.picklist(["passed", "failed", "blocked"]),
    summary: REQUIRED_TEXT,
    blockingReason: v.nullable(REQUIRED_TEXT),
    checks: v.array(QA_CHECK_SCHEMA),
    repositories: v.array(QA_REPOSITORY_REVISION_SCHEMA),
  }),
  v.check(
    (report) => reportOutcomeAgrees(report),
    "QA report outcome must agree with its checks and blocking reason",
  ),
);

export const QA_REPORT_SCHEMA = v.pipe(
  v.strictObject({
    outcome: v.picklist(["passed", "failed", "blocked"]),
    summary: REQUIRED_TEXT,
    blockingReason: v.nullable(REQUIRED_TEXT),
    checks: v.array(QA_CHECK_SCHEMA),
    repositories: v.array(QA_REPOSITORY_REVISION_SCHEMA),
    evidencePackage: QA_EVIDENCE_PACKAGE_SCHEMA,
  }),
  v.check(
    (report) => reportOutcomeAgrees(report),
    "QA report outcome must agree with its checks and blocking reason",
  ),
);

export type QaFinalVerdict = v.InferOutput<typeof QA_FINAL_VERDICT_SCHEMA>;

export type QaCheck = v.InferOutput<typeof QA_CHECK_SCHEMA>;

export type QaEvidencePackage = v.InferOutput<typeof QA_EVIDENCE_PACKAGE_SCHEMA>;

export type QaRepositoryRevision = v.InferOutput<typeof QA_REPOSITORY_REVISION_SCHEMA>;

export type QaAgentReport = v.InferOutput<typeof QA_AGENT_REPORT_SCHEMA>;

export type QaReport = v.InferOutput<typeof QA_REPORT_SCHEMA>;

type QaCheckEvent = v.InferOutput<typeof QA_CHECK_EVENT_SCHEMA>;

export function parseQaFinalVerdict(output: string | null): QaFinalVerdict | null {
  if (output === null) {
    return null;
  }

  try {
    const decoded = v.safeParse(QA_FINAL_VERDICT_SCHEMA, JSON.parse(output));

    return decoded.success ? decoded.output : null;
  } catch {
    return null;
  }
}

export function assembleQaReport(
  verdict: QaFinalVerdict | null,
  serializedJournal: string | null,
  repositories: readonly QaRepositoryRevision[] = [],
): QaAgentReport {
  const { checks, valid } = parseQaCheckJournal(serializedJournal);

  if (!valid) {
    return blockedReport(
      verdict?.summary ?? "QA produced an invalid journal.",
      "QA produced an invalid journal; valid checks are retained for investigation.",
      checks,
      repositories,
    );
  }

  if (!verdict) {
    return blockedReport(
      "QA agent did not return a valid final verdict.",
      "The QA agent did not return a valid final verdict.",
      checks,
      repositories,
    );
  }

  if (checks.length === 0) {
    return blockedReport(
      verdict.summary,
      "The QA agent did not report any checks.",
      checks,
      repositories,
    );
  }

  if (checks.some((check) => check.completedAt === null)) {
    return blockedReport(
      verdict.summary,
      "The QA agent did not complete every started check.",
      checks,
      repositories,
    );
  }

  if (verdict.outcome === "passed" && checks.some((check) => check.status !== "passed")) {
    return blockedReport(
      verdict.summary,
      "The final verdict conflicts with the reported check results.",
      checks,
      repositories,
    );
  }

  if (verdict.outcome === "failed" && !checks.some((check) => check.status === "failed")) {
    return blockedReport(
      verdict.summary,
      "The failed verdict has no failed check.",
      checks,
      repositories,
    );
  }

  if (verdict.outcome === "blocked" && !verdict.blockingReason) {
    return blockedReport(
      verdict.summary,
      "The blocked verdict has no blocking reason.",
      checks,
      repositories,
    );
  }

  if (verdict.outcome !== "blocked" && verdict.blockingReason) {
    return blockedReport(
      verdict.summary,
      "A non-blocked verdict included a blocking reason.",
      checks,
      repositories,
    );
  }

  return v.parse(QA_AGENT_REPORT_SCHEMA, { ...verdict, checks, repositories });
}

export function parseQaAgentReport(serialized: string): QaAgentReport {
  return v.parse(QA_AGENT_REPORT_SCHEMA, JSON.parse(serialized));
}

export function parseQaReport(serialized: string): QaReport {
  return v.parse(QA_REPORT_SCHEMA, JSON.parse(serialized));
}

export function createBlockedQaReport(
  reason: string,
  repositories: readonly QaRepositoryRevision[] = [],
): QaAgentReport {
  return blockedReport(reason, reason, [], repositories);
}

function parseQaCheckJournal(serializedJournal: string | null) {
  if (!serializedJournal?.trim()) {
    return { checks: [], valid: true };
  }

  const seen = new Set<string>();
  let valid = true;

  const events = serializedJournal.split("\n").flatMap((line) => {
    if (!line.trim()) {
      return [];
    }

    const parsed = v.safeParse(v.pipe(v.string(), v.parseJson(), QA_CHECK_EVENT_SCHEMA), line);

    if (!parsed.success) {
      // Retain independent valid records without accepting the corrupt journal
      // as authoritative. The caller must block, even if every check passed.
      valid = false;

      return [];
    }

    const event = parsed.output;
    const eventKey = JSON.stringify(event);

    if (seen.has(eventKey)) {
      return [];
    }

    seen.add(eventKey);

    return [event];
  });

  return { checks: checksFromEvents(events), valid };
}

function checksFromEvents(events: readonly QaCheckEvent[]): readonly QaCheck[] {
  const checks = new Map<
    string,
    {
      readonly checkId: string;
      readonly name: string;
      readonly expected: string;
      readonly method?: QaCheck["method"];
      readonly startedAt: string;
      completed?: Extract<QaCheckEvent, { readonly event: "check_completed" }>;
    }
  >();

  for (const event of events) {
    if (event.event === "check_started") {
      if (checks.has(event.checkId)) {
        throw new Error(`QA check ${event.checkId} was started more than once`);
      }

      checks.set(event.checkId, {
        checkId: event.checkId,
        name: event.name,
        expected: event.expected,
        method: event.method,
        startedAt: event.recordedAt,
      });
      continue;
    }

    const started = checks.get(event.checkId);

    if (!started) {
      throw new Error(`QA check ${event.checkId} completed before it started`);
    }

    if (started.completed) {
      throw new Error(`QA check ${event.checkId} was completed more than once`);
    }

    started.completed = event;
  }

  return [...checks.values()].map((check) =>
    check.completed
      ? {
          checkId: check.checkId,
          name: check.name,
          method: check.method,
          status: check.completed.status,
          expected: check.expected,
          observed: check.completed.observed,
          evidence: check.completed.evidence,
          startedAt: check.startedAt,
          completedAt:
            Date.parse(check.completed.recordedAt) < Date.parse(check.startedAt)
              ? check.startedAt
              : check.completed.recordedAt,
        }
      : {
          checkId: check.checkId,
          name: check.name,
          method: check.method,
          status: "blocked",
          expected: check.expected,
          observed: "The check started but did not complete.",
          evidence: [],
          startedAt: check.startedAt,
          completedAt: null,
        },
  );
}

function blockedReport(
  summary: string,
  blockingReason: string,
  checks: readonly QaCheck[],
  repositories: readonly QaRepositoryRevision[] = [],
): QaAgentReport {
  return v.parse(QA_AGENT_REPORT_SCHEMA, {
    outcome: "blocked",
    summary,
    blockingReason,
    checks,
    repositories,
  });
}

function reportOutcomeAgrees(report: {
  readonly outcome: "passed" | "failed" | "blocked";
  readonly summary: string;
  readonly blockingReason: string | null;
  readonly checks: QaCheck[];
}): boolean {
  return report.outcome === "blocked"
    ? report.blockingReason !== null
    : report.blockingReason === null &&
        report.checks.length > 0 &&
        (report.outcome === "passed"
          ? report.checks.every((check) => check.status === "passed")
          : report.checks.some((check) => check.status === "failed"));
}
