import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { pipeline } from "node:stream/promises";
import { GetObjectCommand, type S3Client } from "@aws-sdk/client-s3";
import type { QaReportRecord, TaskStore } from "../persistence/task-store.ts";
import type { Task } from "../task.ts";
import {
  QA_EVIDENCE_MAX_METADATA_BYTES,
  parseQaArtifactManifest,
  type QaArtifactManifest,
} from "../worker/qa-artifacts.ts";
import { readBoundedObject } from "../worker/qa-evidence-verifier.ts";
import type { ControlEvidence } from "./contracts.ts";

interface EvidencePackage {
  readonly prefix: string;
  readonly manifest: QaArtifactManifest;
}

const TEXT = "text/plain; charset=utf-8";

// Everything else is served as an opaque download, never rendered on the Factory origin.
const INLINE_TYPES = new Map([
  ["png", "image/png"],
  ["jpg", "image/jpeg"],
  ["jpeg", "image/jpeg"],
  ["webp", "image/webp"],
  ["webm", "video/webm"],
  ["mp4", "video/mp4"],
  ["json", "application/json"],
  ["jsonl", TEXT],
  ["md", TEXT],
  ["txt", TEXT],
  ["log", TEXT],
]);

const extension = (path: string) => path.split(".").at(-1)?.toLowerCase() ?? "";

const CACHED_PACKAGES = 64;

/** Reads accepted QA evidence packages from the coordinator's evidence bucket. */
export class QaEvidenceFiles {
  private readonly bucket: string;
  private readonly client: S3Client;
  private readonly packages = new Map<string, EvidencePackage>();

  constructor(bucket: string, client: S3Client) {
    this.bucket = bucket;
    this.client = client;
  }

  /** The accepted package, re-checked against its recorded digest; null when none was uploaded here. */
  async package(record: QaReportRecord): Promise<EvidencePackage | null> {
    const evidence = record.report.evidencePackage;

    if (!("manifestRef" in evidence) || evidence.manifestRef.bucket !== this.bucket) {
      return null;
    }

    const ref = evidence.manifestRef;
    const cached = this.packages.get(ref.key);

    if (cached) {
      return cached;
    }

    if (
      !ref.key.startsWith(
        `qa/${encodeURIComponent(record.taskId)}/${encodeURIComponent(record.attemptId)}/`,
      )
    ) {
      return null;
    }

    const bytes = await readBoundedObject(
      this.client,
      this.bucket,
      ref.key,
      QA_EVIDENCE_MAX_METADATA_BYTES,
      ref.versionId,
    );

    if (!bytes || createHash("sha256").update(bytes).digest("hex") !== ref.sha256) {
      throw new Error("Accepted QA manifest no longer matches its recorded digest");
    }

    const manifest = parseQaArtifactManifest(bytes.toString("utf8"));

    if (manifest.taskId !== record.taskId || manifest.attemptId !== record.attemptId) {
      throw new Error("Accepted QA manifest belongs to another attempt");
    }

    const found = { prefix: ref.key.slice(0, -"manifest.json".length), manifest };
    const oldest = this.packages.keys().next();

    if (this.packages.size >= CACHED_PACKAGES && !oldest.done) {
      this.packages.delete(oldest.value);
    }

    this.packages.set(ref.key, found);

    return found;
  }

  async open(key: string, range?: { start: number; end: number }) {
    return await this.client.send(
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Range: range && `bytes=${range.start}-${range.end}`,
      }),
    );
  }
}

/**
 * Serve one accepted QA attempt: its view without `file`, otherwise `files/report.json`, `files/report.md`
 * or `artifacts/<id or path>` from its manifest. Nothing outside the accepted manifest is reachable.
 */
