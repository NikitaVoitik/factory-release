import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { S3Client } from "@aws-sdk/client-s3";
import { afterEach, expect, it, vi } from "vitest";
import * as v from "valibot";
import type { QaWorkerProcessInput } from "../dispatcher/local-qa-process-launcher.ts";
import { finalizeQaArtifacts, parseQaArtifactManifest } from "./qa-artifacts.ts";
import { parseQaReport, parseQaS3ManifestRef, type QaAgentReport } from "./qa-report.ts";
import { S3QaEvidenceVerifier } from "./qa-evidence-verifier.ts";
import { runQaWorker } from "./qa-worker.ts";

const directories: string[] = [];

const servers: Array<ReturnType<typeof createServer>> = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(
    servers.splice(0).map((server) => new Promise<void>((done) => server.close(() => done()))),
  );
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

/* eslint-disable vitest/no-conditional-expect -- each scenario checks its distinct upload or callback outcome against the same fake-S3 boundary */
it.each([
  "success",
  "corrupt",
  "corrupt-html",
  "lost-response",
  "callback-unavailable",
  "finalization-failure",
  "empty-har",
  "truncated-har",
  "invalid-har-schema",
] as const)("publishes QA evidence at the worker boundary: %s", async (scenario) => {
  const directory = await mkdtemp(join(tmpdir(), "qa-evidence-"));
  directories.push(directory);
  await writeFile(join(directory, "evidence.txt"), "safe evidence\n");
  await mkdir(join(directory, "screenshots"));
  await mkdir(join(directory, "video"));
  await writeFile(join(directory, "screenshots", "browser.png"), "offline screenshot");

  const video =
    scenario === "success" ? Buffer.alloc(33 * 1024 * 1024, 7) : Buffer.from("offline video");

  await writeFile(join(directory, "video", "browser.webm"), video);
  const damagedHar = ["empty-har", "truncated-har", "invalid-har-schema"].includes(scenario);

  if (damagedHar) {
    await mkdir(join(directory, "internal"));
    await writeFile(
      join(directory, "internal", "network.har"),
      scenario === "empty-har"
        ? ""
        : scenario === "truncated-har"
          ? '{"log":{"entries":[{"request":{"authorization":"private-har-value"}}'
          : '{"log":{"entries":"private-har-value"}}',
    );
  }

  const objects = new Map<string, Buffer>();
  const contentTypes = new Map<string, string | undefined>();
  const operations: string[] = [];

  const server = createServer((request, response) => {
    void (async () => {
      const key = decodeURIComponent((request.url ?? "").split("?")[0] ?? "");

      if (request.method === "PUT") {
        const chunks: Buffer[] = [];

        for await (const chunk of request) {
          if (!Buffer.isBuffer(chunk)) {
            throw new Error("Expected binary S3 fixture request");
          }

          chunks.push(chunk);
        }

        const data = Buffer.concat(chunks);
        operations.push(`PUT ${key}`);

        if (request.headers["if-none-match"] !== "*" || objects.has(key)) {
          response.writeHead(412).end();

          return;
        }

        objects.set(
          key,
          (scenario === "corrupt" && key.endsWith("/evidence.txt")) ||
            (scenario === "corrupt-html" && key.endsWith("/report.html"))
            ? Buffer.from("bad")
            : data,
        );
        contentTypes.set(key, request.headers["content-type"]);

        if (scenario === "lost-response" && key.endsWith("/evidence.txt")) {
          request.socket.destroy();

          return;
        }

        response.writeHead(200, { "content-type": "application/xml", etag: '"fake"' }).end();
      } else if (request.method === "GET") {
        operations.push(`GET ${key}`);
        const data = objects.get(key);

        if (!data) {
          response.writeHead(404).end("<Error><Code>NoSuchKey</Code></Error>");

          return;
        }

        response.writeHead(200, { "content-length": data.length }).end(data);
      } else {
        response.writeHead(405).end();
      }
    })().catch(() => response.writeHead(500).end());
  });

  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();

  if (!address || !(address instanceof Object)) {
    throw new Error("Missing fake S3 address");
  }

  vi.stubEnv("FACTORY_QA_EVIDENCE_MODE", "s3");
  vi.stubEnv("FACTORY_QA_EVIDENCE_BUCKET", "private-evidence");
  vi.stubEnv("FACTORY_QA_EVIDENCE_REGION", "us-east-1");
  vi.stubEnv("AWS_ENDPOINT_URL_S3", `http://127.0.0.1:${address.port}`);
  vi.stubEnv("AWS_ACCESS_KEY_ID", "offline-access-key");
  vi.stubEnv("AWS_SECRET_ACCESS_KEY", "offline-secret-key");
  vi.stubEnv("AWS_EC2_METADATA_DISABLED", "true");
  let callback: unknown;
  const productOutcome = scenario === "empty-har" ? "passed" : "failed";

  const checks: QaAgentReport["checks"] = [
    {
      checkId: "undo",
      name: "Keyboard undo",
      status: productOutcome,
      expected: "Restore group size",
      observed:
        productOutcome === "passed" ? "Group size was restored" : "Group size was not restored",
      evidence: ["video/browser.webm"],
      startedAt: "2026-04-20T10:00:00Z",
      completedAt: "2026-04-20T10:01:00Z",
    },
  ];

  const run = runQaWorker(workerInput(directory), {
    agent: {
      run: async () => ({
        outcome: productOutcome,
        summary: productOutcome === "passed" ? "Keyboard undo passed." : "Keyboard undo failed.",
        blockingReason: null,
        checks,
        repositories: [],
      }),
    },
    quiesce: async () => {
      operations.push("quiesce");
    },
    finalizeArtifacts:
      scenario === "finalization-failure"
        ? async () => {
            throw new Error("Evidence exceeds package bounds");
          }
        : finalizeQaArtifacts,
    fetch: vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
      operations.push("callback");
      callback = JSON.parse(v.parse(v.string(), init?.body));

      return new Response(null, { status: scenario === "callback-unavailable" ? 503 : 200 });
    }),
  });

  if (scenario === "success") {
    await run;
    const report = parseQaReport(JSON.stringify(callback));
    expect(report.outcome).toBe("failed");
    expect(report.checks).toEqual(checks);
    expect(report.evidencePackage.status).toBe("complete");

    if (!("manifestRef" in report.evidencePackage)) {
      throw new Error("Missing remote manifest");
    }

    expect(report.evidencePackage).not.toHaveProperty("directory");
    const { bucket, key, sha256 } = report.evidencePackage.manifestRef;
    expect(bucket).toBe("private-evidence");
    expect(key).toMatch(/^qa\/task-1\/attempt-1\/[0-9a-f]{64}-[0-9a-f-]+\/manifest\.json$/);
    const bytes = objects.get(`/private-evidence/${key}`);

    if (!bytes) {
      throw new Error("Missing published QA manifest");
    }

    expect(createHash("sha256").update(bytes).digest("hex")).toBe(sha256);
    expect(
      parseQaArtifactManifest(bytes.toString("utf8")).artifacts.some(
        (artifact) => artifact.path === "evidence.txt",
      ),
    ).toBe(true);
    const packaged = parseQaArtifactManifest(bytes.toString("utf8"));

    const uploadedVideo = objects.get(
      `/private-evidence/${key.replace("manifest.json", "video/browser.webm")}`,
    );

    expect(uploadedVideo?.length).toBe(video.length);
    expect(
      createHash("sha256")
        .update(uploadedVideo ?? Buffer.alloc(0))
        .digest("hex"),
    ).toBe(createHash("sha256").update(video).digest("hex"));

    for (const name of ["report.json", "report.md", "report.html"] as const) {
      const file = objects.get(`/private-evidence/${key.replace("manifest.json", name)}`);

      if (!file) {
        throw new Error(`Missing published QA report file ${name}`);
      }

      expect(packaged.reportFiles[name]).toEqual({
        bytes: file.length,
        sha256: createHash("sha256").update(file).digest("hex"),
      });
    }

    expect(report.evidencePackage.manifestRef.reportFile).toBe("report.html");
    expect(
      contentTypes.get(`/private-evidence/${key.replace("manifest.json", "report.html")}`),
    ).toBe("text/html; charset=utf-8");
    expect(
      contentTypes.get(
        `/private-evidence/${key.replace("manifest.json", "screenshots/browser.png")}`,
      ),
    ).toBe("image/png");
    expect(
      contentTypes.get(`/private-evidence/${key.replace("manifest.json", "video/browser.webm")}`),
    ).toBe("video/webm");

    expect(operations.at(-1)).toBe("callback");
    expect(operations.indexOf(`PUT /private-evidence/${key}`)).toBeGreaterThan(
      operations.indexOf(`GET /private-evidence/${key.replace("manifest.json", "evidence.txt")}`),
    );
    expect(operations.indexOf(`GET /private-evidence/${key}`)).toBeGreaterThan(
      operations.indexOf(`PUT /private-evidence/${key}`),
    );
  } else if (damagedHar) {
    // A damaged browser capture must not destroy the other evidence or quarantine
    // the worker. The actual finalizer/uploader must publish a verified, incomplete
    // package without raw HAR content, preserving the product observations.
    await run;
    const report = parseQaReport(JSON.stringify(callback));
    expect(report.outcome).toBe(scenario === "empty-har" ? "blocked" : "failed");
    expect(report.checks).toEqual(scenario === "empty-har" ? [] : checks);
    expect(report.evidencePackage.status).toBe("incomplete");
    expect(report.evidencePackage.warnings).toEqual([
      "Browser network capture was empty or invalid; network request metadata is unavailable.",
    ]);

    if (!("manifestRef" in report.evidencePackage)) {
      throw new Error("Missing remote manifest for retained evidence");
    }

    const { key, sha256 } = report.evidencePackage.manifestRef;
    const bytes = objects.get(`/private-evidence/${key}`);
    expect(bytes).toBeDefined();
    expect(hash(bytes ?? Buffer.alloc(0))).toBe(sha256);
    const manifest = parseQaArtifactManifest((bytes ?? Buffer.alloc(0)).toString("utf8"));
    expect(manifest.artifacts.map((artifact) => artifact.path)).toEqual(
      expect.arrayContaining(["screenshots/browser.png", "video/browser.webm"]),
    );
    expect([...objects.keys()].some((path) => path.endsWith("network.har"))).toBe(false);
    expect(
      objects.get(`/private-evidence/${key.replace("manifest.json", "report.html")}`),
    ).toBeDefined();

    const savedReport = v.parse(
      v.object({ checks: v.array(v.object({ checkId: v.string(), status: v.string() })) }),
      JSON.parse(
        objects
          .get(`/private-evidence/${key.replace("manifest.json", "report.json")}`)
          ?.toString() ?? "null",
      ),
    );

    expect(savedReport.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ checkId: "undo", status: productOutcome }),
      ]),
    );
    expect(operations.at(-1)).toBe("callback");

    const client = new S3Client({ region: "us-east-1", forcePathStyle: true, maxAttempts: 1 });

    try {
      expect(
        await new S3QaEvidenceVerifier("private-evidence", client).verify(
          "task-1",
          "attempt-1",
          report,
        ),
      ).toBe(true);
    } finally {
      client.destroy();
    }

    expect(Buffer.concat([...objects.values()]).toString()).not.toContain("private-har-value");
  } else if (scenario === "callback-unavailable") {
    await expect(run).rejects.toThrow("Coordinator rejected");
  } else {
    await expect(run).rejects.toThrow("QA evidence");
    const report = parseQaReport(JSON.stringify(callback));
    expect(report.outcome).toBe("blocked");
    expect(report.checks).toEqual(checks);
    expect(report.summary).toContain("Keyboard undo failed.");
    expect(report.evidencePackage.status).toBe("unavailable");
    expect(report.evidencePackage).not.toHaveProperty("manifestRef");
    expect(operations.some((operation) => operation.endsWith("/manifest.json"))).toBe(false);
    expect(report.blockingReason).toBe(
      scenario === "finalization-failure"
        ? "QA evidence finalization failed (unexpected_error)."
        : scenario === "lost-response"
          ? "QA evidence upload failed (ECONNRESET)."
          : "QA evidence upload failed (unexpected_error).",
    );
    expect(JSON.stringify(callback)).not.toContain("Evidence exceeds package bounds");
  }
});
/* eslint-enable vitest/no-conditional-expect */

