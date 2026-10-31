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

// Reports recorded before checks were simplified may still carry a method.
const VERIFICATION_METHOD = v.picklist(["browser", "http", "command"]);

// One event per check. The check tool assigns the ID and both times: a check
// covers everything captured since the previous check was recorded.
const CHECK_RECORDED_SCHEMA = v.strictObject({
  event: v.literal("check_recorded"),
  checkId: REQUIRED_TEXT,
  startedAt: ISO_TIMESTAMP,
  recordedAt: ISO_TIMESTAMP,
  name: REQUIRED_TEXT,
  expected: REQUIRED_TEXT,
  status: v.picklist(["passed", "failed", "blocked"]),
  observed: REQUIRED_TEXT,
  evidence: v.optional(v.array(EVIDENCE_PATH), []),
  // A retry replaces the named earlier check when the outcome is decided.
  retryOf: v.optional(REQUIRED_TEXT),
});

// The check tool also journals each API request it made for the agent, so an
// attached request log can be verified against what Factory actually wrote.
const API_REQUEST_RECORDED_SCHEMA = v.strictObject({
  event: v.literal("api_request_recorded"),
  requestId: REQUIRED_TEXT,
  file: EVIDENCE_PATH,
  sha256: v.pipe(v.string(), v.regex(/^[a-f\d]{64}$/u)),
  startedAt: ISO_TIMESTAMP,
  finishedAt: ISO_TIMESTAMP,
  method: REQUIRED_TEXT,
  url: REQUIRED_TEXT,
  status: v.nullable(v.pipe(v.number(), v.integer())),
});

export const QA_CHECK_RECORDED_SCHEMA = CHECK_RECORDED_SCHEMA;

export const QA_API_REQUEST_RECORDED_SCHEMA = API_REQUEST_RECORDED_SCHEMA;

export const QA_CHECK_EVENT_SCHEMA = v.variant("event", [
  CHECK_RECORDED_SCHEMA,
  API_REQUEST_RECORDED_SCHEMA,
]);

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
  // Set only by workers that still uploaded the retired static viewer; kept for accepted reports.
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

// The agent's final reply. Factory enforces the floors (any failed check fails
// the run; a run with no passed check is blocked); between them the agent
// decides whether what it verified is enough to pass. Replies without an
// outcome pass when the floors allow it, as before.
const QA_REPLY_SCHEMA = v.object({
  summary: REQUIRED_TEXT,
  outcome: v.optional(v.picklist(["passed", "blocked", "failed"])),
  blockingReason: v.optional(v.nullable(REQUIRED_TEXT)),
});

const REPLY_TEXT_LIMIT = 4000;

export type QaReply = {
  readonly summary: string;
  /** Null when the reply leaves the outcome to the floors. */
  readonly outcome: "passed" | "blocked" | null;
  readonly blockingReason: string | null;
};

export function parseQaReply(output: string | null): QaReply | null {
  const text = output?.trim();

  if (!text) {
    return null;
  }

  try {
    const decoded = v.safeParse(QA_REPLY_SCHEMA, JSON.parse(text));

    if (decoded.success) {
      const { summary, outcome, blockingReason } = decoded.output;

      // "failed" needs a failed check; the checks decide that, not the reply.
      return {
        summary,
        outcome: outcome === "failed" ? null : (outcome ?? null),
        blockingReason: outcome === "blocked" ? (blockingReason ?? null) : null,
      };
    }
  } catch {
    // Plain prose still summarizes the run.
  }

  return {
    summary: text.length > REPLY_TEXT_LIMIT ? `${text.slice(0, REPLY_TEXT_LIMIT)}…` : text,
    outcome: null,
    blockingReason: null,
  };
}

