import type { QaReportRecord } from "../persistence/task-store.ts";

export interface QaEvidenceDownload {
  readonly bucket: string;
  readonly origin: string;
}

export interface QaEvidenceLink {
  readonly taskId: string;
  readonly attemptId: string;
  readonly url: string;
}

export function createQaEvidenceDownloadConfig(
  environment: NodeJS.ProcessEnv = process.env,
): QaEvidenceDownload | undefined {
  const bucket = environment.FACTORY_QA_EVIDENCE_DOWNLOAD_BUCKET;
  const origin = environment.FACTORY_QA_EVIDENCE_DOWNLOAD_ORIGIN;

  if (!bucket && !origin) {
    return undefined;
  }

  if (!bucket || !origin) {
    throw new Error("QA evidence download bucket and HTTPS origin must be configured together");
  }

  return validateQaEvidenceDownload({ bucket, origin });
}

export function validateQaEvidenceDownload(config: QaEvidenceDownload): QaEvidenceDownload {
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
      "QA evidence download requires a bucket and HTTPS origin only, without credentials, path, query or fragment",
    );
  }

  return { bucket: config.bucket, origin: url.origin };
}

/** Call only with an accepted report from the regular coordinator gate.
 * No publication or verification is performed here. HTML is selected only when
 * the accepted reference declares that verified file; legacy refs retain MD. */
export function resolveQaEvidenceLink(
  candidate: Pick<QaReportRecord, "taskId" | "attemptId" | "report">,
  download?: QaEvidenceDownload,
): QaEvidenceLink | null {
  if (!download) {
    return null;
  }

  const config = validateQaEvidenceDownload(download);
  const evidence = candidate.report.evidencePackage;

  if (!("manifestRef" in evidence) || evidence.manifestRef.bucket !== config.bucket) {
    return null;
  }

  const ref = evidence.manifestRef;
  const expectedPrefix = `qa/${encodeURIComponent(candidate.taskId)}/${encodeURIComponent(candidate.attemptId)}/`;

  if (!ref.key.startsWith(expectedPrefix) || !ref.key.endsWith("/manifest.json")) {
    return null;
  }

  // Preserve literal encoded identifiers in S3 when constructing the HTTP URL.
  const key = ref.key.slice(0, -"manifest.json".length) + (ref.reportFile ?? "report.md");

  return {
    taskId: candidate.taskId,
    attemptId: candidate.attemptId,
    url: `${config.origin}/${key.split("/").map(encodeURIComponent).join("/")}`,
  };
}
