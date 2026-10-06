import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import * as v from "valibot";
import { withInvocationDiagnostics } from "./invocation-diagnostic-storage.ts";
import { MAX_INVOCATION_STREAM_BYTES } from "./agent-invocation-diagnostics.ts";

const directories: string[] = [];

const servers: Array<ReturnType<typeof createServer>> = [];

async function privateBundle(prefix: string): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  directories.push(root);
  const directory = join(root, "bundle");
  await mkdir(directory, { mode: 0o700 });

  return directory;
}

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(
    servers.splice(0).map((server) => new Promise<void>((done) => server.close(() => done()))),
  );
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

const invocationId = "a81cd3e6-53ec-40eb-8376-e14a55019b0a";

const summary = {
  version: 1,
  invocationId,
  identity: { kind: "qa", attemptId: "a41c8fda-17df-4c25-8f20-6d208129220f" },
  startedAt: "2026-10-06T10:00:00.000Z",
  finishedAt: "2026-10-06T10:00:01.000Z",
  durationMs: 1000,
  exitCode: 2,
  signal: null,
  spawnError: null,
  stdinError: false,
  timedOut: false,
  interrupted: false,
  stdout: { file: "stdout.log", bytes: 17, storedBytes: 17, truncated: false },
  stderr: { file: "stderr.log", bytes: 20, storedBytes: 20, truncated: false },
  finalReply: "missing",
  diagnosticStatus: "complete",
};