export async function serveEvidence(
  store: TaskStore,
  files: QaEvidenceFiles | undefined,
  request: IncomingMessage,
  response: ServerResponse,
  ids: { taskId: string; attemptId: string; file?: string },
): Promise<void> {
  const task = store.getTask(ids.taskId),
    record = store.getQaReport(ids.taskId, ids.attemptId);

  if (!task || !record) {
    return json(response, 404, { error: "evidence_not_found" });
  }

  const found = (await files?.package(record)) ?? null;

  if (ids.file === undefined) {
    return json(response, 200, evidenceView(task, record, found));
  }

  const target = found && fileTarget(found, ids.file);

  if (!files || !target) {
    return json(response, 404, { error: "evidence_file_not_found" });
  }

  const range = byteRange(request.headers.range, target.bytes);

  if (range === "unsatisfiable") {
    response.writeHead(416, { "content-range": `bytes */${target.bytes}` }).end();

    return;
  }

  const output = await files.open(target.key, range ?? undefined);

  if (!output.Body) {
    throw new Error("QA evidence object has no body");
  }

  const type = INLINE_TYPES.get(extension(target.key));

  response.setHeader("content-type", type ?? "application/octet-stream");
  response.setHeader(
    "content-length",
    String(output.ContentLength ?? (range ? range.end - range.start + 1 : target.bytes)),
  );
  response.setHeader("accept-ranges", "bytes");

  if (!type) {
    const name = (target.key.split("/").at(-1) ?? "evidence").replace(/[^\w.-]/gu, "_");
    response.setHeader("content-disposition", `attachment; filename="${name}"`);
  }

  if (range) {
    response.setHeader("content-range", `bytes ${range.start}-${range.end}/${target.bytes}`);
  }

  response.writeHead(range ? 206 : 200);

  try {
    await pipeline(output.Body.transformToWebStream(), response);
  } catch {
    // The reader went away (for example a video seek) or S3 failed mid-stream.
    response.destroy();
  }
}

function fileTarget(found: EvidencePackage, file: string) {
  if (file === "files/report.json" || file === "files/report.md") {
    const name = file === "files/report.json" ? "report.json" : "report.md";

    return { key: found.prefix + name, bytes: found.manifest.reportFiles[name].bytes };
  }

  let id: string;

  try {
    id = decodeURIComponent(file.slice("artifacts/".length));
  } catch {
    return null;
  }

  // An artifact is addressed by its ID or by its manifest path (paths never contain %).
  const artifact =
    found.manifest.artifacts.find((candidate) => candidate.id === id) ??
    found.manifest.artifacts.find((candidate) => candidate.path === id);

  return artifact ? { key: found.prefix + artifact.path, bytes: artifact.bytes } : null;
}

/** A single satisfiable byte range, "unsatisfiable", or null to serve the whole file. */
function byteRange(
  header: string | undefined,
  size: number,
): { start: number; end: number } | "unsatisfiable" | null {
  const match = /^bytes=(\d*)-(\d*)$/u.exec(header ?? "");

  if (!match || (match[1] === "" && match[2] === "")) {
    return null;
  }

  if (match[1] === "") {
    const length = Math.min(Number(match[2]), size);

    return length === 0 ? "unsatisfiable" : { start: size - length, end: size - 1 };
  }

  const start = Number(match[1]),
    end = match[2] === "" ? size - 1 : Math.min(Number(match[2]), size - 1);

  if (match[2] !== "" && Number(match[2]) < start) {
    return null;
  }

  return start >= size ? "unsatisfiable" : { start, end };
}

function evidenceView(
  task: Task,
  record: QaReportRecord,
  found: EvidencePackage | null,
): ControlEvidence {
  const report = record.report;

  return {
    task: { id: task.id, externalId: task.externalId, title: task.title },
    attemptId: record.attemptId,
    acceptedAt: record.createdAt,
    outcome: report.outcome,
    summary: report.summary,
    blockingReason: report.blockingReason,
    packageStatus: report.evidencePackage.status,
    warnings: report.evidencePackage.warnings,
    checks: report.checks.map((check) => ({
      name: check.name,
      status: check.status,
      expected: check.expected,
      observed: check.observed,
      startedAt: check.startedAt,
      completedAt: check.completedAt,
      evidence: check.evidence,
    })),
    repositories: report.repositories.map((repo) => ({
      repository: repo.repository,
      branch: repo.branch,
      commit: repo.commit,
      pullRequestUrl:
        task.pullRequests.find((pr) => pr.repository === repo.repository)?.url ?? null,
    })),
    files: found && {
      generatedAt: found.manifest.generatedAt,
      artifacts: found.manifest.artifacts.map((artifact) => {
        const type = INLINE_TYPES.get(extension(artifact.path)) ?? "";

        return {
          id: artifact.id,
          kind: artifact.kind,
          path: artifact.path,
          bytes: artifact.bytes,
          media: type.startsWith("image/") ? "image" : type.startsWith("video/") ? "video" : null,
        };
      }),
    },
  };
}

function json(response: ServerResponse, status: number, body: ControlEvidence | { error: string }) {
  response
    .writeHead(status, { "content-type": "application/json; charset=utf-8" })
    .end(JSON.stringify(body));
}
