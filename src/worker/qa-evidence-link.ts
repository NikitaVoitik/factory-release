import type { QaReportRecord } from "../persistence/task-store.ts";

/** Where accepted QA evidence is published: control-panel pages backed by this bucket. */
export interface QaEvidencePages {
  readonly bucket: string;
  readonly origin: string;
}

export interface QaEvidenceLink {
  readonly taskId: string;
  readonly attemptId: string;
  readonly url: string;
}

// The control panel's /evidence/<task>/<attempt> route serves only these identifiers.
const PAGE_ID = /^[A-Za-z0-9_-]{1,128}$/u;

export function createQaEvidencePageConfig(
  environment: NodeJS.ProcessEnv = process.env,
): QaEvidencePages | undefined {
  const origin = environment.FACTORY_QA_EVIDENCE_PAGE_ORIGIN;

  return origin
    ? validateQaEvidencePages({ bucket: environment.FACTORY_QA_EVIDENCE_BUCKET ?? "", origin })
    : undefined;
}

export function validateQaEvidencePages(config: QaEvidencePages): QaEvidencePages {
  const url = new URL(config.origin);

  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/" ||
    (config.origin !== url.origin && config.origin !== `${url.origin}/`) ||
    !config.bucket.trim()
  ) {
    throw new Error(
      "QA evidence pages require a bucket and an HTTPS origin only, without credentials, path, query or fragment",
    );
  }

  return { bucket: config.bucket, origin: url.origin };
}

/** Call only with an accepted report from the regular coordinator gate. A link is
 * published only for an attempt whose own verified package is in the configured bucket. */
export function resolveQaEvidenceLink(
  candidate: Pick<QaReportRecord, "taskId" | "attemptId" | "report">,
  pages?: QaEvidencePages,
): QaEvidenceLink | null {
  if (!pages || !PAGE_ID.test(candidate.taskId) || !PAGE_ID.test(candidate.attemptId)) {
    return null;
  }

  const config = validateQaEvidencePages(pages);
  const evidence = candidate.report.evidencePackage;

  if (
    !("manifestRef" in evidence) ||
    evidence.manifestRef.bucket !== config.bucket ||
    !evidence.manifestRef.key.startsWith(`qa/${candidate.taskId}/${candidate.attemptId}/`)
  ) {
    return null;
  }

  return {
    taskId: candidate.taskId,
    attemptId: candidate.attemptId,
    url: `${config.origin}/evidence/${candidate.taskId}/${candidate.attemptId}`,
  };
}
