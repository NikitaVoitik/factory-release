import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { GetObjectCommand, type S3Client } from "@aws-sdk/client-s3";
import * as v from "valibot";
import { digestStream } from "../stream-integrity.ts";
import {
  QA_EVIDENCE_MAX_METADATA_BYTES,
  assessQaEvidence,
  backendReceiptsPath,
  isBackendReceiptForCheck,
  parseQaArtifactManifest,
  type QaArtifactManifest,
} from "./qa-artifacts.ts";
import {
  QA_CHECK_SCHEMA,
  QA_FINAL_VERDICT_SCHEMA,
  QA_REPOSITORY_REVISION_SCHEMA,
  createBlockedQaReport,
  type QaReport,
} from "./qa-report.ts";

export interface QaEvidenceVerifier {
  verify(taskId: string, attemptId: string, report: QaReport): Promise<boolean>;
}

const digest = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");

const READ_CHUNK_SCHEMA = v.object({
  done: v.boolean(),
  value: v.optional(v.instance(Uint8Array)),
});

// Validate the independently uploaded report's decision-bearing fields. Extra
// descriptive metadata (title, runtime, PRs) is not authoritative for completion.
const PACKAGED_DECISION_SCHEMA = v.object({
  schemaVersion: v.literal(1),
  task: v.object({ id: v.string() }),
  attempt: v.object({ id: v.string() }),
  verdict: QA_FINAL_VERDICT_SCHEMA,
  repositories: v.array(QA_REPOSITORY_REVISION_SCHEMA),
  checks: v.array(
    v.object({
      ...v.omit(QA_CHECK_SCHEMA, ["evidence"]).entries,
      evidenceIds: v.array(v.string()),
    }),
  ),
  evidence: v.strictObject({
    status: v.picklist(["complete", "incomplete"]),
    warnings: v.array(v.string()),
  }),
});

/** Verify remote evidence independently before committing a QA callback. */
export class S3QaEvidenceVerifier implements QaEvidenceVerifier {
  private readonly bucket: string;
  private readonly client: S3Client;

  constructor(bucket: string, client: S3Client) {
    this.bucket = bucket;
    this.client = client;
  }

