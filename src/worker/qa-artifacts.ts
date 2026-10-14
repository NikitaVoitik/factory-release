import { createHash } from "node:crypto";
import { constants, createReadStream, createWriteStream } from "node:fs";
import {
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import * as v from "valibot";
import type { QaWorkerProcessInput } from "../dispatcher/local-qa-process-launcher.ts";
import type { Task } from "../task.ts";
import { qaModeForTask } from "./qa-mode.ts";
import { renderQaReportHtml } from "./qa-report-page.ts";
import {
  createBlockedQaReport,
  type QaAgentReport,
  type QaCheck,
  type QaEvidencePackage,
  type QaReport,
} from "./qa-report.ts";

export const QA_MANIFEST_FILENAME = "manifest.json";

export const QA_REPORT_JSON_FILENAME = "report.json";

export const QA_REPORT_MARKDOWN_FILENAME = "report.md";

export const QA_REPORT_HTML_FILENAME = "report.html";

const PLAYWRIGHT_OUTPUT_DIRECTORY = "internal/playwright-output";

const PLAYWRIGHT_CONFIG_FILENAME = "internal/playwright-mcp.json";

const PLAYWRIGHT_NETWORK_HAR_FILENAME = "internal/network.har";

const NETWORK_DIAGNOSTICS_FILENAME = "diagnostics/network.jsonl";

const BACKEND_RECEIPTS_FILENAME = "diagnostics/backend-network-requests.jsonl";

const CHECK_RECEIPTS_PREFIX = "diagnostics/backend-network-check-";

const RECEIPT_TIMING_SCHEMA = v.object({ startedAt: v.string(), finishedAt: v.string() });

const REPORT_FILES = new Set([
  QA_MANIFEST_FILENAME,
  QA_REPORT_JSON_FILENAME,
  QA_REPORT_MARKDOWN_FILENAME,
  QA_REPORT_HTML_FILENAME,
]);

const SANITIZABLE_TEXT_EXTENSIONS = new Set([
  ".cjs",
  ".css",
  ".csv",
  ".har",
  ".htm",
  ".html",
  ".js",
  ".json",
  ".jsonl",
  ".log",
  ".md",
  ".mjs",
  ".ts",
  ".tsx",
  ".txt",
  ".xml",
  ".yaml",
  ".yml",
]);

// Every permission Playwright can grant in Chromium. The agent cannot answer browser
// permission prompts, so an ungranted permission silently blocks the behavior under test.
export const QA_BROWSER_PERMISSIONS = [
  "accelerometer",
  "ambient-light-sensor",
  "background-sync",
  "camera",
  "clipboard-read",
  "clipboard-write",
  "geolocation",
  "gyroscope",
  "local-fonts",
  "magnetometer",
  "microphone",
  "midi",
  "midi-sysex",
  "notifications",
  "payment-handler",
  "screen-wake-lock",
  "storage-access",
] as const;

const PLAYWRIGHT_BASE_CONFIG_SCHEMA = v.strictObject({
  capabilities: v.array(v.string()),
  saveSession: v.boolean(),
  console: v.strictObject({
    level: v.picklist(["error", "warning", "info", "debug"]),
  }),
});

const HAR_SCHEMA = v.object({
  log: v.object({
    entries: v.array(
      v.object({
        startedDateTime: v.string(),
        time: v.number(),
        request: v.object({
          method: v.string(),
          url: v.string(),
        }),
        response: v.object({
          status: v.number(),
          statusText: v.string(),
          content: v.optional(
            v.object({
              mimeType: v.optional(v.string()),
            }),
          ),
        }),
      }),
    ),
  }),
});

export type QaArtifactKind =
  "console" | "internal" | "network" | "other" | "screenshot" | "session" | "snapshot" | "video";

const DEDUPLICATED_ARTIFACT_KINDS = new Set<QaArtifactKind>([
  "console",
  "network",
  "screenshot",
  "snapshot",
  "video",
]);

export interface QaArtifact {
  readonly id: string;
  readonly kind: QaArtifactKind;
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly createdAt: string;
  readonly capturedAt: readonly string[];
}

export interface QaArtifactManifest {
  readonly schemaVersion: 1;
  readonly taskId: string;
  readonly attemptId: string;
  readonly generatedAt: string;
  readonly artifacts: readonly QaArtifact[];
  readonly reportFiles: {
    readonly "report.json": { readonly bytes: number; readonly sha256: string };
    readonly "report.md": { readonly bytes: number; readonly sha256: string };
    readonly "report.html"?: { readonly bytes: number; readonly sha256: string };
  };
}

// Both the worker producer and coordinator verifier use these bounds.
export const QA_EVIDENCE_MAX_FILE_BYTES = 256 * 1024 * 1024;

export const QA_EVIDENCE_MAX_TOTAL_BYTES = 2 * 1024 * 1024 * 1024;

export const QA_EVIDENCE_MAX_FILES = 10_000;

// Metadata is parsed in memory; media is streamed separately.
export const QA_EVIDENCE_MAX_METADATA_BYTES = 16 * 1024 * 1024;

const SHA256_SCHEMA = v.pipe(v.string(), v.regex(/^[0-9a-f]{64}$/u));

const ARTIFACT_PATH_SCHEMA = v.pipe(
  v.string(),
  v.check(
    (path) =>
      path.length > 0 &&
      path.length <= 512 &&
      !path.includes("\\") &&
      !path.includes("%") &&
      !path.split("/").some((part) => part === "" || part === "." || part === "..") &&
      !path.startsWith("/") &&
      (!REPORT_FILES.has(path) || path === QA_REPORT_HTML_FILENAME) &&
      path !== PLAYWRIGHT_CONFIG_FILENAME,
    "Artifact paths must be canonical relative paths",
  ),
);

export const QA_ARTIFACT_MANIFEST_SCHEMA = v.pipe(
  v.strictObject({
    schemaVersion: v.literal(1),
    taskId: v.pipe(v.string(), v.minLength(1)),
    attemptId: v.pipe(v.string(), v.minLength(1)),
    generatedAt: v.string(),
    artifacts: v.pipe(
      v.array(
        v.strictObject({
          id: v.string(),
          kind: v.picklist([
            "console",
            "internal",
            "network",
            "other",
            "screenshot",
            "session",
            "snapshot",
            "video",
          ]),
          path: ARTIFACT_PATH_SCHEMA,
          bytes: v.pipe(
            v.number(),
            v.integer(),
            v.minValue(0),
            v.maxValue(QA_EVIDENCE_MAX_FILE_BYTES),
          ),
          sha256: SHA256_SCHEMA,
          createdAt: v.string(),
          capturedAt: v.array(v.string()),
        }),
      ),
      v.maxLength(QA_EVIDENCE_MAX_FILES),
    ),
    reportFiles: v.strictObject({
      "report.json": v.strictObject({
        bytes: v.pipe(
          v.number(),
          v.integer(),
          v.minValue(0),
          v.maxValue(QA_EVIDENCE_MAX_METADATA_BYTES),
        ),
        sha256: SHA256_SCHEMA,
      }),
      "report.md": v.strictObject({
        bytes: v.pipe(
          v.number(),
          v.integer(),
          v.minValue(0),
          v.maxValue(QA_EVIDENCE_MAX_METADATA_BYTES),
        ),
        sha256: SHA256_SCHEMA,
      }),
      // Legacy accepted manifests remain readable and immutable.
      "report.html": v.optional(
        v.strictObject({
          bytes: v.pipe(
            v.number(),
            v.integer(),
            v.minValue(0),
            v.maxValue(QA_EVIDENCE_MAX_METADATA_BYTES),
          ),
          sha256: SHA256_SCHEMA,
        }),
      ),
    }),
  }),
  v.check(
    (manifest) =>
      (!manifest.reportFiles["report.html"] ||
        !manifest.artifacts.some((artifact) => artifact.path === QA_REPORT_HTML_FILENAME)) &&
      new Set(manifest.artifacts.map((artifact) => artifact.path)).size ===
        manifest.artifacts.length &&
      new Set(manifest.artifacts.map((artifact) => artifact.id)).size ===
        manifest.artifacts.length &&
      manifest.artifacts.reduce((sum, artifact) => sum + artifact.bytes, 0) <=
        QA_EVIDENCE_MAX_TOTAL_BYTES,
    "Manifest paths, IDs and total size must be bounded and unique, without report-file collisions",
  ),
);

export function parseQaArtifactManifest(serialized: string): QaArtifactManifest {
  return v.parse(QA_ARTIFACT_MANIFEST_SCHEMA, JSON.parse(serialized));
}

export interface QaEvidenceAssessment {
  readonly status: "complete" | "incomplete";
  readonly warnings: readonly string[];
}

export interface QaPackagedCheck extends Omit<QaCheck, "evidence"> {
  readonly evidenceIds: readonly string[];
}

export interface QaPackagedReport {
  readonly schemaVersion: 1;
  readonly generatedAt: string;
  readonly task: {
    readonly id: string;
    readonly title: string;
    readonly pullRequests: Task["pullRequests"];
  };
  readonly attempt: {
    readonly id: string;
    readonly mode: ReturnType<typeof qaModeForTask>;
    readonly runtime: QaWorkerProcessInput["runtimeSelection"];
  };
  readonly verdict: Pick<QaAgentReport, "outcome" | "summary" | "blockingReason">;
  readonly repositories: QaAgentReport["repositories"];
  readonly checks: readonly QaPackagedCheck[];
  readonly evidence: QaEvidenceAssessment;
}

export interface FinalizedQaArtifacts {
  readonly deliveryReport: QaReport;
  readonly manifest: QaArtifactManifest;
  readonly report: QaPackagedReport;
}

export async function prepareQaArtifactDirectory(
  artifactDirectory: string,
  basePlaywrightConfigPath: string,
): Promise<string> {
  const directories = [
    "diagnostics",
    "internal",
    PLAYWRIGHT_OUTPUT_DIRECTORY,
    "screenshots",
    "snapshots",
    "video",
  ];

  await Promise.all(
    directories.map((directory) => mkdir(join(artifactDirectory, directory), { recursive: true })),
  );

  const baseConfig = v.parse(
    PLAYWRIGHT_BASE_CONFIG_SCHEMA,
    JSON.parse(await readFile(basePlaywrightConfigPath, "utf8")),
  );

  const generatedConfig = {
    ...baseConfig,
    outputDir: join(artifactDirectory, PLAYWRIGHT_OUTPUT_DIRECTORY),
    browser: {
      // Cloud browsers have no microphone. A fixed spoken fixture exercises
      // real capture/transcription without ever opening a host audio device.
      launchOptions: {
        args: [
          "--use-fake-device-for-media-stream",
          `--use-file-for-fake-audio-capture=${fileURLToPath(new URL("../../tools/qa-microphone.wav", import.meta.url))}`,
        ],
      },
      contextOptions: {
        permissions: [...QA_BROWSER_PERMISSIONS],
        recordVideo: {
          dir: join(artifactDirectory, "video"),
          size: { width: 1440, height: 1000 },
        },
        recordHar: {
          path: join(artifactDirectory, PLAYWRIGHT_NETWORK_HAR_FILENAME),
          content: "embed",
          mode: "minimal",
        },
      },
    },
  };

  const generatedConfigPath = join(artifactDirectory, PLAYWRIGHT_CONFIG_FILENAME);

  await writeFile(generatedConfigPath, `${JSON.stringify(generatedConfig, null, 2)}\n`);

  return generatedConfigPath;
}

export async function finalizeQaArtifacts(
  input: QaWorkerProcessInput,
  verdict: QaAgentReport,
  generatedAt = new Date(),
  environment: NodeJS.ProcessEnv = process.env,
): Promise<FinalizedQaArtifacts> {
  await ensureArtifactDirectories(input.artifactDirectory);
  await normalizePlaywrightOutput(input.artifactDirectory);
  const networkWarnings = await collectNetworkDiagnostics(input.artifactDirectory);
  const generatedSecrets = await discoverSensitiveQueryValues(input, verdict);

  const secrets = [
    ...new Set([...knownSensitiveValues(environment), ...generatedSecrets]),
  ].toSorted((left, right) => right.length - left.length);

  const sanitizedVerdict = redactReport(verdict, secrets);
  const credentialWarnings = await sanitizeArtifactFiles(input.artifactDirectory, secrets);
  await collectCheckBackendReceipts(input.artifactDirectory, sanitizedVerdict.checks);

  const baseManifest = await createManifest(
    input.artifactDirectory,
    generatedAt,
    input.request.task.id,
    input.request.attemptId,
    new Set(
      sanitizedVerdict.checks
        .filter((check) => check.method === "command")
        .flatMap((check) => check.evidence),
    ),
  );

  const assessedEvidence = assessQaEvidence(sanitizedVerdict, baseManifest);

  const evidence = {
    status:
      assessedEvidence.status === "incomplete" ||
      credentialWarnings.length > 0 ||
      networkWarnings.length > 0
        ? ("incomplete" as const)
        : ("complete" as const),
    warnings: [...assessedEvidence.warnings, ...credentialWarnings, ...networkWarnings],
  };

  const packagedReport = createPackagedReport(
    input,
    sanitizedVerdict,
    baseManifest,
    evidence,
    generatedAt,
  );

  const report: QaPackagedReport = {
    ...packagedReport,
    task: {
      ...packagedReport.task,
      title: redactText(packagedReport.task.title, secrets),
      pullRequests: packagedReport.task.pullRequests.map((pullRequest) => ({
        ...pullRequest,
        branch: redactText(pullRequest.branch, secrets),
        url: redactText(pullRequest.url, secrets),
      })),
    },
  };

  const publishableReport =
    sanitizedVerdict.outcome === "passed" && evidence.status === "incomplete"
      ? createBlockedQaReport(
          `QA produced a passing verdict, but its required evidence package is incomplete: ${evidence.warnings.join(
            " ",
          )}`,
          sanitizedVerdict.repositories,
        )
      : sanitizedVerdict;

  const evidencePackage: QaEvidencePackage = {
    status: evidence.status,
    warnings: [...evidence.warnings],
    directory: input.artifactDirectory,
    report: QA_REPORT_JSON_FILENAME,
    manifest: QA_MANIFEST_FILENAME,
  };

  const deliveryReport: QaReport = {
    ...publishableReport,
    evidencePackage,
  };

  const reportJson = Buffer.from(`${JSON.stringify(report, null, 2)}\n`);
  const reportMarkdown = Buffer.from(renderQaReportMarkdown(report, baseManifest));
  const reportHtml = Buffer.from(renderQaReportHtml(report, baseManifest));

  const manifest = v.parse(QA_ARTIFACT_MANIFEST_SCHEMA, {
    ...baseManifest,
    reportFiles: {
      "report.json": {
        bytes: reportJson.length,
        sha256: createHash("sha256").update(reportJson).digest("hex"),
      },
      "report.md": {
        bytes: reportMarkdown.length,
        sha256: createHash("sha256").update(reportMarkdown).digest("hex"),
      },
      "report.html": {
        bytes: reportHtml.length,
        sha256: createHash("sha256").update(reportHtml).digest("hex"),
      },
    },
  });

  await writeFile(join(input.artifactDirectory, QA_REPORT_JSON_FILENAME), reportJson);
  await writeFile(join(input.artifactDirectory, QA_REPORT_MARKDOWN_FILENAME), reportMarkdown);
  await writeFile(join(input.artifactDirectory, QA_REPORT_HTML_FILENAME), reportHtml);
  await writeFile(
    join(input.artifactDirectory, QA_MANIFEST_FILENAME),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );

  return { deliveryReport, manifest, report };
}

// Exact query names, not provider token shapes: generated credentials need not be in env.
// Both ordinary queries and percent-encoded URLs occur in browser/command captures.
const SENSITIVE_QUERY_START =
  /(?:[?&]|&amp;|\\u0026|%3f|%26)(?:bpc_client_secret|client_secret|access_token|refresh_token|id_token|auth_token|token|code)(=|%3d)/giu;

const MAX_QUERY_VALUE_CHARACTERS = 65_536;

async function discoverSensitiveQueryValues(
  input: QaWorkerProcessInput,
  verdict: QaAgentReport,
): Promise<readonly string[]> {
  const values = new Set<string>();
  let totalBytes = 0;

  const remember = (value: string): void => {
    if (!value || values.has(value)) {
      return;
    }

    totalBytes += Buffer.byteLength(value);

    if (totalBytes > QA_EVIDENCE_MAX_METADATA_BYTES || values.size >= 2_048) {
      throw new Error("Generated sensitive URL query values exceed the safe discovery budget");
    }

    values.add(value);
  };

  const discover = (raw: string): void => {
    if (!raw) {
      return;
    }

    const decoded = new Set([raw]);
    let value = raw;

    // A value in a fully encoded URL has one extra encoding layer.
    for (let layer = 0; layer < 2; layer += 1) {
      try {
        value = decodeURIComponent(value);
        decoded.add(value);
        decoded.add(value.replaceAll("+", " "));
      } catch {
        break; // Retain and redact malformed encoded bytes too.
      }
    }

    for (const secret of decoded) {
      // Do not corrupt unrelated evidence or unquoted JSON atoms by substituting
      // tiny/numeric credentials. Refuse finalization rather than publish them.
      if (secret.length < 8 || /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:e[+-]?\d+)?$/iu.test(secret)) {
        throw new Error("Generated sensitive URL query value cannot be safely redacted");
      }

      for (const variant of [
        secret,
        encodeURIComponent(secret),
        Buffer.from(secret).toString("base64"),
      ]) {
        remember(variant);
        remember(variant.replace(/%[\da-f]{2}/giu, (part) => part.toLowerCase()));
        remember(JSON.stringify(variant).slice(1, -1));
      }
    }
  };

  // Already-parsed report/task objects are small; JSON also preserves text boundaries.
  createSensitiveQueryScanner(discover)(JSON.stringify(verdict), true);
  createSensitiveQueryScanner(discover)(JSON.stringify(input.request.task), true);

  // Discover across ALL captures before rewriting any: a secret may be echoed in an
  // earlier file. Keep only an unfinished query value, never a whole artifact.
  await mapSequential(await listFiles(input.artifactDirectory), async (path) => {
    if (!SANITIZABLE_TEXT_EXTENSIONS.has(extname(path).toLowerCase())) {
      return;
    }

    const scan = createSensitiveQueryScanner(discover);
    const decoder = new StringDecoder("utf8");

    const scanner = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        try {
          scan(decoder.write(chunk), false);
          callback();
        } catch (error) {
          callback(error instanceof Error ? error : new Error("Sensitive query discovery failed"));
        }
      },
      flush(callback) {
        try {
          scan(decoder.end(), true);
          callback();
        } catch (error) {
          callback(error instanceof Error ? error : new Error("Sensitive query discovery failed"));
        }
      },
    });

    await pipeline(createReadStream(path), scanner);
  });

  return [...values].toSorted((left, right) => right.length - left.length);
}

