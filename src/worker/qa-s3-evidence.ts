import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { extname, join } from "node:path";
import { GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { digestStream } from "../stream-integrity.ts";
import type { QaWorkerProcessInput } from "../dispatcher/local-qa-process-launcher.ts";
import {
  QA_EVIDENCE_MAX_FILE_BYTES,
  QA_EVIDENCE_MAX_TOTAL_BYTES,
  QA_EVIDENCE_MAX_METADATA_BYTES,
  QA_MANIFEST_FILENAME,
  QA_REPORT_JSON_FILENAME,
  QA_REPORT_MARKDOWN_FILENAME,
  QA_REPORT_HTML_FILENAME,
  parseQaArtifactManifest,
  type FinalizedQaArtifacts,
} from "./qa-artifacts.ts";
import { parseQaS3ManifestRef, type QaReport } from "./qa-report.ts";

const sha256 = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");

/**
 * Publish only finalized, manifest-listed evidence. A manifest is the last
 * object written; every write must be independently readable and byte-identical.
 */
export async function uploadQaS3Evidence(
  input: QaWorkerProcessInput,
  finalized: FinalizedQaArtifacts,
  environment: NodeJS.ProcessEnv = process.env,
): Promise<QaReport> {
  const bucket = environment.FACTORY_QA_EVIDENCE_BUCKET;
  const region = environment.FACTORY_QA_EVIDENCE_REGION;

  if (!bucket || !region) {
    throw new Error("S3 QA evidence requires bucket and region");
  }

  const manifestPath = join(input.artifactDirectory, QA_MANIFEST_FILENAME);
  const manifestBytes = await readBounded(manifestPath, QA_EVIDENCE_MAX_METADATA_BYTES);
  const manifest = parseQaArtifactManifest(manifestBytes.toString("utf8"));

  if (
    manifest.taskId !== input.request.task.id ||
    manifest.attemptId !== input.request.attemptId ||
    JSON.stringify(manifest) !== JSON.stringify(finalized.manifest)
  ) {
    throw new Error("Finalized QA manifest does not match the claimed attempt");
  }

  const digest = sha256(manifestBytes);
  const prefix = `qa/${encodeURIComponent(manifest.taskId)}/${encodeURIComponent(manifest.attemptId)}/${digest}-${randomUUID()}/`;
  const key = `${prefix}${QA_MANIFEST_FILENAME}`;
  const manifestRef = parseQaS3ManifestRef({ bucket, key, sha256: digest });
  const client = new S3Client({ region, forcePathStyle: true, maxAttempts: 1 });
  let total = 0;

  try {
    const putVerified = async (path: string, expected?: { bytes: number; sha256: string }) => {
      const file = await open(
        join(input.artifactDirectory, ...path.split("/")),
        constants.O_RDONLY | constants.O_NOFOLLOW,
      );

      try {
        const details = await file.stat();

        const isHtmlReport =
          path === QA_REPORT_HTML_FILENAME && manifest.reportFiles["report.html"] !== undefined;

        const limit =
          path === QA_MANIFEST_FILENAME ||
          path === QA_REPORT_JSON_FILENAME ||
          path === QA_REPORT_MARKDOWN_FILENAME ||
          isHtmlReport
            ? QA_EVIDENCE_MAX_METADATA_BYTES
            : QA_EVIDENCE_MAX_FILE_BYTES;

        if (!details.isFile() || details.size > limit) {
          throw new Error("QA evidence file is not bounded");
        }

        const fingerprint = await digestStream(
          file.createReadStream({ start: 0, autoClose: false }),
          limit,
        );

        total += fingerprint.bytes;

        if (total > QA_EVIDENCE_MAX_TOTAL_BYTES + 4 * QA_EVIDENCE_MAX_METADATA_BYTES) {
          throw new Error("QA evidence exceeds upload limit");
        }

        if (
          fingerprint.bytes !== details.size ||
          (expected &&
            (fingerprint.bytes !== expected.bytes || fingerprint.sha256 !== expected.sha256))
        ) {
          throw new Error("QA evidence changed after finalization");
        }

        const objectKey = `${prefix}${path}`;

        const result = await client.send(
          new PutObjectCommand({
            Bucket: bucket,
            Key: objectKey,
            Body: file.createReadStream({ start: 0, autoClose: false }),
            ContentLength: fingerprint.bytes,
            ContentType: isHtmlReport ? "text/html; charset=utf-8" : evidenceContentType(path),
            IfNoneMatch: "*",
            ChecksumSHA256: Buffer.from(fingerprint.sha256, "hex").toString("base64"),
          }),
        );

        const getRequest = new GetObjectCommand({
          Bucket: bucket,
          Key: objectKey,
          VersionId: result.VersionId,
        });

        const retrieved = await client.send(getRequest);

        if (
          !retrieved.Body ||
          (retrieved.ContentLength !== undefined && retrieved.ContentLength !== fingerprint.bytes)
        ) {
          await retrieved.Body?.transformToWebStream().cancel();
          throw new Error("QA evidence readback is empty");
        }

        const received = await digestStream(
          retrieved.Body.transformToWebStream(),
          fingerprint.bytes,
        );

        const after = await file.stat();

        if (
          received.bytes !== fingerprint.bytes ||
          received.sha256 !== fingerprint.sha256 ||
          after.size !== details.size ||
          after.mtimeMs !== details.mtimeMs
        ) {
          throw new Error("QA evidence readback mismatch");
        }

        return result.VersionId;
      } finally {
        await file.close();
      }
    };

    for (const artifact of manifest.artifacts) {
      // eslint-disable-next-line no-await-in-loop -- manifest-last publication requires ordered verification
      await putVerified(artifact.path, artifact);
    }

    await putVerified(QA_REPORT_JSON_FILENAME, manifest.reportFiles["report.json"]);
    await putVerified(QA_REPORT_MARKDOWN_FILENAME, manifest.reportFiles["report.md"]);

    if (manifest.reportFiles["report.html"]) {
      await putVerified(QA_REPORT_HTML_FILENAME, manifest.reportFiles["report.html"]);
    }

    const versionId = await putVerified(QA_MANIFEST_FILENAME, {
      bytes: manifestBytes.length,
      sha256: digest,
    });

    const remoteRef: ReturnType<typeof parseQaS3ManifestRef> = {
      ...manifestRef,
      versionId,
    };

    if (manifest.reportFiles["report.html"]) {
      remoteRef.reportFile = QA_REPORT_HTML_FILENAME;
    }

    return {
      ...finalized.deliveryReport,
      evidencePackage: {
        status:
          finalized.deliveryReport.evidencePackage.status === "complete"
            ? "complete"
            : "incomplete",
        warnings: finalized.deliveryReport.evidencePackage.warnings,
        manifestRef: remoteRef,
      },
    };
  } finally {
    client.destroy();
  }
}

function evidenceContentType(path: string): string {
  switch (extname(path).toLowerCase()) {
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".webp":
      return "image/webp";
    case ".webm":
      return "video/webm";
    case ".mp4":
      return "video/mp4";
    case ".json":
      return "application/json";
    case ".md":
    case ".log":
    case ".jsonl":
    case ".txt":
    case ".yml":
    case ".yaml":
      return "text/plain; charset=utf-8";
    // Do not render arbitrary agent-created HTML/SVG/script artifacts as pages.
    default:
      return "application/octet-stream";
  }
}

async function readBounded(path: string, limit: number): Promise<Buffer> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);

  try {
    const details = await file.stat();

    if (!details.isFile() || details.size > limit) {
      throw new Error("QA evidence file is not bounded");
    }

    const bytes = await file.readFile();

    if (bytes.length > limit) {
      throw new Error("QA evidence file grew during upload");
    }

    return bytes;
  } finally {
    await file.close();
  }
}