  async verify(taskId: string, attemptId: string, report: QaReport): Promise<boolean> {
    const evidence = report.evidencePackage;

    // A blocked worker can report an upload failure without pretending to
    // have delivered evidence. Neither pass nor fail may use a local path.
    if (evidence.status === "unavailable") {
      return report.outcome === "blocked";
    }

    if (!("manifestRef" in evidence)) {
      return false;
    }

    if (report.outcome === "passed" && evidence.status !== "complete") {
      return false;
    }

    const ref = evidence.manifestRef;
    const prefix = `qa/${encodeURIComponent(taskId)}/${encodeURIComponent(attemptId)}/`;

    if (
      ref.bucket !== this.bucket ||
      !ref.key.startsWith(prefix) ||
      !ref.key.endsWith("/manifest.json") ||
      ref.key.slice(prefix.length).split("-")[0] !== ref.sha256
    ) {
      return false;
    }

    const manifestBytes = await this.getBounded(
      ref.key,
      QA_EVIDENCE_MAX_METADATA_BYTES,
      ref.versionId,
    );

    if (!manifestBytes || digest(manifestBytes) !== ref.sha256) {
      return false;
    }

    let manifest: QaArtifactManifest;

    try {
      manifest = parseQaArtifactManifest(manifestBytes.toString("utf8"));
    } catch {
      return false;
    }

    if (manifest.taskId !== taskId || manifest.attemptId !== attemptId) {
      return false;
    }

    // The consumer independently applies the same required-evidence rule as
    // finalization; a caller's "complete" label cannot bypass missing media.
    if (report.outcome === "passed" && assessQaEvidence(report, manifest).status !== "complete") {
      return false;
    }

    const artifactPrefix = ref.key.slice(0, -"manifest.json".length);

    for (const file of manifest.artifacts) {
      // Manifest parsing has already rejected traversal, duplicate paths and
      // unbounded files. Verify the bytes, not just S3 metadata.
      const httpChecks = report.checks.filter(
        (check) => check.method === "http" && backendReceiptsPath(check) === file.path,
      );

      if (httpChecks.length > 0) {
        // Derived receipt files are small (the producer bounds its journal).
        // Hash agreement alone cannot establish same-check receipt timing.
        // eslint-disable-next-line no-await-in-loop -- bounded independent receipt read
        const contents = await this.getBounded(
          artifactPrefix + file.path,
          Math.min(file.bytes, QA_EVIDENCE_MAX_METADATA_BYTES),
        );

        if (!contents || contents.length !== file.bytes || digest(contents) !== file.sha256) {
          return false;
        }

        const lines = contents
          .toString("utf8")
          .split("\n")
          .filter((line) => line.trim() !== "");

        if (
          lines.length === 0 ||
          !httpChecks.every((check) => lines.every((line) => isBackendReceiptForCheck(line, check)))
        ) {
          return false;
        }

        continue;
      }

      // eslint-disable-next-line no-await-in-loop -- each file has an independent bounded read
      if (!(await this.matches(artifactPrefix + file.path, file))) {
        return false;
      }
    }

    const expectedJson = manifest.reportFiles["report.json"];
    const reportBytes = await this.getBounded(artifactPrefix + "report.json", expectedJson.bytes);

    if (
      !reportBytes ||
      reportBytes.length !== expectedJson.bytes ||
      digest(reportBytes) !== expectedJson.sha256 ||
      !(await this.matches(artifactPrefix + "report.md", manifest.reportFiles["report.md"]))
    ) {
      return false;
    }

    // Current workers publish no static viewer. Workers not yet updated during a rollout still
    // declare one; verify it rather than reject their otherwise sound packages.
    const expectedHtml = manifest.reportFiles["report.html"];

    if (
      (ref.reportFile === "report.html" && !expectedHtml) ||
      (expectedHtml && !(await this.matches(artifactPrefix + "report.html", expectedHtml)))
    ) {
      return false;
    }

    try {
      const packaged = v.parse(PACKAGED_DECISION_SCHEMA, JSON.parse(reportBytes.toString("utf8")));

      if (
        packaged.task.id !== taskId ||
        packaged.attempt.id !== attemptId ||
        !isDeepStrictEqual(packaged.evidence, {
          status: evidence.status,
          warnings: evidence.warnings,
        }) ||
        !isDeepStrictEqual(packaged.repositories, report.repositories)
      ) {
        return false;
      }

      const artifactPaths = new Map(manifest.artifacts.map((file) => [file.id, file.path]));

      if (packaged.checks.some((check) => check.evidenceIds.some((id) => !artifactPaths.has(id)))) {
        return false;
      }

      // Finalization deliberately blocks an otherwise passing agent verdict
      // when evidence is incomplete. Verify that exact producer transition.
      if (packaged.verdict.outcome === "passed" && packaged.evidence.status === "incomplete") {
        const blocked = createBlockedQaReport(
          `QA produced a passing verdict, but its required evidence package is incomplete: ${packaged.evidence.warnings.join(" ")}`,
          packaged.repositories,
        );

        const { evidencePackage: _evidencePackage, ...decision } = report;

        return isDeepStrictEqual(decision, blocked);
      }

      if (
        !isDeepStrictEqual(packaged.verdict, {
          outcome: report.outcome,
          summary: report.summary,
          blockingReason: report.blockingReason,
        }) ||
        packaged.checks.length !== report.checks.length
      ) {
        return false;
      }

      return packaged.checks.every((check, index) => {
        const callback = report.checks[index];

        if (!callback) {
          return false;
        }

        const { evidenceIds, ...decision } = check;
        const { evidence: paths, ...callbackDecision } = callback;
        const capturedPaths = new Set(evidenceIds.map((id) => artifactPaths.get(id)));

        return (
          isDeepStrictEqual(decision, callbackDecision) &&
          paths.every((path) => capturedPaths.has(path))
        );
      });
    } catch {
      return false;
    }
  }

  private async matches(
    key: string,
    expected: { readonly bytes: number; readonly sha256: string },
  ): Promise<boolean> {
    const output = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));

    if (
      !output.Body ||
      (output.ContentLength !== undefined && output.ContentLength !== expected.bytes)
    ) {
      await output.Body?.transformToWebStream().cancel();

      return false;
    }

    const actual = await digestStream(output.Body.transformToWebStream(), expected.bytes);

    return actual.bytes === expected.bytes && actual.sha256 === expected.sha256;
  }

  private getBounded(key: string, limit: number, versionId?: string): Promise<Buffer | null> {
    return readBoundedObject(this.client, this.bucket, key, limit, versionId);
  }
}

/** Read a whole S3 object into memory, or null when it has no body or exceeds `limit`. */
export async function readBoundedObject(
  client: S3Client,
  bucket: string,
  key: string,
  limit: number,
  versionId?: string,
): Promise<Buffer | null> {
  const output = await client.send(
    new GetObjectCommand({
      Bucket: bucket,
      Key: key,
      VersionId: versionId,
    }),
  );

  if (!output.Body || (output.ContentLength !== undefined && output.ContentLength > limit)) {
    return null;
  }

  const reader = output.Body.transformToWebStream().getReader();
  const chunks: Buffer[] = [];
  let length = 0;

  try {
    for (;;) {
      // eslint-disable-next-line no-await-in-loop -- consume an untrusted stream with an immediate size bound
      const { done, value } = v.parse(READ_CHUNK_SCHEMA, await reader.read());

      if (done) {
        return Buffer.concat(chunks, length);
      }

      if (!value) {
        throw new Error("QA evidence stream returned an invalid chunk");
      }

      length += value.byteLength;

      if (length > limit) {
        return null;
      }

      chunks.push(Buffer.from(value));
    }
  } finally {
    await reader.cancel();
  }
}