function createSensitiveQueryScanner(
  onValue: (value: string) => void,
): (chunk: string, finished: boolean) => void {
  let pending = "";

  return (chunk, finished) => {
    pending += chunk;

    while (pending) {
      SENSITIVE_QUERY_START.lastIndex = 0;
      const match = SENSITIVE_QUERY_START.exec(pending);

      if (!match) {
        // Longest supported key/separator fits in this bounded header overlap.
        pending = finished ? "" : pending.slice(-256);

        return;
      }

      const start = match.index + match[0].length;
      const tail = pending.slice(start);

      const delimiter =
        match[1] === "=" ? /[&#\s"'<>\\]/u : /[&#\s"'<>\\]|%(?:26|23|20|22|27|3c|3e|5c)/iu;

      const end = tail.search(delimiter);
      const length = end < 0 ? tail.length : end;

      if (length > MAX_QUERY_VALUE_CHARACTERS) {
        throw new Error("Generated sensitive URL query value exceeds the safe discovery limit");
      }

      if (end < 0 && !finished) {
        pending = pending.slice(match.index);

        return;
      }

      onValue(tail.slice(0, length));
      pending = end < 0 ? "" : tail.slice(end);
    }
  };
}

export function knownSensitiveValues(environment: NodeJS.ProcessEnv): readonly string[] {
  const sensitiveName =
    /(?:PASSWORD|PASSWD|TOKEN|SECRET|PRIVATE|ACCESS|API_?KEY|CREDENTIAL|AUTH|COOKIE|SESSION)/iu;

  const commonValues = new Set(["localhost", "undefined", "password", "changeme", "true", "false"]);

  const values = Object.entries(environment)
    .filter(([name]) => sensitiveName.test(name))
    .map(([, value]) => value ?? "")
    .filter((value) => value.length >= 8 && !commonValues.has(value.toLowerCase()));

  return [
    ...new Set(
      values.flatMap((value) => [
        value,
        encodeURIComponent(value),
        Buffer.from(value).toString("base64"),
      ]),
    ),
  ].toSorted((left, right) => right.length - left.length);
}

export function redactReport(value: QaAgentReport, secrets: readonly string[]): QaAgentReport {
  const redact = (text: string): string => redactText(text, secrets);

  return {
    ...value,
    summary: redact(value.summary),
    blockingReason: value.blockingReason === null ? null : redact(value.blockingReason),
    repositories: value.repositories.map((repository) => ({
      ...repository,
      branch: repository.branch === null ? null : redact(repository.branch),
    })),
    checks: value.checks.map((check) => ({
      ...check,
      checkId: redact(check.checkId),
      name: redact(check.name),
      expected: redact(check.expected),
      observed: redact(check.observed),
      evidence: check.evidence.map(redact),
    })),
  };
}

function redactText(text: string, secrets: readonly string[]): string {
  return secrets.reduce((result, secret) => result.split(secret).join("[REDACTED]"), text);
}

async function sanitizeArtifactFiles(
  artifactDirectory: string,
  secrets: readonly string[],
): Promise<readonly string[]> {
  if (secrets.length === 0) {
    return [];
  }

  let removedArtifact = false;
  const patterns = secrets.map((secret) => Buffer.from(secret));

  await mapSequential(await listFiles(artifactDirectory), async (path) => {
    const relativePath = toRelativePath(artifactDirectory, path);

    if (secrets.some((secret) => relativePath.includes(secret))) {
      await rm(path);
      removedArtifact = true;

      return;
    }

    if (SANITIZABLE_TEXT_EXTENSIONS.has(extname(path).toLowerCase())) {
      await rewriteRedactedFile(path, patterns);
    } else if (await streamContainsPattern(path, patterns)) {
      await rm(path);
      removedArtifact = true;
    }
  });

  return removedArtifact
    ? ["One or more artifacts containing protected credentials could not be safely retained."]
    : [];
}

async function rewriteRedactedFile(path: string, patterns: readonly Buffer[]): Promise<void> {
  const temporaryPath = `${path}.sanitizing`;
  const metadata = await stat(path);
  let matched = false;

  const transform = createRedactionTransform(patterns, () => {
    matched = true;
  });

  try {
    await pipeline(createReadStream(path), transform, createWriteStream(temporaryPath));

    if (matched) {
      await rename(temporaryPath, path);
      // Redaction changes bytes, not when the command/browser capture occurred.
      await utimes(path, metadata.atime, metadata.mtime);
    } else {
      await rm(temporaryPath);
    }
  } catch (error) {
    await rm(temporaryPath, { force: true });
    throw error;
  }
}

function createRedactionTransform(patterns: readonly Buffer[], onMatch: () => void): Transform {
  const overlap = Math.max(...patterns.map((pattern) => pattern.length)) - 1;
  let pending: Buffer = Buffer.alloc(0);

  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      pending = Buffer.concat([pending, chunk]);

      const result = replaceBufferPatterns(
        pending,
        patterns,
        Math.max(0, pending.length - overlap),
      );

      pending = result.remainder;

      if (result.matched) {
        onMatch();
      }

      callback(null, result.output);
    },
    flush(callback) {
      const result = replaceBufferPatterns(pending, patterns, pending.length);

      if (result.matched) {
        onMatch();
      }

      callback(null, result.output);
    },
  });
}

