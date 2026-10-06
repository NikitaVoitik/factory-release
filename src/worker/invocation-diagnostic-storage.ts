import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import {
  GetBucketEncryptionCommand,
  GetObjectCommand,
  GetPublicAccessBlockCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { digestStream } from "../stream-integrity.ts";
import {
  CLOUD_TRACE_FILE,
  MAX_CLOUD_TRACE_BYTES,
  parseCloudDiagnosticTrace,
  type CloudDiagnosticIdentity,
  type CloudDiagnosticTrace,
} from "./cloud-diagnostic-schema.ts";
import {
  INVOCATION_DIAGNOSTIC_FILES,
  MAX_INVOCATION_STREAM_BYTES,
  parseInvocationDiagnosticMetadata,
  type InvocationDiagnosticContext,
  type InvocationDiagnosticMetadata,
} from "./agent-invocation-diagnostics.ts";

interface DiagnosticPublication {
  readonly status: "uploaded" | "disabled" | "unavailable";
  readonly summary?: InvocationDiagnosticMetadata;
  readonly reference?: { storage: "agent-session"; key: string; sha256: string };
}

export interface InvocationDiagnosticPublicationContext extends InvocationDiagnosticContext {
  /** Cloud's fixed private sidecar is admitted only against the exact turn identity. */
  readonly cloudTrace?: CloudDiagnosticIdentity;
}

/**
 * Diagnostics are auxiliary: never substitute an upload failure for the actual
 * child result, and never retry an uncertain write. Only the metadata/reference
 * may be copied into the normal QA package; stream text stays in private S3.
 */
export async function withInvocationDiagnostics<Result>(
  context: InvocationDiagnosticPublicationContext,
  environment: NodeJS.ProcessEnv,
  run: (context: InvocationDiagnosticPublicationContext | undefined) => Promise<Result>,
  summaryPath?: string,
): Promise<Result> {
  let prepared: InvocationDiagnosticPublicationContext | undefined;

  try {
    prepared = {
      ...context,
      directory: await prepareDirectory(context.directory),
      redactionEnvironment: environment,
    };
  } catch {
    // Directory allocation is auxiliary too. Run without capture rather than
    // preventing a valid invocation because the diagnostic root is unavailable.
  }

  try {
    return await run(prepared);
  } finally {
    const publication: DiagnosticPublication = prepared
      ? await publish(prepared, environment).catch(() => ({ status: "unavailable" as const }))
      : { status: "unavailable" };

    await writeSummary(
      summaryPath ?? join(prepared?.directory ?? context.directory, "publication.json"),
      publication,
    ).catch(() => undefined);
  }
}

async function prepareDirectory(path: string): Promise<string> {
  // Normalize platform aliases in the configured root, not symlinks in the
  // diagnostic parent or leaf. Files remain exclusive and no-follow.
  const root = await realpath(dirname(dirname(path)));
  const parent = join(root, basename(dirname(path)));
  const directory = join(parent, basename(path));

  for (const target of [parent, directory]) {
    try {
      // eslint-disable-next-line no-await-in-loop -- validate parent before creating its child
      await mkdir(target, { mode: 0o700 });
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) {
        throw error;
      }
    }

    // eslint-disable-next-line no-await-in-loop -- creation order is the filesystem safety boundary
    await checkedDirectory(target);
  }

  return directory;
}

