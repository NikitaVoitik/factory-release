import { createHash } from "node:crypto";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createServer as createHttpServer } from "node:http";
import { request as httpsRequest } from "node:https";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, test } from "@playwright/test";
import { digestAttemptCredential } from "../../src/attempt-credential.ts";
import { openFactoryDatabase } from "../../src/persistence/database.ts";
import { TaskStore } from "../../src/persistence/task-store.ts";
import type { QaReport } from "../../src/worker/qa-report.ts";

const exec = promisify(execFile);

const coordinatorMain = fileURLToPath(new URL("../../src/api/main.ts", import.meta.url));

const bucket = "synthetic-private-qa-evidence";

const taskId = "task-qa-evidence";

const attemptId = "attempt-qa-evidence";

const token = "synthetic-qa-attempt-token";

interface EvidenceReceipt {
  readonly attemptId: string;
  statuses: number[];
  readonly objectReads: string[];
  persisted?: boolean;
  replayed?: boolean;
}

// A remote QA result is not a passed task merely because its JSON says so.
// Missing manifests, corrupt objects and stale references must not commit the
// result; a verified result must survive worker stop and a lost HTTP response.
test("worker HTTPS accepts remote QA only after independent evidence verification", async ({
  request: _request,
}, testInfo) => {
  const root = await mkdtemp(join(tmpdir(), "factory-qa-remote-evidence-"));
  const certificatePath = join(root, "worker.crt");
  const keyPath = join(root, "worker.key");
  const database = openFactoryDatabase(join(root, "factory.sqlite"));
  const store = new TaskStore(database, idSequence(["task-qa-evidence", "queue-qa-evidence"]));
  const receipt: EvidenceReceipt = { attemptId, statuses: [], objectReads: [] };
  const objects = new Map<string, Buffer>();
  let unavailable = false;

  const s3 = createHttpServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://s3.local").pathname;
    receipt.objectReads.push(path);
    const object = objects.get(path);

    if (unavailable || request.method !== "GET" || !object) {
      response.writeHead(unavailable ? 503 : 404).end();

      return;
    }

    response.writeHead(200, { "content-length": String(object.length) }).end(object);
  });

  let coordinator: ChildProcess | undefined;

  try {
    expect(
      store.acceptNotionTrigger(
        {
          source: "notion",
          sourceId: "synthetic-qa-page",
          title: "Synthetic remote QA",
          description: "Verify private evidence before QA passes",
          complexity: "S",
          taskTypes: ["Bug"],
        },
        "In QA",
        "2026-09-30T10:00:00.000Z",
      ).outcome,
    ).toBe("accepted");
    const claim = store.claimNext();

    if (!claim || claim.workType !== "qa") {
      throw new Error("Expected a QA work order");
    }

    expect(
      store.startClaim(
        claim.id,
        claim.claimId,
        attemptId,
        claim.taskVersion,
        digestAttemptCredential(token),
      ).accepted,
    ).toBe(true);

    await exec("openssl", [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-sha256",
      "-nodes",
      "-days",
      "1",
      "-keyout",
      keyPath,
      "-out",
      certificatePath,
      "-subj",
      "/CN=127.0.0.1",
      "-addext",
      "subjectAltName=IP:127.0.0.1",
    ]);
    await new Promise<void>((resolve) => s3.listen(0, "127.0.0.1", resolve));
    const s3Address = s3.address();

    if (!s3Address || !(s3Address instanceof Object)) {
      throw new Error("No fake S3 endpoint");
    }

    const apiPort = await availablePort();
    const workerPort = await availablePort();

    coordinator = spawn(process.execPath, [coordinatorMain], {
      env: {
        PATH: process.env.PATH,
        HOME: root,
        FACTORY_DATABASE_PATH: join(root, "factory.sqlite"),
        FACTORY_HOST: "127.0.0.1",
        FACTORY_PORT: String(apiPort),
        FACTORY_WORKER_HTTPS_PORT: String(workerPort),
        FACTORY_WORKER_TLS_CERT_PATH: certificatePath,
        FACTORY_WORKER_TLS_KEY_PATH: keyPath,
        FACTORY_QA_EVIDENCE_MODE: "s3",
        FACTORY_QA_EVIDENCE_BUCKET: bucket,
        FACTORY_QA_EVIDENCE_REGION: "us-east-2",
        AWS_REGION: "us-east-2",
        AWS_ENDPOINT_URL_S3: `http://127.0.0.1:${s3Address.port}`,
        AWS_ACCESS_KEY_ID: "SYNTHETIC",
        AWS_SECRET_ACCESS_KEY: "SYNTHETIC",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    coordinator.stderr?.resume();
    await waitForListening(coordinator);

    const verdict = {
      outcome: "passed" as const,
      summary: "Synthetic QA passed.",
      blockingReason: null,
      repositories: [],
      checks: [
        {
          checkId: "synthetic-check",
          name: "Evidence integrity",
          status: "passed" as const,
          expected: "Verified private manifest and report files",
          observed: "All objects matched their digests",
          evidence: [],
          startedAt: "2026-09-30T10:00:00.000Z",
          completedAt: "2026-09-30T10:00:01.000Z",
        },
      ],
    };

    const packagedReport = {
      schemaVersion: 1,
      generatedAt: "2026-09-30T10:00:01.000Z",
      task: { id: taskId, title: "Synthetic remote QA", pullRequests: [] },
      attempt: { id: attemptId, mode: "synthetic", runtime: {} },
      verdict: {
        outcome: verdict.outcome,
        summary: verdict.summary,
        blockingReason: verdict.blockingReason,
      },
      repositories: verdict.repositories,
      checks: verdict.checks.map(({ evidence: _evidence, ...check }) => ({
        ...check,
        evidenceIds: [],
      })),
      evidence: { status: "complete", warnings: [] },
    };

    const reportJson = Buffer.from(JSON.stringify(packagedReport));
    const reportMarkdown = Buffer.from("# Synthetic evidence\n");

    const media = [
      { id: "video", kind: "video", path: "video.webm", content: Buffer.from("synthetic video") },
      {
        id: "screenshot",
        kind: "screenshot",
        path: "screenshot.png",
        content: Buffer.from("synthetic screenshot"),
      },
    ];

    const manifestData = {
      schemaVersion: 1,
      taskId,
      attemptId,
      generatedAt: "2026-09-30T10:00:01.000Z",
      artifacts: media.map(({ content, ...artifact }) => ({
        ...artifact,
        bytes: content.length,
        sha256: sha256(content),
        createdAt: "2026-09-30T10:00:01.000Z",
        capturedAt: ["2026-09-30T10:00:01.000Z"],
      })),
      reportFiles: {
        "report.json": { bytes: reportJson.length, sha256: sha256(reportJson) },
        "report.md": { bytes: reportMarkdown.length, sha256: sha256(reportMarkdown) },
      },
    };

    const manifest = Buffer.from(JSON.stringify(manifestData));

    const manifestSha = sha256(manifest);
    const keyPrefix = `qa/${encodeURIComponent(taskId)}/${encodeURIComponent(attemptId)}/${manifestSha}-11111111-1111-4111-8111-111111111111`;
    const manifestKey = `${keyPrefix}/manifest.json`;

    const report: QaReport = {
      ...verdict,
      evidencePackage: {
        status: "complete",
        warnings: [],
        manifestRef: { bucket, key: manifestKey, sha256: manifestSha },
      },
    };

    const path = `/tasks/${taskId}/qa-attempts/${attemptId}/passed`;

    const post = () => sendQaReport(workerPort, certificatePath, path, report, token);

    receipt.statuses.push(await post());
    expect(receipt.statuses[0]).not.toBe(200);
    expect(store.getTask(taskId)?.state).toBe("in_qa");

    objects.set(`/${bucket}/${manifestKey}`, manifest);
    objects.set(`/${bucket}/${keyPrefix}/report.json`, Buffer.from("corrupted"));
    objects.set(`/${bucket}/${keyPrefix}/report.md`, reportMarkdown);

    for (const artifact of media) {
      objects.set(`/${bucket}/${keyPrefix}/${artifact.path}`, artifact.content);
    }

    receipt.statuses.push(await post());
    expect(receipt.statuses[1]).not.toBe(200);
    expect(store.getTask(taskId)?.state).toBe("in_qa");

    const emptyManifest = Buffer.from(JSON.stringify({ ...manifestData, artifacts: [] }));
    const emptySha = sha256(emptyManifest);
    const emptyPrefix = `qa/${taskId}/${attemptId}/${emptySha}-11111111-1111-4111-8111-111111111111`;
    objects.set(`/${bucket}/${emptyPrefix}/manifest.json`, emptyManifest);
    objects.set(`/${bucket}/${emptyPrefix}/report.json`, reportJson);
    objects.set(`/${bucket}/${emptyPrefix}/report.md`, reportMarkdown);

    const emptyStatus = await sendQaReport(
      workerPort,
      certificatePath,
      path,
      {
        ...report,
        evidencePackage: {
          status: "complete",
          warnings: [],
          manifestRef: { bucket, key: `${emptyPrefix}/manifest.json`, sha256: emptySha },
        },
      },
      token,
    );

    receipt.statuses.push(emptyStatus);
    expect(emptyStatus).not.toBe(200);
    expect(store.getTask(taskId)?.state).toBe("in_qa");

    // A checksum-valid object must also carry the verdict and attempt claimed
    // by the callback. Changing both bytes and their hash is not sufficient.
    const malformedReports = [
      {},
      { ...packagedReport, attempt: { ...packagedReport.attempt, id: "other-attempt" } },
      { ...packagedReport, verdict: { ...packagedReport.verdict, summary: "Different verdict" } },
      { ...packagedReport, checks: [] },
    ].map((uploaded) => ({ uploaded, status: "complete" as const, warnings: [] }));

    const incompleteEvidence = { status: "incomplete" as const, warnings: ["Evidence incomplete"] };

    for (const invalid of [
      ...malformedReports,
      {
        uploaded: { ...packagedReport, evidence: incompleteEvidence },
        ...incompleteEvidence,
      },
    ]) {
      const invalidJson = Buffer.from(JSON.stringify(invalid.uploaded));

      const invalidManifest = Buffer.from(
        JSON.stringify({
          ...manifestData,
          reportFiles: {
            "report.json": { bytes: invalidJson.length, sha256: sha256(invalidJson) },
            "report.md": { bytes: reportMarkdown.length, sha256: sha256(reportMarkdown) },
          },
        }),
      );

      const invalidSha = sha256(invalidManifest);
      const invalidPrefix = `qa/${taskId}/${attemptId}/${invalidSha}-11111111-1111-4111-8111-111111111111`;
      objects.set(`/${bucket}/${invalidPrefix}/manifest.json`, invalidManifest);
      objects.set(`/${bucket}/${invalidPrefix}/report.json`, invalidJson);
      objects.set(`/${bucket}/${invalidPrefix}/report.md`, reportMarkdown);

      for (const artifact of media) {
        objects.set(`/${bucket}/${invalidPrefix}/${artifact.path}`, artifact.content);
      }

      const invalidCallback: QaReport = {
        ...report,
        evidencePackage: {
          status: invalid.status,
          warnings: invalid.warnings,
          manifestRef: { bucket, key: `${invalidPrefix}/manifest.json`, sha256: invalidSha },
        },
      };

      // eslint-disable-next-line no-await-in-loop -- rejected callbacks must leave the same attempt active
      const status = await sendQaReport(workerPort, certificatePath, path, invalidCallback, token);
      receipt.statuses.push(status);
      expect(status).not.toBe(200);
      expect(store.getTask(taskId)?.state).toBe("in_qa");
    }

    objects.set(`/${bucket}/${keyPrefix}/report.json`, reportJson);

    // A viewer capability is only accepted when its manifest-listed HTML is
    // independently readable and intact. Legacy references above remain valid.
    const htmlRef = {
      bucket,
      key: manifestKey,
      sha256: manifestSha,
      reportFile: "report.html" as const,
    };

    report.evidencePackage = { status: "complete", warnings: [], manifestRef: htmlRef };
    const missingViewerStatus = await post();
    expect(missingViewerStatus).not.toBe(200);
    expect(store.getTask(taskId)?.state).toBe("in_qa");
    const reportHtml = Buffer.from("<!doctype html><title>Synthetic report</title>");

    const htmlManifest = Buffer.from(
      JSON.stringify({
        ...manifestData,
        reportFiles: {
          ...manifestData.reportFiles,
          "report.html": { bytes: reportHtml.length, sha256: sha256(reportHtml) },
        },
      }),
    );

    const htmlSha = sha256(htmlManifest);
    const htmlPrefix = `qa/${taskId}/${attemptId}/${htmlSha}-11111111-1111-4111-8111-111111111111`;
    objects.set(`/${bucket}/${htmlPrefix}/manifest.json`, htmlManifest);
    objects.set(`/${bucket}/${htmlPrefix}/report.json`, reportJson);
    objects.set(`/${bucket}/${htmlPrefix}/report.md`, reportMarkdown);

    for (const artifact of media) {
      objects.set(`/${bucket}/${htmlPrefix}/${artifact.path}`, artifact.content);
    }

    report.evidencePackage = {
      status: "complete",
      warnings: [],
      manifestRef: { ...htmlRef, key: `${htmlPrefix}/manifest.json`, sha256: htmlSha },
    };
    objects.set(`/${bucket}/${htmlPrefix}/report.html`, Buffer.from("corrupt viewer"));
    const corruptViewerStatus = await post();
    expect(corruptViewerStatus).not.toBe(200);
    expect(store.getTask(taskId)?.state).toBe("in_qa");
    objects.set(`/${bucket}/${htmlPrefix}/report.html`, reportHtml);
    receipt.statuses.push(await post());
    expect(receipt.statuses.at(-1)).toBe(200);
    expect(store.getLatestQaReport(taskId)?.report.evidencePackage).toMatchObject({
      manifestRef: {
        bucket,
        key: `${htmlPrefix}/manifest.json`,
        sha256: htmlSha,
        reportFile: "report.html",
      },
    });
    receipt.persisted = true;

    unavailable = true;
    receipt.statuses.push(await post());
    expect(receipt.statuses.at(-1)).toBe(200);
    receipt.replayed = true;
  } finally {
    await testInfo.attach("qa-remote-evidence-receipt", {
      body: JSON.stringify(receipt),
      contentType: "application/json",
    });

    if (coordinator && coordinator.exitCode === null && coordinator.signalCode === null) {
      const exited = new Promise<void>((resolve) => coordinator?.once("close", () => resolve()));
      coordinator.kill("SIGTERM");
      await exited;
    }

    await new Promise<void>((resolve) => s3.close(() => resolve()));
    database.$client.close();
    await rm(root, { recursive: true, force: true });
  }
});

function idSequence(ids: readonly string[]): () => string {
  let index = 0;

  return () => ids[index++] ?? `synthetic-id-${index}`;
}

function sha256(value: Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

async function availablePort(): Promise<number> {
  const listener = createTcpServer();

  await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
  const address = listener.address();

  if (!address || !(address instanceof Object)) {
    throw new Error("No temporary TCP port");
  }

  await new Promise<void>((resolve) => listener.close(() => resolve()));

  return address.port;
}

async function waitForListening(child: ChildProcess): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    let output = "";
    const timer = setTimeout(() => reject(new Error("Coordinator startup timed out")), 10_000);

    child.stdout?.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");

      if (
        output.includes("Factory coordinator listening") &&
        output.includes("Factory worker HTTPS listening")
      ) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once("exit", () => {
      clearTimeout(timer);
      reject(new Error("Coordinator exited before listening"));
    });
  });
}

async function sendQaReport(
  port: number,
  certificatePath: string,
  path: string,
  report: QaReport,
  tokenValue: string,
): Promise<number> {
  const ca = await readFile(certificatePath);

  return new Promise<number>((resolve, reject) => {
    const request = httpsRequest(
      {
        hostname: "127.0.0.1",
        port,
        path,
        method: "POST",
        ca,
        headers: {
          authorization: `Bearer ${tokenValue}`,
          "content-type": "application/json",
        },
      },
      (response) => {
        response.resume();
        response.on("end", () => resolve(response.statusCode ?? 0));
      },
    );

    request.once("error", reject);
    request.end(JSON.stringify(report));
  });
}