interface BufferReplacement {
  readonly output: Buffer;
  readonly remainder: Buffer;
  readonly matched: boolean;
}

function replaceBufferPatterns(
  input: Buffer,
  patterns: readonly Buffer[],
  processThrough: number,
): BufferReplacement {
  const parts: Buffer[] = [];
  const replacement = Buffer.from("[REDACTED]");
  let offset = 0;
  let matched = false;

  while (offset < processThrough) {
    let matchIndex = -1;
    let match: Buffer | undefined;

    for (const pattern of patterns) {
      const index = input.indexOf(pattern, offset);

      if (index >= 0 && (matchIndex < 0 || index < matchIndex)) {
        matchIndex = index;
        match = pattern;
      }
    }

    if (!match || matchIndex >= processThrough) {
      break;
    }

    parts.push(input.subarray(offset, matchIndex), replacement);
    offset = matchIndex + match.length;
    matched = true;
  }

  const end = Math.max(offset, processThrough);

  parts.push(input.subarray(offset, end));

  return { output: Buffer.concat(parts), remainder: input.subarray(end), matched };
}

async function streamContainsPattern(path: string, patterns: readonly Buffer[]): Promise<boolean> {
  const overlap = Math.max(...patterns.map((pattern) => pattern.length)) - 1;
  let pending: Buffer = Buffer.alloc(0);
  let matched = false;

  const scanner = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      const contents = Buffer.concat([pending, chunk]);

      if (patterns.some((pattern) => contents.includes(pattern))) {
        matched = true;
      }

      pending = contents.subarray(Math.max(0, contents.length - overlap));
      callback();
    },
  });

  await pipeline(createReadStream(path), scanner);

  return matched;
}