async function publish(
  context: InvocationDiagnosticPublicationContext,
  environment: NodeJS.ProcessEnv,
): Promise<DiagnosticPublication> {
  let summary: InvocationDiagnosticMetadata | undefined;
  let cloudTrace: CloudDiagnosticTrace | undefined;
  const bucket = environment.FACTORY_AGENT_SESSION_BUCKET;
  const region = environment.FACTORY_AGENT_SESSION_REGION;

  try {
    summary = parseInvocationDiagnosticMetadata(
      (
        await readPrivate(join(context.directory, INVOCATION_DIAGNOSTIC_FILES.summary), 64 * 1024)
      ).toString("utf8"),
    );

    if (
      summary.identity.kind !== context.identity.kind ||
      summary.identity.taskId !== context.identity.taskId ||
      summary.identity.attemptId !== context.identity.attemptId ||
      summary.identity.conversationId !== context.identity.conversationId
    ) {
      throw new Error("Diagnostic identity mismatch");
    }

    if (context.cloudTrace) {
      cloudTrace = parseCloudDiagnosticTrace(
        (
          await readPrivate(join(context.directory, CLOUD_TRACE_FILE), MAX_CLOUD_TRACE_BYTES)
        ).toString("utf8"),
      );

      if (
        summary.identity.kind !== "conversation" ||
        cloudTrace.identity.factoryConversationId !== summary.identity.conversationId ||
        cloudTrace.identity.factoryConversationId !== context.cloudTrace.factoryConversationId ||
        cloudTrace.identity.factoryTurnId !== context.cloudTrace.factoryTurnId ||
        cloudTrace.identity.remoteThreadId !== context.cloudTrace.remoteThreadId ||
        cloudTrace.identity.remoteTurnId !== context.cloudTrace.remoteTurnId
      ) {
        throw new Error("Cloud diagnostic identity mismatch");
      }
    }
  } catch {
    return { status: bucket && region ? "unavailable" : "disabled" };
  }

  if (!bucket || !region) {
    return { status: "disabled", summary };
  }

  if (bucket === environment.FACTORY_QA_EVIDENCE_BUCKET) {
    return { status: "unavailable", summary };
  }

  const client = new S3Client({ region, forcePathStyle: true, maxAttempts: 1 });
  const abortSignal = AbortSignal.timeout(10_000);

  try {
    const [stdout, stderr] = await Promise.all(
      [INVOCATION_DIAGNOSTIC_FILES.stdout, INVOCATION_DIAGNOSTIC_FILES.stderr].map((filename) =>
        readPrivate(join(context.directory, filename), MAX_INVOCATION_STREAM_BYTES),
      ),
    );

    if (
      stdout.length !== summary.stdout.storedBytes ||
      stderr.length !== summary.stderr.storedBytes
    ) {
      throw new Error("Diagnostic file changed after capture");
    }

    // This guard is checked before sending any log bytes, not inferred from a
    // bucket name or from the fact that ordinary QA evidence is configurable.
    const access = await client.send(new GetPublicAccessBlockCommand({ Bucket: bucket }), {
      abortSignal,
    });

    const block = access.PublicAccessBlockConfiguration;

    if (
      !block?.BlockPublicAcls ||
      !block.IgnorePublicAcls ||
      !block.BlockPublicPolicy ||
      !block.RestrictPublicBuckets
    ) {
      throw new Error("Diagnostic storage is not private");
    }

    const encryption = await client.send(new GetBucketEncryptionCommand({ Bucket: bucket }), {
      abortSignal,
    });

    if (
      !encryption.ServerSideEncryptionConfiguration?.Rules?.some(
        (rule) => rule.ApplyServerSideEncryptionByDefault?.SSEAlgorithm === "AES256",
      )
    ) {
      throw new Error("Diagnostic storage encryption is unavailable");
    }

    const bytes = Buffer.from(
      JSON.stringify({
        summary,
        stdout: stdout.toString("utf8"),
        stderr: stderr.toString("utf8"),
        cloudTrace,
      }),
    );

    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const key = `agent-invocations/${summary.invocationId}.json`;

    const uploaded = await client.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: bytes,
        ContentLength: bytes.length,
        ContentType: "application/json",
        ServerSideEncryption: "AES256",
        IfNoneMatch: "*",
        ChecksumSHA256: Buffer.from(sha256, "hex").toString("base64"),
      }),
      { abortSignal },
    );

    // Keys are immutable. Read the current object with its ETag, so no broad
    // version-history permission is needed even though the bucket is versioned.
    const readback = await client.send(
      new GetObjectCommand({ Bucket: bucket, Key: key, IfMatch: uploaded.ETag }),
      { abortSignal },
    );

    if (!readback.Body) {
      throw new Error("Diagnostic readback is unavailable");
    }

    const reader = readback.Body.transformToWebStream().getReader();

    const cancel = () => {
      void reader.cancel().catch(() => undefined);
    };

    abortSignal.addEventListener("abort", cancel, { once: true });

    const chunks = {
      async *[Symbol.asyncIterator]() {
        try {
          for (;;) {
            // eslint-disable-next-line no-await-in-loop -- one bounded stream reader must consume bytes in order
            const next = await reader.read();

            if (next.done) {
              return;
            }

            yield next.value;
          }
        } finally {
          await reader.cancel().catch(() => undefined);
          reader.releaseLock();
          abortSignal.removeEventListener("abort", cancel);
        }
      },
    };

    // The bound is the encoded bundle, not raw stream limits: JSON escaping can
    // expand both bounded streams, and Cloud contributes bounded trace metadata.
    const received = await digestStream(chunks, bytes.length);

    if (received.bytes !== bytes.length || received.sha256 !== sha256) {
      throw new Error("Diagnostic readback mismatch");
    }

    // A logical storage name remains usable after QA's general environment
    // redaction; a literal SESSION_BUCKET value would be replaced as sensitive.
    return {
      status: "uploaded",
      summary,
      reference: { storage: "agent-session", key, sha256 },
    };
  } catch {
    return { status: "unavailable", summary };
  } finally {
    client.destroy();
  }
}

async function checkedDirectory(path: string): Promise<void> {
  const canonical = resolve(path);
  const info = await lstat(canonical);

  if (
    (await realpath(canonical)) !== canonical ||
    !info.isDirectory() ||
    info.uid !== process.getuid?.() ||
    info.mode & 0o022
  ) {
    throw new Error("Unsafe diagnostic directory");
  }
}

async function readPrivate(path: string, maxBytes: number): Promise<Buffer> {
  await checkedDirectory(dirname(path));
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);

  try {
    const info = await file.stat();

    if (
      !info.isFile() ||
      info.uid !== process.getuid?.() ||
      info.mode & 0o077 ||
      info.size > maxBytes
    ) {
      throw new Error("Unsafe diagnostic file");
    }

    // Bound the actual read as well as stat: an untrusted writer may grow it.
    const bytes = Buffer.alloc(maxBytes + 1);
    const read = await file.read(bytes, 0, bytes.length, 0);

    if (read.bytesRead > maxBytes) {
      throw new Error("Diagnostic file exceeds its limit");
    }

    return bytes.subarray(0, read.bytesRead);
  } finally {
    await file.close();
  }
}

async function writeSummary(path: string, publication: DiagnosticPublication): Promise<void> {
  try {
    await lstat(dirname(path));
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
      throw new Error("Diagnostic summary directory is unavailable", { cause: error });
    }

    await checkedDirectory(dirname(dirname(path)));
    await mkdir(dirname(path), { mode: 0o700 });
  }

  await checkedDirectory(dirname(path));

  const file = await open(
    path,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );

  try {
    await file.writeFile(`${JSON.stringify(publication, null, 2)}\n`);
  } finally {
    await file.close();
  }
}