const hash = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");

const validReceipt = JSON.stringify({
  startedAt: "2026-04-20T10:00:10Z",
  finishedAt: "2026-04-20T10:00:20Z",
});

it.each([
  { name: "valid ordered timestamps", body: validReceipt + "\n", valid: true },
  { name: "malformed JSON", body: "not JSON, not a request receipt\n", valid: false },
  { name: "missing finish", body: '{"startedAt":"2026-04-20T10:00:10Z"}\n', valid: false },
  {
    name: "invalid timestamps",
    body: '{"startedAt":"invalid","finishedAt":"invalid"}\n',
    valid: false,
  },
  {
    name: "reversed timestamps",
    body: '{"startedAt":"2026-04-20T10:00:20Z","finishedAt":"2026-04-20T10:00:10Z"}\n',
    valid: false,
  },
  {
    name: "stale receipt",
    body: '{"startedAt":"2026-04-20T09:59:59Z","finishedAt":"2026-04-20T10:00:10Z"}\n',
    valid: false,
  },
  {
    name: "future receipt",
    body: '{"startedAt":"2026-04-20T10:00:10Z","finishedAt":"2026-04-20T10:01:01Z"}\n',
    valid: false,
  },
  {
    name: "valid receipt followed by malformed line",
    body: validReceipt + "\nnot JSON\n",
    valid: false,
  },
  { name: "unrelated derived file", body: validReceipt + "\n", valid: false, unrelated: true },
] as const)(
  "independently verifies hash-valid HTTP receipt content over S3: $name",
  async (scenario) => {
    const body = Buffer.from(scenario.body);

    const path = `diagnostics/backend-network-check-${createHash("sha256")
      .update("unrelated" in scenario ? "other" : "http")
      .digest("hex")}.jsonl`;

    const check = {
      checkId: "http",
      name: "Backend check",
      method: "http",
      status: "passed",
      expected: "Request succeeds",
      observed: "Request succeeded",
      evidence: [],
      startedAt: "2026-04-20T10:00:00Z",
      completedAt: "2026-04-20T10:01:00Z",
    };

    const evidence = { status: "complete", warnings: [] };
    const verdict = { outcome: "passed", summary: "QA passed.", blockingReason: null };
    const { evidence: _paths, ...packagedCheck } = check;

    const json = Buffer.from(
      JSON.stringify({
        schemaVersion: 1,
        task: { id: "task-1" },
        attempt: { id: "attempt-1" },
        verdict,
        repositories: [],
        checks: [{ ...packagedCheck, evidenceIds: ["network-001"] }],
        evidence,
      }),
    );

    const markdown = Buffer.from("QA passed.");

    const manifest = Buffer.from(
      JSON.stringify({
        schemaVersion: 1,
        taskId: "task-1",
        attemptId: "attempt-1",
        generatedAt: check.completedAt,
        artifacts: [
          {
            id: "network-001",
            kind: "network",
            path,
            bytes: body.length,
            sha256: hash(body),
            createdAt: check.completedAt,
            capturedAt: [check.completedAt],
          },
        ],
        reportFiles: {
          "report.json": { bytes: json.length, sha256: hash(json) },
          "report.md": { bytes: markdown.length, sha256: hash(markdown) },
        },
      }),
    );

    const prefix = `qa/task-1/attempt-1/${hash(manifest)}-11111111-1111-4111-8111-111111111111/`;

    const objects = new Map([
      [`/private-evidence/${prefix}manifest.json`, manifest],
      [`/private-evidence/${prefix}report.json`, json],
      [`/private-evidence/${prefix}report.md`, markdown],
      [`/private-evidence/${prefix}${path}`, body],
    ]);

    const server = createServer((request, response) => {
      const data = objects.get(decodeURIComponent((request.url ?? "").split("?")[0] ?? ""));

      if (request.method !== "GET" || !data) {
        response.writeHead(404).end();

        return;
      }

      response.writeHead(200, { "content-length": data.length }).end(data);
    });

    servers.push(server);
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const address = server.address();

    if (!address || !(address instanceof Object)) {
      throw new Error("Missing fake S3 address");
    }

    const client = new S3Client({
      region: "us-east-1",
      endpoint: `http://127.0.0.1:${address.port}`,
      forcePathStyle: true,
      credentials: { accessKeyId: "offline-access-key", secretAccessKey: "offline-secret-key" },
    });

    try {
      const report = parseQaReport(
        JSON.stringify({
          ...verdict,
          repositories: [],
          checks: [check],
          evidencePackage: {
            ...evidence,
            manifestRef: {
              bucket: "private-evidence",
              key: `${prefix}manifest.json`,
              sha256: hash(manifest),
            },
          },
        }),
      );

      expect(
        await new S3QaEvidenceVerifier("private-evidence", client).verify(
          "task-1",
          "attempt-1",
          report,
        ),
      ).toBe(scenario.valid);
    } finally {
      client.destroy();
    }
  },
);