async function collectNetworkDiagnostics(artifactDirectory: string): Promise<readonly string[]> {
  const harPath = join(artifactDirectory, PLAYWRIGHT_NETWORK_HAR_FILENAME);
  let serializedHar: string;

  try {
    serializedHar = await readFile(harPath, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return [];
    }

    throw error;
  }

  const parsed = v.safeParse(v.pipe(v.string(), v.parseJson(), HAR_SCHEMA), serializedHar);

  if (!parsed.success) {
    // A stopped browser may leave an empty/truncated capture. Preserve the other
    // evidence, expose the gap, and keep raw HAR credentials out of publication.
    await rm(harPath);

    return [
      "Browser network capture was empty or invalid; network request metadata is unavailable.",
    ];
  }

  const har = parsed.output;

  const entries = har.log.entries.map((entry) => ({
    startedAt: entry.startedDateTime,
    durationMs: entry.time,
    method: entry.request.method,
    url: sanitizeNetworkUrl(entry.request.url),
    status: entry.response.status,
    statusText: entry.response.statusText,
    mimeType: entry.response.content?.mimeType ?? null,
  }));

  const output = entries.map((entry) => JSON.stringify(entry)).join("\n");

  if (output) {
    await writeFile(join(artifactDirectory, NETWORK_DIAGNOSTICS_FILENAME), `${output}\n`);
  }

  await rm(harPath);

  return [];
}

