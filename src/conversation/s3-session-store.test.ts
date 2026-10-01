import { S3Client } from "@aws-sdk/client-s3";
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { S3SessionStore, type StoredSessionFile } from "./s3-session-store.ts";

const conversationId = "74e7600d-40c0-4c87-a019-513081148aa3";

const threadId = "db060949-3bfd-4e77-a606-68b06a34d0a2";

const otherThreadId = "4789fb58-3e04-443e-830c-c59dc329f2e8";

const relativePath = `sessions/2026/03/18/rollout-2026-03-18T10-20-30-${threadId}.jsonl`;

const bytes = Buffer.from(
  `{"type":"session_meta","payload":{"id":"${threadId}"}}\n{"type":"event_msg","payload":{"text":"hello"}}\n`,
);

describe("S3SessionStore at the Codex filesystem and S3 HTTP boundary", () => {
  let directory: string;
  let server: Server;
  let client: S3Client;
  let store: S3SessionStore;
  let sourcePath: string;
  let destination: string;
  const objects = new Map<string, Buffer>();
  const uploads: Array<{ key: string; ifNoneMatch: string | undefined }> = [];

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "factory-s3-session-"));
    sourcePath = join(directory, "origin", relativePath);
    destination = join(directory, "restored");
    await mkdir(dirname(sourcePath), { recursive: true });
    await mkdir(destination);
    await writeFile(sourcePath, bytes);
    objects.clear();
    uploads.length = 0;
    server = createServer((request, response) => {
      void (async () => {
        const key = decodeURIComponent(request.url?.split("?")[0] ?? "");

        if (request.method === "PUT") {
          uploads.push({ key, ifNoneMatch: request.headers["if-none-match"] });
          const chunks: Buffer[] = [];

          for await (const chunk of request) {
            if (!Buffer.isBuffer(chunk)) {
              throw new Error("Unexpected HTTP chunk");
            }

            chunks.push(chunk);
          }

          if (request.headers["if-none-match"] === "*" && objects.has(key)) {
            response
              .writeHead(412, { "Content-Type": "application/xml" })
              .end(
                "<Error><Code>PreconditionFailed</Code><Message>Object exists</Message></Error>",
              );

            return;
          }

          objects.set(key, Buffer.concat(chunks));
          response.writeHead(200, { ETag: '"synthetic-etag"' }).end();
        } else if (request.method === "GET") {
          const body = objects.get(key);

          if (!body) {
            response.writeHead(404).end();

            return;
          }

          response.writeHead(200, { "Content-Length": body.length }).end(body);
        } else {
          response.writeHead(405).end();
        }
      })().catch(() => response.destroy());
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();

    // Node's address() contract returns a string for pipe sockets, but this test binds TCP.
    // eslint-disable-next-line anti-slop/no-runtime-typeof
    if (!address || typeof address === "string") {
      throw new Error("Missing HTTP address");
    }

    client = new S3Client({
      region: "us-east-2",
      endpoint: `http://127.0.0.1:${address.port}`,
      forcePathStyle: true,
      credentials: { accessKeyId: "test-only", secretAccessKey: "test-only" },
      maxAttempts: 1,
    });
    store = new S3SessionStore("example-factory-sessions", "us-east-2", client);
  });

  afterEach(async () => {
    client.destroy();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await rm(directory, { recursive: true, force: true });
  });

  // Two uploads and a restore transfer over 195 MiB. This is a bulk-I/O
  // correctness regression, not a five-second throughput requirement.
  it("transfers actual JSONL bytes to an immutable key and restores private bytes", async () => {
    const largeSession = Buffer.concat([bytes, Buffer.alloc(65 * 1024 * 1024, 32)]);
    await writeFile(sourcePath, largeSession);
    const snapshot = await store.upload(conversationId, threadId, 2, sourcePath);
    const key = `/example-factory-sessions/${snapshot.key}`;
    expect(snapshot.key).toMatch(
      new RegExp(`^sessions/${conversationId}/v2/${threadId}-[0-9a-f-]{36}\\.jsonl$`, "u"),
    );
    expect(uploads).toEqual([{ key, ifNoneMatch: "*" }]);
    expect(objects.get(key)?.length).toBe(largeSession.length);
    expect(snapshot).toEqual({
      key: snapshot.key,
      relativePath,
      sha256: createHash("sha256").update(largeSession).digest("hex"),
      bytes: largeSession.length,
    });
    const restored = await store.restore(snapshot, threadId, destination);
    expect(restored).toBe(join(destination, relativePath));
    expect(
      createHash("sha256")
        .update(await readFile(restored))
        .digest("hex"),
    ).toBe(snapshot.sha256);
    expect((await stat(restored)).mode & 0o777).toBe(0o600);
    const followingAttempt = await store.upload(conversationId, threadId, 2, sourcePath);
    expect(followingAttempt.key).not.toBe(snapshot.key);
    expect(uploads[1]?.ifNoneMatch).toBe("*");
    expect(objects.get(key)?.length).toBe(largeSession.length);
  }, 30_000);

  it("rejects invalid source identity, unrelated files, symlinks, and non-files before upload", async () => {
    const link = join(dirname(sourcePath), `rollout-2026-03-18T10-20-30-${otherThreadId}.jsonl`);
    await symlink(sourcePath, link);

    const wrongMetadata = join(
      dirname(sourcePath),
      `rollout-2026-03-18T10-20-31-${otherThreadId}.jsonl`,
    );

    await writeFile(wrongMetadata, bytes);

    const invalidSources = [
      sourcePath.replace(threadId, otherThreadId),
      link,
      wrongMetadata,
      join(directory, "origin", ".env"),
      dirname(sourcePath),
    ];

    await Promise.all(
      invalidSources.map((path) =>
        expect(store.upload(conversationId, otherThreadId, 0, path)).rejects.toThrow(
          /session|Codex|ELOOP/i,
        ),
      ),
    );

    await expect(store.upload("../bad", threadId, 0, sourcePath)).rejects.toThrow(
      "Invalid session UUID",
    );
    await expect(store.upload(conversationId, threadId, -1, sourcePath)).rejects.toThrow(
      "Invalid generation",
    );
    expect(uploads).toEqual([]);
  });

  it("refuses corrupt or forged restore manifests without leaving files", async () => {
    const snapshot = await store.upload(conversationId, threadId, 0, sourcePath);
    const key = `/example-factory-sessions/${snapshot.key}`;
    objects.set(key, Buffer.from("altered"));
    await expect(store.restore(snapshot, threadId, destination)).rejects.toThrow(
      /length|integrity/,
    );
    objects.set(key, bytes);

    await Promise.all(
      [
        { ...snapshot, key: "../auth.json" },
        { ...snapshot, relativePath: "sessions/2026/03/18/../../auth.json" },
        { ...snapshot, relativePath: ".env" },
        { ...snapshot, bytes: snapshot.bytes - 1 },
        { ...snapshot, sha256: "0".repeat(64) },
      ].map((invalid: StoredSessionFile) =>
        expect(store.restore(invalid, threadId, destination)).rejects.toThrow(
          /Invalid|integrity|rollout/,
        ),
      ),
    );

    await expect(store.restore(snapshot, otherThreadId, destination)).rejects.toThrow(
      "Invalid session key",
    );
    await expect(stat(join(destination, relativePath))).rejects.toThrow("ENOENT");
  });

  it("rejects symlinked destination directories rather than writing outside Codex home", async () => {
    const snapshot = await store.upload(conversationId, threadId, 0, sourcePath);
    await symlink(join(directory, "origin", "sessions"), join(destination, "sessions"));
    await expect(store.restore(snapshot, threadId, destination)).rejects.toThrow(
      "Unsafe session directory",
    );
  });
});