export function assembleQaReport(
  reply: QaReply | null,
  serializedJournal: string | null,
  repositories: readonly QaRepositoryRevision[] = [],
): QaAgentReport {
  const { checks, diagnostics } = parseQaCheckJournal(serializedJournal);
  const summary = reply?.summary ?? null;

  if (diagnostics.length > 0) {
    return blockedReport(
      summary ?? "QA produced an invalid check journal.",
      `QA produced an invalid check journal; valid checks are retained for investigation. ${diagnostics.join("; ")}`,
      checks,
      repositories,
    );
  }

  if (!summary) {
    return blockedReport(
      "The QA agent did not finish with a reply.",
      "The QA agent did not finish with a reply.",
      checks,
      repositories,
    );
  }

  if (checks.length === 0) {
    return blockedReport(summary, "QA recorded no checks.", checks, repositories);
  }

  if (checks.some((check) => check.status === "failed")) {
    return v.parse(QA_AGENT_REPORT_SCHEMA, {
      outcome: "failed",
      summary,
      blockingReason: null,
      checks,
      repositories,
    });
  }

  const blocked = checks.filter((check) => check.status === "blocked");

  if (!checks.some((check) => check.status === "passed")) {
    return blockedReport(
      summary,
      `No check passed. Blocked: ${blocked.map((check) => `${check.name} — ${check.observed}`).join("; ")}`,
      checks,
      repositories,
    );
  }

  // The agent judged that what remains unverified matters too much to pass.
  if (reply?.outcome === "blocked") {
    return blockedReport(
      summary,
      reply.blockingReason ??
        `QA did not pass the run. Not verified: ${blocked.map((check) => check.name).join("; ") || "see summary"}`,
      checks,
      repositories,
    );
  }

  // Blocked checks remain listed as not verified next to the passed ones.
  return v.parse(QA_AGENT_REPORT_SCHEMA, {
    outcome: "passed",
    summary,
    blockingReason: null,
    checks,
    repositories,
  });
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

/** The checks that decide the outcome (retries folded in), and any journal problems. */
export function parseQaCheckJournal(serializedJournal: string | null) {
  const checks = new Map<string, QaCheck>();
  const diagnostics: string[] = [];
  const seen = new Set<string>();

  for (const [index, line] of (serializedJournal ?? "").split("\n").entries()) {
    if (!line.trim()) {
      continue;
    }

    const location = `${QA_CHECK_JOURNAL_FILENAME} line ${index + 1}`;
    const decoded = v.safeParse(v.pipe(v.string(), v.parseJson(), QA_CHECK_EVENT_SCHEMA), line);

    if (!decoded.success) {
      diagnostics.push(`${location}: invalid check`);
      continue;
    }

    const event = decoded.output;

    if (event.event === "api_request_recorded") {
      continue;
    }

    if (seen.has(event.checkId)) {
      diagnostics.push(`${location}: check ${event.checkId} was recorded more than once`);
      continue;
    }

    seen.add(event.checkId);

    const check: QaCheck = {
      checkId: event.checkId,
      name: event.name,
      status: event.status,
      expected: event.expected,
      observed: event.observed,
      evidence: event.evidence,
      startedAt: event.startedAt,
      completedAt: event.recordedAt,
    };

    if (event.retryOf === undefined) {
      checks.set(check.checkId, check);
      continue;
    }

    // The earlier attempt stays in the report inside its retry, so a retried
    // failure is still visible but only the latest attempt decides the outcome.
    const earlier = checks.get(event.retryOf);

    if (!earlier) {
      diagnostics.push(
        `${location}: check ${event.checkId} retries unknown or already retried check ${event.retryOf}`,
      );
      continue;
    }

    checks.delete(earlier.checkId);
    checks.set(check.checkId, {
      ...check,
      observed: `${check.observed}\n\nRetry of check ${earlier.checkId} (${earlier.name}), which was ${earlier.status}: ${earlier.observed}`,
      evidence: [...new Set([...earlier.evidence, ...check.evidence])],
    });
  }

  return { checks: [...checks.values()], diagnostics };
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
          ? checksSupportPassedVerdict(report.checks)
          : report.checks.some((check) => check.status === "failed"));
}

function checksSupportPassedVerdict(checks: readonly QaCheck[]): boolean {
  return (
    checks.some((check) => check.status === "passed") &&
    checks.every((check) => check.completedAt !== null && check.status !== "failed")
  );
}