export function backendReceiptsPath(check: QaCheck): string {
  const checkKey = createHash("sha256").update(check.checkId).digest("hex");

  return `${CHECK_RECEIPTS_PREFIX}${checkKey}.jsonl`;
}

/** Receipt timing is evidence only when complete, ordered and inside this check. */
export function isBackendReceiptForCheck(line: string, check: QaCheck): boolean {
  const parsed = v.safeParse(v.pipe(v.string(), v.parseJson(), RECEIPT_TIMING_SCHEMA), line);

  if (!parsed.success) {
    return false;
  }

  const startedAt = Date.parse(parsed.output.startedAt);
  const finishedAt = Date.parse(parsed.output.finishedAt);
  const checkStartedAt = Date.parse(check.startedAt);
  const checkCompletedAt = Date.parse(check.completedAt ?? "");

  return (
    Number.isFinite(startedAt) &&
    Number.isFinite(finishedAt) &&
    Number.isFinite(checkStartedAt) &&
    Number.isFinite(checkCompletedAt) &&
    startedAt <= finishedAt &&
    startedAt >= checkStartedAt &&
    finishedAt <= checkCompletedAt
  );
}

async function collectCheckBackendReceipts(
  artifactDirectory: string,
  checks: readonly QaCheck[],
): Promise<void> {
  // Rebuild derived captures on every finalization. Stale or agent-supplied
  // per-check files must not substitute for the canonical MCP receipt journal.
  const diagnosticFiles = await readdir(join(artifactDirectory, "diagnostics"));

  await Promise.all(
    diagnosticFiles
      .filter((file) => `diagnostics/${file}`.startsWith(CHECK_RECEIPTS_PREFIX))
      .map((file) => rm(join(artifactDirectory, "diagnostics", file), { force: true })),
  );

  if (!checks.some((check) => check.method === "http")) {
    return;
  }

  const handle = await open(
    join(artifactDirectory, BACKEND_RECEIPTS_FILENAME),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ).catch(() => null);

  if (!handle) {
    return;
  }

  let serialized: string;

  try {
    const metadata = await handle.stat();

    if (!metadata.isFile() || metadata.size > QA_EVIDENCE_MAX_METADATA_BYTES) {
      return;
    }

    serialized = await handle.readFile("utf8");
  } finally {
    await handle.close();
  }

  const receipts = serialized.split("\n");

  await mapSequential(
    checks.filter((check) => check.method === "http"),
    async (check) => {
      const matching = receipts.filter((line) => isBackendReceiptForCheck(line, check));

      if (matching.length > 0) {
        await writeFile(
          join(artifactDirectory, backendReceiptsPath(check)),
          matching.join("\n") + "\n",
          { flag: "wx" },
        );
      }
    },
  );
}

