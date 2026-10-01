import { GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rename, rm, type FileHandle } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { literal, object, safeParse, string } from "valibot";
import { SESSION_SNAPSHOT_BYTES } from "../payload-limits.ts";
import { digestStream } from "../stream-integrity.ts";

const METADATA_BYTES = 1024 * 1024;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const KEY = /^sessions\/([0-9a-f-]{36})\/v(0|[1-9]\d*)\/([0-9a-f-]{36})-([0-9a-f-]{36})\.jsonl$/i;

const SESSION_META = object({ type: literal("session_meta"), payload: object({ id: string() }) });

export interface StoredSessionFile {
  key: string;
  relativePath: string;
  sha256: string;
  bytes: number;
}

function validUuid(value: string): void {
  if (!UUID.test(value)) {
    throw new Error("Invalid session UUID");
  }
}

function sessionPath(value: string, threadId: string): void {
  const escapedId = threadId.replaceAll("-", "\\-");

  const pattern = new RegExp(
    `^sessions/(\\d{4})/(0[1-9]|1[0-2])/(0[1-9]|[12]\\d|3[01])/rollout-\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}(?:\\.\\d+)?-${escapedId}\\.jsonl$`,
    "i",
  );

  if (!pattern.test(value)) {
    throw new Error("Not a Codex session rollout path");
  }
}

async function safeDirectory(home: string, path: string, create = false): Promise<void> {
  const base = await lstat(home);

  if (!base.isDirectory() || base.isSymbolicLink()) {
    throw new Error("Unsafe Codex home");
  }

  let current = home;

  for (const component of relative(home, path).split(sep).filter(Boolean)) {
    current = join(current, component);

    if (create) {
      // Directory components must be created and checked in order; parallel creation is unsafe.
      // eslint-disable-next-line no-await-in-loop
      await mkdir(current, { mode: 0o700, recursive: true });
    }

    // Each component is checked before descending into it to reject symlink traversal.
    // eslint-disable-next-line no-await-in-loop
    const info = await lstat(current);

    if (!info.isDirectory() || info.isSymbolicLink()) {
      throw new Error("Unsafe session directory");
    }
  }
}

function checkMetadata(content: Buffer, threadId: string): void {
  const end = content.indexOf(10);

  if (end < 0 || end > METADATA_BYTES) {
    throw new Error("Missing Codex session metadata");
  }

  let record: unknown;

  try {
    record = JSON.parse(content.subarray(0, end).toString("utf8"));
  } catch {
    throw new Error("Invalid Codex session metadata");
  }

  const parsed = safeParse(SESSION_META, record);

  if (!parsed.success || parsed.output.payload.id !== threadId) {
    throw new Error("Codex session thread ID mismatch");
  }
}

export class S3SessionStore {
  private readonly client: S3Client;
  private readonly bucket: string;

  constructor(bucket: string, region: string, client?: S3Client) {
    this.bucket = bucket;
    this.client = client ?? new S3Client({ region });
  }