it("retains local evidence delivery by default", async () => {
  const directory = await mkdtemp(join(tmpdir(), "qa-local-"));
  directories.push(directory);
  let callback: unknown;
  await runQaWorker(workerInput(directory), {
    agent: {
      run: async () => ({
        outcome: "blocked",
        summary: "QA blocked.",
        blockingReason: "QA blocked.",
        checks: [],
        repositories: [],
      }),
    },
    quiesce: async () => undefined,
    finalizeArtifacts: finalizeQaArtifacts,
    fetch: vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
      callback = JSON.parse(v.parse(v.string(), init?.body));

      return new Response(null, { status: 200 });
    }),
  });
  expect(parseQaReport(JSON.stringify(callback)).evidencePackage).toMatchObject({ directory });
});

it("validates manifest identities, unique canonical paths and legacy HTML compatibility", () => {
  const valid = {
    bucket: "private-evidence",
    key:
      "qa/task-1/attempt-1/" +
      "a".repeat(64) +
      "-11111111-1111-4111-8111-111111111111/manifest.json",
    sha256: "a".repeat(64),
  };

  expect(() => parseQaS3ManifestRef({ ...valid, key: "foreign/manifest.json" })).toThrow(
    "Invalid format",
  );
  expect(() =>
    parseQaS3ManifestRef({ ...valid, key: valid.key.replace("attempt-1", "../other") }),
  ).toThrow("Invalid format");

  const artifact = {
    id: "other-001",
    kind: "other",
    path: "evidence.txt",
    bytes: 4,
    sha256: "b".repeat(64),
    createdAt: "2026-04-20T10:00:00Z",
    capturedAt: [],
  };

  const manifest = {
    schemaVersion: 1,
    taskId: "task-1",
    attemptId: "attempt-1",
    generatedAt: "2026-04-20T10:00:00Z",
    artifacts: [artifact, artifact],
    reportFiles: {
      "report.json": { bytes: 2, sha256: "a".repeat(64) },
      "report.md": { bytes: 2, sha256: "b".repeat(64) },
    },
  };

  expect(() => parseQaArtifactManifest(JSON.stringify(manifest))).toThrow(
    "Manifest paths, IDs and total size",
  );
  expect(() =>
    parseQaArtifactManifest(
      JSON.stringify({ ...manifest, artifacts: [{ ...artifact, path: "../secret" }] }),
    ),
  ).toThrow("Artifact paths must be canonical");

  // HTML was a legal ordinary artifact before the viewer existed. Adding the
  // report format must not invalidate those immutable accepted manifests.
  const legacyHtmlArtifact = {
    ...manifest,
    artifacts: [{ ...artifact, path: "report.html" }],
  };

  expect(parseQaArtifactManifest(JSON.stringify(legacyHtmlArtifact)).artifacts[0]?.path).toBe(
    "report.html",
  );
  expect(() =>
    parseQaArtifactManifest(
      JSON.stringify({
        ...legacyHtmlArtifact,
        reportFiles: {
          ...legacyHtmlArtifact.reportFiles,
          "report.html": { bytes: 2, sha256: "a".repeat(64) },
        },
      }),
    ),
  ).toThrow("Manifest paths, IDs and total size");
});