function sanitizeNetworkUrl(value: string): string {
  try {
    const url = new URL(value);

    return `${url.origin}${url.pathname}`;
  } catch {
    return "[invalid URL]";
  }
}

async function ensureArtifactDirectories(artifactDirectory: string): Promise<void> {
  await Promise.all(
    ["diagnostics", "internal", "screenshots", "snapshots", "video"].map((directory) =>
      mkdir(join(artifactDirectory, directory), { recursive: true }),
    ),
  );
}

async function normalizePlaywrightOutput(artifactDirectory: string): Promise<void> {
  const outputDirectory = join(artifactDirectory, PLAYWRIGHT_OUTPUT_DIRECTORY);

  try {
    const files = await listFiles(outputDirectory);

    await Promise.all(
      files.map(async (file, index) => {
        const destinationDirectory = normalizedDirectory(file);

        if (!destinationDirectory) {
          return;
        }

        const numberedName = `${String(index + 1).padStart(3, "0")}-${basename(file)}`;
        const destination = join(artifactDirectory, destinationDirectory, numberedName);

        await mkdir(dirname(destination), { recursive: true });
        await rename(file, destination);
      }),
    );
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
      throw error;
    }
  }
}

function normalizedDirectory(path: string): string | null {
  const file = basename(path).toLowerCase();
  const extension = extname(file);

  if ([".jpeg", ".jpg", ".png", ".webp"].includes(extension)) {
    return "screenshots";
  }

  if (extension === ".webm") {
    return "video";
  }

  if ([".yaml", ".yml"].includes(extension)) {
    return "snapshots";
  }

  if (file.startsWith("console-")) {
    return "diagnostics";
  }

  if (file.startsWith("network-")) {
    return "diagnostics";
  }

  if (file === "session.md" || path.includes(`${sep}session-`)) {
    return "internal/playwright-session";
  }

  return null;
}

async function createManifest(
  artifactDirectory: string,
  generatedAt: Date,
  taskId: string,
  attemptId: string,
  claimedCommandPaths: ReadonlySet<string>,
): Promise<Omit<QaArtifactManifest, "reportFiles">> {
  const files = (await listFiles(artifactDirectory)).filter((path) => {
    const relativePath = toRelativePath(artifactDirectory, path);

    return !REPORT_FILES.has(relativePath) && relativePath !== PLAYWRIGHT_CONFIG_FILENAME;
  });

  const artifactRows = await mapSequential(files, async (path): Promise<ArtifactRow> => {
    const fileStat = await stat(path);

    return {
      absolutePath: path,
      kind: artifactKind(artifactDirectory, path),
      path: toRelativePath(artifactDirectory, path),
      bytes: fileStat.size,
      sha256: await hashFile(path),
      createdAt: fileStat.mtime.toISOString(),
    };
  });

  const deduplicatedRows = await deduplicateArtifactRows(artifactRows, claimedCommandPaths);

  const counters = new Map<QaArtifactKind, number>();

  const artifacts = deduplicatedRows
    .toSorted((left, right) => left.path.localeCompare(right.path))
    .map((artifact): QaArtifact => {
      const sequence = (counters.get(artifact.kind) ?? 0) + 1;

      counters.set(artifact.kind, sequence);

      return {
        id: `${artifact.kind}-${String(sequence).padStart(3, "0")}`,
        ...artifact,
      };
    });

  return {
    schemaVersion: 1,
    taskId,
    attemptId,
    generatedAt: generatedAt.toISOString(),
    artifacts,
  };
}

async function hashFile(path: string): Promise<string> {
  const hash = createHash("sha256");

  await pipeline(createReadStream(path), hash);

  return hash.digest("hex");
}

async function mapSequential<Input, Output>(
  values: readonly Input[],
  map: (value: Input) => Promise<Output>,
): Promise<Output[]> {
  const results: Output[] = [];

  await values.reduce(
    (previous, value) =>
      previous.then(async () => {
        results.push(await map(value));

        return undefined;
      }),
    Promise.resolve(),
  );

  return results;
}

interface ArtifactRow {
  readonly absolutePath: string;
  readonly kind: QaArtifactKind;
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly createdAt: string;
}

type DeduplicatedArtifactRow = Omit<ArtifactRow, "absolutePath"> & {
  readonly capturedAt: readonly string[];
};