// Storage owns private admission, immutable upload/readback, and preservation of
// the caller's result. Process capture/redaction is exercised by the runner tests.
/* eslint-disable vitest/no-conditional-expect -- each transport failure has a different observable write/readback outcome */
it.each([
  "success",
  "public",
  "unencrypted",
  "lost-put-response",
  "corrupt-readback",
  "symlink",
  "oversized",
  "missing",
  "disabled",
] as const)(
  "publishes private diagnostics without masking an invocation failure: %s",
  async (scenario) => {
    const directory = await privateBundle("invocation-storage-");
    const referencePath = join(directory, "public-summary.json");
    await writeFile(join(directory, "summary.json"), JSON.stringify(summary), { mode: 0o600 });
    await writeFile(join(directory, "stdout.log"), "internal tool log", { mode: 0o600 });
    await writeFile(join(directory, "stderr.log"), "internal failure log", { mode: 0o600 });

    if (scenario === "symlink") {
      await rm(join(directory, "stdout.log"));
      await writeFile(join(directory, "private-source"), "must not upload", { mode: 0o600 });
      await symlink(join(directory, "private-source"), join(directory, "stdout.log"));
    }

    if (scenario === "oversized") {
      await writeFile(
        join(directory, "stderr.log"),
        Buffer.alloc(MAX_INVOCATION_STREAM_BYTES + 1, 65),
      );
    }

    if (scenario === "missing") {
      await rm(join(directory, "summary.json"));
    }

    const operations: string[] = [];
    const objects = new Map<string, Buffer>();

    const server = createServer((request, response) => {
      void (async () => {
        const url = new URL(request.url ?? "/", "http://fixture");
        operations.push(`${request.method} ${url.pathname}${url.search}`);

        if (url.searchParams.has("publicAccessBlock")) {
          response.end(
            `<PublicAccessBlockConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><BlockPublicAcls>true</BlockPublicAcls><IgnorePublicAcls>true</IgnorePublicAcls><BlockPublicPolicy>${scenario !== "public"}</BlockPublicPolicy><RestrictPublicBuckets>true</RestrictPublicBuckets></PublicAccessBlockConfiguration>`,
          );
        } else if (url.searchParams.has("encryption")) {
          response.end(
            scenario === "unencrypted"
              ? "<ServerSideEncryptionConfiguration/>"
              : '<ServerSideEncryptionConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Rule><ApplyServerSideEncryptionByDefault><SSEAlgorithm>AES256</SSEAlgorithm></ApplyServerSideEncryptionByDefault></Rule></ServerSideEncryptionConfiguration>',
          );
        } else if (request.method === "PUT") {
          const chunks: Buffer[] = [];

          for await (const chunk of request) {
            if (!Buffer.isBuffer(chunk)) {
              throw new Error("Invalid fixture request");
            }

            chunks.push(chunk);
          }

          expect(request.headers["if-none-match"]).toBe("*");
          expect(request.headers["x-amz-server-side-encryption"]).toBe("AES256");
          objects.set(url.pathname, Buffer.concat(chunks));

          if (scenario === "lost-put-response") {
            request.socket.destroy();

            return;
          }

          response.writeHead(200, { etag: '"fixture"' }).end();
        } else if (request.method === "GET") {
          const body =
            scenario === "corrupt-readback" ? Buffer.from("corrupt") : objects.get(url.pathname);

          response.writeHead(body ? 200 : 404).end(body);
        } else {
          response.writeHead(405).end();
        }
      })().catch(() => response.writeHead(500).end());
    });

    servers.push(server);
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const address = server.address();

    if (!address || !(address instanceof Object)) {
      throw new Error("Missing fixture address");
    }

    vi.stubEnv("AWS_ENDPOINT_URL_S3", `http://127.0.0.1:${address.port}`);
    vi.stubEnv("AWS_ACCESS_KEY_ID", "synthetic-access");
    vi.stubEnv("AWS_SECRET_ACCESS_KEY", "synthetic-secret");
    vi.stubEnv("AWS_EC2_METADATA_DISABLED", "true");

    const failure = new Error("Original invocation failure");
    await expect(
      withInvocationDiagnostics(
        { directory, identity: { kind: "qa", attemptId: summary.identity.attemptId } },
        scenario === "disabled"
          ? {}
          : {
              FACTORY_AGENT_SESSION_BUCKET: "private-sessions",
              FACTORY_AGENT_SESSION_REGION: "us-east-2",
              FACTORY_QA_EVIDENCE_BUCKET: "public-evidence",
            },
        async () => {
          throw failure;
        },
        referencePath,
      ),
    ).rejects.toBe(failure);

    const reference = v.parse(
      v.object({
        status: v.picklist(["uploaded", "disabled", "unavailable"]),
        summary: v.optional(v.unknown()),
        reference: v.optional(v.object({ key: v.string() })),
      }),
      JSON.parse(await readFile(referencePath, "utf8")),
    );

    const puts = operations.filter((operation) => operation.startsWith("PUT"));
    expect(operations.some((operation) => operation.includes("public-evidence"))).toBe(false);
    expect(puts.length).toBe(
      ["success", "lost-put-response", "corrupt-readback"].includes(scenario) ? 1 : 0,
    );
    expect(reference.status).toBe(
      scenario === "success" ? "uploaded" : scenario === "disabled" ? "disabled" : "unavailable",
    );
    expect(reference).not.toHaveProperty("stdout");
    expect(reference).not.toHaveProperty("stderr");

    if (scenario === "success") {
      expect(reference.summary).toEqual(summary);
      expect(reference.reference?.key).toBe(`agent-invocations/${invocationId}.json`);
      const body = objects.get(`/private-sessions/agent-invocations/${invocationId}.json`);
      expect(body?.toString()).toContain("internal failure log");
    }

    expect(puts.length).toBeLessThanOrEqual(1);
  },
);

it("does not change a successful invocation when diagnostic publication is disabled", async () => {
  const directory = await privateBundle("invocation-disabled-");
  await expect(
    withInvocationDiagnostics({ directory, identity: { kind: "selection" } }, {}, async () => true),
  ).resolves.toBe(true);
});

it("a replaced FIFO cannot hang finalization or hide the original child result", async () => {
  const directory = await privateBundle("invocation-fifo-");
  await promisify(execFile)("mkfifo", [join(directory, "summary.json")]);

  const run = promisify(execFile)(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { withInvocationDiagnostics } from ${JSON.stringify(new URL("./invocation-diagnostic-storage.ts", import.meta.url).href)};
const result = await withInvocationDiagnostics(
  {directory:${JSON.stringify(directory)},identity:{kind:"selection"}},
  {FACTORY_AGENT_SESSION_BUCKET:"fixture-private",FACTORY_AGENT_SESSION_REGION:"us-east-2"},
  async(context)=>{if(!context) throw new Error("Fixture must reach publication"); return false;});
if (result !== false) process.exitCode=2;`,
    ],
    { timeout: 2000, env: { ...process.env, NODE_OPTIONS: "" } },
  );

  await expect(run).resolves.toMatchObject({ stdout: "", stderr: "" });
}, 5000);