function workerInput(artifactDirectory: string): QaWorkerProcessInput {
  return {
    artifactDirectory,
    authorization: { bearerToken: "offline-worker-token" },
    runtimeSelection: { client: "local", backend: "staging" },
    request: {
      attemptId: "attempt-1",
      claim: {
        id: "queue-1",
        taskId: "task-1",
        workType: "qa",
        status: "claimed",
        claimId: "claim-1",
        createdAt: "2026-04-20T10:00:00Z",
        claimedAt: "2026-04-20T10:00:00Z",
        consumedAt: null,
        taskVersion: 1,
      },
      task: {
        id: "task-1",
        source: "notion",
        sourceId: "page-1",
        externalId: "TASK-1",
        title: "Task",
        summary: "Summary",
        description: "Description",
        complexity: "S",
        taskTypes: ["Bug"],
        pullRequests: [],
        state: "qa_queued",
        version: 1,
        queueEntry: { id: "queue-1", workType: "qa" },
        activeAttempt: null,
        createdAt: "2026-04-20T10:00:00Z",
        updatedAt: "2026-04-20T10:00:00Z",
      },
    },
    resultUrls: {
      passed: "http://coordinator.test/passed",
      failed: "http://coordinator.test/failed",
      blocked: "http://coordinator.test/blocked",
    },
  };
}