async function deduplicateArtifactRows(
  artifactRows: readonly ArtifactRow[],
  claimedCommandPaths: ReadonlySet<string>,
): Promise<readonly DeduplicatedArtifactRow[]> {
  const groups = new Map<string, ArtifactRow[]>();

  for (const artifact of artifactRows.toSorted((left, right) =>
    left.path.localeCompare(right.path),
  )) {
    const key =
      DEDUPLICATED_ARTIFACT_KINDS.has(artifact.kind) &&
      !claimedCommandPaths.has(artifact.path) &&
      !artifact.path.startsWith(CHECK_RECEIPTS_PREFIX) &&
      artifact.path !== BACKEND_RECEIPTS_FILENAME
        ? `${artifact.kind}:${artifact.sha256}`
        : `${artifact.kind}:${artifact.sha256}:${artifact.path}`;

    const group = groups.get(key) ?? [];

    group.push(artifact);
    groups.set(key, group);
  }

  return Promise.all(
    [...groups.values()].map(async (group) => {
      const canonical = group[0];

      if (!canonical) {
        throw new Error("Cannot deduplicate an empty artifact group");
      }

      await Promise.all(group.slice(1).map((artifact) => rm(artifact.absolutePath)));

      return {
        kind: canonical.kind,
        path: canonical.path,
        bytes: canonical.bytes,
        sha256: canonical.sha256,
        createdAt: canonical.createdAt,
        capturedAt: [...new Set(group.map((artifact) => artifact.createdAt))].toSorted(),
      };
    }),
  );
}

function artifactKind(artifactDirectory: string, path: string): QaArtifactKind {
  const relativePath = toRelativePath(artifactDirectory, path);
  const file = basename(path).toLowerCase();

  if (relativePath.startsWith("screenshots/")) {
    return "screenshot";
  }

  if (relativePath.startsWith("video/")) {
    return "video";
  }

  if (relativePath.startsWith("snapshots/")) {
    return "snapshot";
  }

  if (relativePath.startsWith("diagnostics/") && file.includes("console-")) {
    return "console";
  }

  if (relativePath.startsWith("diagnostics/") && file.includes("network")) {
    return "network";
  }

  if (relativePath.startsWith("internal/playwright-session/")) {
    return "session";
  }

  if (relativePath.startsWith("internal/")) {
    return "internal";
  }

  return "other";
}

export function assessQaEvidence(
  verdict: QaAgentReport,
  manifest: Pick<QaArtifactManifest, "artifacts">,
): QaEvidenceAssessment {
  const warnings: string[] = [];
  const paths = new Set(manifest.artifacts.map((artifact) => artifact.path));
  const claimedPaths = new Set(verdict.checks.flatMap((check) => check.evidence));
  const missingPaths = [...claimedPaths].filter((path) => !paths.has(path));

  if (missingPaths.length > 0) {
    warnings.push(`The QA agent referenced files that do not exist: ${missingPaths.join(", ")}.`);
  }

  for (const check of verdict.checks) {
    const associatedIds = new Set(evidenceIdsForCheck(check, manifest));

    const artifacts = manifest.artifacts.filter(
      (artifact) =>
        artifact.bytes > 0 && (check.method === undefined || associatedIds.has(artifact.id)),
    );

    // Historical reports used an attempt-wide video/screenshot gate, without
    // requiring per-check capture timing or explicit screenshot claims.
    // Preserve that gate rather than inferring HTTP or accepting empty evidence.
    const method = check.method ?? "browser";
    const context = `Check ${check.checkId} (${check.method ?? "historical method absent; browser evidence required"})`;

    if (method === "browser") {
      if (!artifacts.some((artifact) => artifact.kind === "video")) {
        warnings.push(`${context}: No browser video was finalized.`);
      }

      if (!artifacts.some((artifact) => artifact.kind === "screenshot")) {
        warnings.push(`${context}: No browser screenshot was captured.`);
      }
    } else if (method === "http") {
      if (
        !artifacts.some(
          (artifact) => artifact.kind === "network" && artifact.path === backendReceiptsPath(check),
        )
      ) {
        warnings.push(`${context}: No saved backend request receipts were captured.`);
      }
    } else if (
      !artifacts.some(
        (artifact) =>
          check.evidence.includes(artifact.path) &&
          (artifact.kind === "console" || artifact.kind === "other") &&
          artifact.capturedAt.some(
            (capturedAt) =>
              Date.parse(capturedAt) >= Date.parse(check.startedAt) &&
              Date.parse(capturedAt) <= Date.parse(check.completedAt ?? ""),
          ),
      )
    ) {
      // Ambient browser console output is associated for review, but it is not
      // a command capture unless the check explicitly identifies it as evidence.
      warnings.push(`${context}: No captured command or log evidence was referenced.`);
    }
  }

  return {
    status: warnings.length === 0 ? "complete" : "incomplete",
    warnings,
  };
}

function createPackagedReport(
  input: QaWorkerProcessInput,
  verdict: QaAgentReport,
  manifest: Pick<QaArtifactManifest, "artifacts">,
  evidence: QaEvidenceAssessment,
  generatedAt: Date,
): QaPackagedReport {
  return {
    schemaVersion: 1,
    generatedAt: generatedAt.toISOString(),
    task: {
      id: input.request.task.id,
      title: input.request.task.title,
      pullRequests: input.request.task.pullRequests,
    },
    attempt: {
      id: input.request.attemptId,
      mode: qaModeForTask(),
      runtime: input.runtimeSelection,
    },
    verdict: {
      outcome: verdict.outcome,
      summary: verdict.summary,
      blockingReason: verdict.blockingReason,
    },
    repositories: verdict.repositories,
    checks: verdict.checks.map((check) => ({
      checkId: check.checkId,
      name: check.name,
      method: check.method,
      status: check.status,
      expected: check.expected,
      observed: check.observed,
      startedAt: check.startedAt,
      completedAt: check.completedAt,
      evidenceIds: evidenceIdsForCheck(check, manifest),
    })),
    evidence,
  };
}

