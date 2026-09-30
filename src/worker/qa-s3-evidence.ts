import { createHash, randomUUID } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import * as v from "valibot";
import type { QaWorkerProcessInput } from "../dispatcher/local-qa-process-launcher.ts";
import {
  QA_EVIDENCE_MAX_FILE_BYTES,
  QA_EVIDENCE_MAX_TOTAL_BYTES,
  QA_MANIFEST_FILENAME,
  QA_REPORT_JSON_FILENAME,
  QA_REPORT_MARKDOWN_FILENAME,
  parseQaArtifactManifest,
  type FinalizedQaArtifacts,
} from "./qa-artifacts.ts";
import { parseQaS3ManifestRef, type QaReport } from "./qa-report.ts";

const sha256 = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");

const READ_CHUNK_SCHEMA = v.object({
  done: v.boolean(),
  value: v.optional(v.instance(Uint8Array)),
});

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
  const manifestBytes = await readBounded(manifestPath, QA_EVIDENCE_MAX_FILE_BYTES);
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
      const bytes = await readBounded(
        join(input.artifactDirectory, ...path.split("/")),
        QA_EVIDENCE_MAX_FILE_BYTES,
      );

      total += bytes.length;

      if (total > QA_EVIDENCE_MAX_TOTAL_BYTES + 3 * QA_EVIDENCE_MAX_FILE_BYTES) {
        throw new Error("QA evidence exceeds upload limit");
      }

      const hash = sha256(bytes);

      if (expected && (bytes.length !== expected.bytes || hash !== expected.sha256)) {
        throw new Error("QA evidence changed after finalization");
      }

      const objectKey = `${prefix}${path}`;

      const result = await client.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: objectKey,
          Body: bytes,
          ContentLength: bytes.length,
          IfNoneMatch: "*",
          ChecksumSHA256: createHash("sha256").update(bytes).digest("base64"),
        }),
      );

      const getRequest = new GetObjectCommand({
        Bucket: bucket,
        Key: objectKey,
        VersionId: result.VersionId,
      });

      const retrieved = await client.send(getRequest);

      if (!retrieved.Body) {
        throw new Error("QA evidence readback is empty");
      }

      const chunks: Buffer[] = [];
      let receivedBytes = 0;
      const reader = retrieved.Body.transformToWebStream().getReader();

      try {
        for (;;) {
          // eslint-disable-next-line no-await-in-loop -- read one bounded chunk at a time
          const { done, value } = v.parse(READ_CHUNK_SCHEMA, await reader.read());

          if (done) {
            break;
          }

          if (!value) {
            throw new Error("QA evidence readback returned an invalid chunk");
          }

          receivedBytes += value.length;

          if (receivedBytes > bytes.length) {
            throw new Error("QA evidence readback exceeds expected size");
          }

          chunks.push(Buffer.from(value));
        }
      } finally {
        await reader.cancel();
      }

      const received = Buffer.concat(chunks);

      if (received.length !== bytes.length || sha256(received) !== hash) {
        throw new Error("QA evidence readback mismatch");
      }

      return result.VersionId;
    };

    for (const artifact of manifest.artifacts) {
      // eslint-disable-next-line no-await-in-loop -- manifest-last publication requires ordered verification
      await putVerified(artifact.path, artifact);
    }

    await putVerified(QA_REPORT_JSON_FILENAME, manifest.reportFiles["report.json"]);
    await putVerified(QA_REPORT_MARKDOWN_FILENAME, manifest.reportFiles["report.md"]);

    const versionId = await putVerified(QA_MANIFEST_FILENAME, {
      bytes: manifestBytes.length,
      sha256: digest,
    });

    const remoteRef = { ...manifestRef, versionId };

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

async function readBounded(path: string, limit: number): Promise<Buffer> {
  const details = await stat(path);

  if (!details.isFile() || details.size > limit) {
    throw new Error("QA evidence file is not bounded");
  }

  const bytes = await readFile(path);

  if (bytes.length > limit) {
    throw new Error("QA evidence file grew during upload");
  }

  return bytes;
}