  async upload(
    conversationId: string,
    threadId: string,
    generation: number,
    sourcePath: string,
  ): Promise<StoredSessionFile> {
    validUuid(conversationId);
    validUuid(threadId);

    if (!Number.isSafeInteger(generation) || generation < 0) {
      throw new Error("Invalid generation");
    }

    if (!isAbsolute(sourcePath) || resolve(sourcePath) !== sourcePath) {
      throw new Error("Source must be an absolute Codex session path");
    }

    const segments = sourcePath.split(sep);
    const index = segments.lastIndexOf("sessions");

    if (index < 1) {
      throw new Error("Source is not under a Codex home");
    }

    const relativePath = segments.slice(index).join("/");
    sessionPath(relativePath, threadId);
    const home = segments.slice(0, index).join(sep) || sep;
    await safeDirectory(home, dirname(sourcePath));

    const handle = await open(sourcePath, constants.O_RDONLY | constants.O_NOFOLLOW);

    try {
      const info = await handle.stat();

      if (!info.isFile() || info.size > SESSION_SNAPSHOT_BYTES) {
        throw new Error("Invalid session file size/type");
      }

      await checkFileMetadata(handle, threadId);

      const fingerprint = await digestStream(
        handle.createReadStream({ start: 0, autoClose: false }),
        SESSION_SNAPSHOT_BYTES,
      );

      if (fingerprint.bytes !== info.size) {
        throw new Error("Session changed during upload");
      }

      const key = `sessions/${conversationId}/v${generation}/${threadId}-${randomUUID()}.jsonl`;
      await this.client.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: key,
          Body: handle.createReadStream({ start: 0, autoClose: false }),
          ContentLength: fingerprint.bytes,
          IfNoneMatch: "*",
          ChecksumSHA256: Buffer.from(fingerprint.sha256, "hex").toString("base64"),
        }),
      );
      const after = await handle.stat();

      if (after.size !== info.size || after.mtimeMs !== info.mtimeMs) {
        throw new Error("Session changed during upload");
      }

      return { key, relativePath, sha256: fingerprint.sha256, bytes: fingerprint.bytes };
    } finally {
      await handle.close();
    }
  }

  async restore(snapshot: StoredSessionFile, threadId: string, codexHome: string): Promise<string> {
    validUuid(threadId);
    const match = KEY.exec(snapshot.key);

    if (
      !match ||
      !UUID.test(match[1] ?? "") ||
      !Number.isSafeInteger(Number(match[2])) ||
      match[3] !== threadId ||
      !UUID.test(match[4] ?? "")
    ) {
      throw new Error("Invalid session key");
    }

    sessionPath(snapshot.relativePath, threadId);

    if (
      !Number.isSafeInteger(snapshot.bytes) ||
      snapshot.bytes < 0 ||
      snapshot.bytes > SESSION_SNAPSHOT_BYTES ||
      !/^[0-9a-f]{64}$/.test(snapshot.sha256)
    ) {
      throw new Error("Invalid session manifest");
    }

    if (!isAbsolute(codexHome)) {
      throw new Error("Codex home must be absolute");
    }

    const home = resolve(codexHome);
    const destination = join(home, ...snapshot.relativePath.split("/"));
    await safeDirectory(home, dirname(destination), true);

    const response = await this.client.send(
      new GetObjectCommand({ Bucket: this.bucket, Key: snapshot.key }),
    );

    if (
      !response.Body ||
      (response.ContentLength !== undefined && response.ContentLength !== snapshot.bytes)
    ) {
      await response.Body?.transformToWebStream().cancel();
      throw new Error("Invalid S3 session body length");
    }

    const temporary = join(dirname(destination), `.rollout-${randomUUID()}.tmp`);

    const handle = await open(
      temporary,
      constants.O_RDWR | constants.O_CREAT | constants.O_EXCL,
      0o600,
    );

    try {
      const hash = createHash("sha256");
      let count = 0;

      for await (const chunk of response.Body.transformToWebStream()) {
        if (!(chunk instanceof Uint8Array)) {
          throw new Error("Invalid S3 session chunk");
        }

        count += chunk.byteLength;

        if (count > snapshot.bytes) {
          throw new Error("Oversized S3 session body");
        }

        hash.update(chunk);
        // eslint-disable-next-line no-await-in-loop -- sequential writes preserve JSONL order
        await handle.writeFile(chunk);
      }

      if (count !== snapshot.bytes || hash.digest("hex") !== snapshot.sha256) {
        throw new Error("S3 session integrity mismatch");
      }

      await checkFileMetadata(handle, threadId);
      await handle.close();
      await rename(temporary, destination);
    } catch (error) {
      await handle.close().catch(() => {});
      await rm(temporary, { force: true });
      throw error;
    }

    return destination;
  }
}

async function checkFileMetadata(handle: FileHandle, threadId: string): Promise<void> {
  const prefix = Buffer.alloc(METADATA_BYTES + 1);
  const { bytesRead } = await handle.read(prefix, 0, prefix.length, 0);
  checkMetadata(prefix.subarray(0, bytesRead), threadId);
}