function evidenceIdsForCheck(
  check: QaCheck,
  manifest: Pick<QaArtifactManifest, "artifacts">,
): readonly string[] {
  const claimedPaths = new Set(check.evidence);
  const startedAt = Date.parse(check.startedAt);
  const completedAt = check.completedAt ? Date.parse(check.completedAt) : Number.POSITIVE_INFINITY;

  return manifest.artifacts
    .filter((artifact) => {
      if (artifact.path.startsWith(CHECK_RECEIPTS_PREFIX)) {
        return artifact.path === backendReceiptsPath(check);
      }

      // Explicit claims cannot bypass same-check screenshot timing for new
      // browser checks. Historical absent-method claims retain compatibility.
      if (check.method === "browser" && artifact.kind === "screenshot") {
        return artifact.capturedAt.some((capturedAt) => {
          const timestamp = Date.parse(capturedAt);

          return timestamp >= startedAt && timestamp <= completedAt;
        });
      }

      if (claimedPaths.has(artifact.path)) {
        return true;
      }

      if (["console", "network", "video"].includes(artifact.kind)) {
        return true;
      }

      return (
        ["screenshot", "snapshot"].includes(artifact.kind) &&
        artifact.capturedAt.some((capturedAt) => {
          const timestamp = Date.parse(capturedAt);

          return timestamp >= startedAt && timestamp <= completedAt;
        })
      );
    })
    .map((artifact) => artifact.id);
}

function renderQaReportMarkdown(
  report: QaPackagedReport,
  manifest: Pick<QaArtifactManifest, "artifacts">,
): string {
  const artifactById = new Map(manifest.artifacts.map((artifact) => [artifact.id, artifact]));

  const outcome =
    report.verdict.outcome === "passed" && report.evidence.status === "incomplete"
      ? "blocked"
      : report.verdict.outcome;

  const limitations =
    outcome === "passed" && report.evidence.status === "complete"
      ? report.checks.filter((check) => check.status === "blocked" && check.completedAt !== null)
      : [];

  const lines = [
    `# QA report — ${report.task.title}`,
    "",
    `**Outcome:** ${limitations.length > 0 ? "Passed with limitations" : titleCase(outcome)}`,
    `**Evidence:** ${titleCase(report.evidence.status)}`,
    `**Attempt:** ${report.attempt.id}`,
    `**QA mode:** ${report.attempt.mode}`,
    `**Runtime:** ${report.attempt.runtime.client} client / ${report.attempt.runtime.backend} backend`,
    `**Pull requests:** ${
      report.task.pullRequests.length > 0
        ? report.task.pullRequests
            .map(
              (pullRequest) =>
                `${pullRequest.repository}: ${pullRequest.url} (${pullRequest.branch})`,
            )
            .join(", ")
        : "Not provided"
    }`,
    "",
    "## Summary",
    "",
    report.verdict.summary,
  ];

  if (report.verdict.blockingReason) {
    lines.push("", "## Blocking reason", "", report.verdict.blockingReason);
  }

  if (limitations.length > 0) {
    // New summary entries are literal Markdown text, never links or raw HTML.
    lines.push(
      "",
      "## What remains unverified",
      "",
      ...limitations.map(
        (check) =>
          `- ${check.name.replace(/[\\`*_{}[\]()#+.!<>|~-]/gu, "\\$&")} — ${check.observed.replace(/[\\`*_{}[\]()#+.!<>|~-]/gu, "\\$&")}`,
      ),
    );
  }

  lines.push("", "## Checks");

  if (report.checks.length === 0) {
    lines.push("", "No checks were completed.");
  }

  for (const check of report.checks) {
    lines.push(
      "",
      `### ${statusSymbol(check.status)} ${check.name}`,
      "",
      `**Expected:** ${check.expected}`,
      "",
      `**Observed:** ${check.observed}`,
      "",
      "**Evidence:**",
    );

    if (check.evidenceIds.length === 0) {
      lines.push("- No evidence was associated with this check.");
      continue;
    }

    for (const evidenceId of check.evidenceIds) {
      const artifact = artifactById.get(evidenceId);

      if (artifact) {
        lines.push(`- [${artifact.kind} — ${evidenceId}](${encodeURI(artifact.path)})`);
      }
    }
  }

  lines.push("", "## Evidence package", "");

  if (report.evidence.warnings.length === 0) {
    lines.push("The required evidence package is complete.");
  } else {
    for (const warning of report.evidence.warnings) {
      lines.push(`- ${warning}`);
    }
  }

  lines.push("", `[Artifact manifest](${QA_MANIFEST_FILENAME})`, "");

  return `${lines.join("\n")}\n`;
}

async function listFiles(root: string): Promise<readonly string[]> {
  const entries = await readdir(root, { withFileTypes: true });

  const nestedFiles = await Promise.all(
    entries
      .toSorted((left, right) => left.name.localeCompare(right.name))
      .map(async (entry): Promise<readonly string[]> => {
        const path = join(root, entry.name);

        if (entry.isDirectory()) {
          return listFiles(path);
        }

        return entry.isFile() ? [path] : [];
      }),
  );

  return nestedFiles.flat();
}

function toRelativePath(root: string, path: string): string {
  const rootPath = resolve(root);
  const filePath = resolve(path);
  const relativePath = relative(rootPath, filePath);

  if (relativePath === "" || relativePath === ".." || relativePath.startsWith(`..${sep}`)) {
    throw new Error(`Artifact path escapes its attempt directory: ${path}`);
  }

  return relativePath.split(sep).join("/");
}

function titleCase(value: string): string {
  return `${value.slice(0, 1).toUpperCase()}${value.slice(1)}`;
}

function statusSymbol(status: QaCheck["status"]): string {
  switch (status) {
    case "passed":
      return "✓";
    case "failed":
      return "✗";
    case "blocked":
      return "⊘";
    default:
      status satisfies never;

      return "";
  }
}
