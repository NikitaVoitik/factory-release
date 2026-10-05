import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import * as v from "valibot";
import type { QaWorkerProcessInput } from "../../src/dispatcher/local-qa-process-launcher.ts";
import { finalizeQaArtifacts, prepareQaArtifactDirectory } from "../../src/worker/qa-artifacts.ts";
import { assembleQaReport, QA_CHECK_JOURNAL_FILENAME } from "../../src/worker/qa-report.ts";

const rpcSchema = v.object({
  id: v.optional(v.number()),
  error: v.optional(v.unknown()),
  result: v.optional(
    v.object({
      isError: v.optional(v.boolean()),
      tools: v.optional(v.array(v.object({ name: v.string() }))),
    }),
  ),
});

type RpcReply = v.InferOutput<typeof rpcSchema>;

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

const workerEntrypoint = (filename: string) =>
  fileURLToPath(new URL(`../../src/worker/${filename}`, import.meta.url));

// Existing native runtime RPC support is private to its opt-in test. This
// transport-only client exercises real executables without a production seam.
async function withMcp<Result>(
  entrypoint: string,
  environment: NodeJS.ProcessEnv,
  run: (
    call: (method: string, params?: { [key: string]: JsonValue }) => Promise<RpcReply>,
  ) => Promise<Result>,
): Promise<Result> {
  const child = spawn(process.execPath, [entrypoint], {
    env: environment,
    detached: process.platform !== "win32",
    stdio: ["pipe", "pipe", "pipe"],
  });

  const lines = createInterface({ input: child.stdout });

  const pending = new Map<
    number,
    {
      resolve: (reply: RpcReply) => void;
      reject: (error: Error) => void;
    }
  >();

  let sequence = 0;
  let stderr = "";
  let exited = false;
  const closed = once(child, "close");

  const fail = (error: Error) => {
    for (const request of pending.values()) {
      request.reject(error);
    }
  };

  child.stderr.on("data", (chunk: Buffer) => {
    stderr = (stderr + chunk.toString()).slice(-4096);
  });
  child.on("error", fail);
  child.stdin.on("error", fail);
  child.on("exit", (code, signal) => {
    exited = true;
    fail(new Error(`MCP ${entrypoint} exited (${code ?? signal}): ${stderr}`));
  });
  lines.on("line", (line) => {
    try {
      const reply = v.parse(rpcSchema, JSON.parse(line));

      if (reply.id !== undefined) {
        pending.get(reply.id)?.resolve(reply);
      }
    } catch {
      fail(new Error(`Invalid JSON-RPC output from ${entrypoint}`));
    }
  });

  const call = async (method: string, params: { [key: string]: JsonValue } = {}) => {
    if (exited) {
      throw new Error(`MCP ${entrypoint} exited: ${stderr}`);
    }

    const id = ++sequence;
    let timer: NodeJS.Timeout | undefined;

    try {
      return await new Promise<RpcReply>((resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`MCP ${method} timed out`)), 8_000);
        pending.set(id, { resolve, reject });
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      });
    } finally {
      clearTimeout(timer);
      pending.delete(id);
    }
  };

  const kill = (signal: NodeJS.Signals) => {
    if (exited || child.pid === undefined) {
      return;
    }

    if (process.platform === "win32") {
      child.kill(signal);
    } else {
      try {
        process.kill(-child.pid, signal);
      } catch (error) {
        if (!v.is(v.object({ code: v.literal("ESRCH") }), error)) {
          throw error;
        }
      }
    }
  };

  try {
    const initialized = await call("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "factory-local-lifecycle-proof", version: "1" },
    });

    expect(initialized.error).toBeUndefined();
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`,
    );

    return await run(call);
  } finally {
    kill("SIGTERM");
    const force = setTimeout(() => kill("SIGKILL"), 1_000);

    try {
      await closed;
    } finally {
      clearTimeout(force);
      lines.close();
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
    }
  }
}

function expectAccepted(reply: RpcReply) {
  expect(reply.error).toBeUndefined();
  expect(reply.result).toBeDefined();
  expect(reply.result?.isError).not.toBe(true);
}

function expectRejected(reply: RpcReply) {
  expect(Boolean(reply.error) || reply.result?.isError === true).toBe(true);
}

// Owner-boundary regression for the escaped inverted interval. No caller-
// authored window or fixture receipt can satisfy the per-check evidence gate.
test("factory-timed MCP checks retain the real local HTTP receipt through finalization", async ({
  request: _request,
}, testInfo) => {
  test.setTimeout(30_000);
  const root = await mkdtemp(join(tmpdir(), "qa-check-lifecycle-"));
  const artifacts = join(root, "artifacts");
  const secrets = join(root, "credentials");
  const password = "synthetic-local-password";
  const token = "synthetic-local-access-token";
  const privateBody = "synthetic-response-private-value";
  const requests: { path: string; authenticated: boolean }[] = [];

  const server = createServer((incoming, response) => {
    requests.push({
      path: incoming.url ?? "",
      authenticated: incoming.headers.authorization === `Bearer ${token}`,
    });
    incoming.resume();
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify(
        incoming.url === "/auth/login/v2"
          ? { accessToken: token }
          : { count: 2, secret: privateBody },
      ),
    );
  });

  const journalPath = join(artifacts, QA_CHECK_JOURNAL_FILENAME);
  const receiptPath = join(artifacts, "diagnostics/backend-network-requests.jsonl");

  const start = {
    checkId: "local-http",
    name: "Local synthetic HTTP response",
    method: "http",
    expected: "Authenticated local response is HTTP 200 with count 2",
  };

  const complete = {
    checkId: start.checkId,
    status: "passed",
    observed: "Local HTTP 200 and count assertion matched",
  };

  const environment: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: root,
    TMPDIR: root,
    FACTORY_QA_ARTIFACT_DIR: artifacts,
  };

  try {
    await prepareQaArtifactDirectory(
      artifacts,
      fileURLToPath(new URL("../../tools/playwright-mcp.json", import.meta.url)),
    );
    await writeFile(secrets, `PRODUCT_LOCAL_QA_PASSWORD=${password}\n`, { mode: 0o600 });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = v.parse(v.object({ port: v.number() }), server.address());
    await withMcp(workerEntrypoint("qa-checks-mcp.ts"), environment, async (call) => {
      const listing = await call("tools/list");
      expectAccepted(listing);
      expect(listing.result?.tools?.map((tool) => tool.name)).toEqual(
        expect.arrayContaining(["start_check", "complete_check"]),
      );
      expectRejected(
        await call("tools/call", {
          name: "start_check",
          arguments: { ...start, recordedAt: "2099-01-01T15:55:32Z" },
        }),
      );
      const beforeStart = Date.now();
      expectAccepted(await call("tools/call", { name: "start_check", arguments: start }));
      const afterStart = Date.now();
      const startedJournal = await readFile(journalPath, "utf8");
      expect(startedJournal.trim().split("\n")).toHaveLength(1);
      expectRejected(
        await call("tools/call", {
          name: "start_check",
          arguments: { ...start, checkId: "overlapping-check" },
        }),
      );
      expect(await readFile(journalPath, "utf8")).toBe(startedJournal);

      const backendReply = await withMcp(
        workerEntrypoint("backend-requests-mcp.ts"),
        {
          ...environment,
          FACTORY_QA_BACKEND_RUNTIME: "local",
          FACTORY_QA_BACKEND_URL: `http://127.0.0.1:${address.port}/`,
          FACTORY_QA_BACKEND_SECRETS_FILE: secrets,
          FACTORY_QA_BACKEND_EVIDENCE_DIR: artifacts,
        },
        (backendCall) =>
          backendCall("tools/call", {
            name: "backend_request",
            arguments: {
              email: "qa-lifecycle@example.com",
              path: "api/v1/topics",
              assertions: [{ path: ["count"], equals: 2 }],
            },
          }),
      );

      expectAccepted(backendReply);
      const receiptText = await readFile(receiptPath, "utf8");
      expect(receiptText.trim().split("\n")).toHaveLength(1);

      const receipt = v.parse(
        v.object({
          startedAt: v.string(),
          finishedAt: v.string(),
          response: v.object({ status: v.literal(200) }),
          assertions: v.array(v.object({ matches: v.literal(true) })),
        }),
        JSON.parse(receiptText),
      );

      expect(receipt.assertions).toHaveLength(1);
      expect(requests).toEqual([
        { path: "/auth/login/v2", authenticated: false },
        { path: "/api/v1/topics", authenticated: true },
      ]);
      expectRejected(
        await call("tools/call", {
          name: "complete_check",
          arguments: { ...complete, recordedAt: "2000-01-01T15:55:26Z" },
        }),
      );
      expect(await readFile(journalPath, "utf8")).toBe(startedJournal);
      const beforeComplete = Date.now();
      expectAccepted(await call("tools/call", { name: "complete_check", arguments: complete }));
      const afterComplete = Date.now();
      const serialized = await readFile(journalPath, "utf8");
      expect(serialized.trim().split("\n")).toHaveLength(2);

      const report = assembleQaReport(
        {
          outcome: "passed",
          summary: "Synthetic local HTTP check passed",
          blockingReason: null,
        },
        serialized,
      );

      expect(report.outcome).toBe("passed");
      expect(report.checks).toHaveLength(1);
      const check = report.checks[0];
      const startedAt = Date.parse(check.startedAt);
      const completedAt = Date.parse(v.parse(v.string(), check.completedAt));
      expect(startedAt).toBeGreaterThanOrEqual(beforeStart);
      expect(startedAt).toBeLessThanOrEqual(afterStart);
      expect(completedAt).toBeGreaterThanOrEqual(beforeComplete);
      expect(completedAt).toBeLessThanOrEqual(afterComplete);
      expect(completedAt).toBeGreaterThan(startedAt);
      expect(Date.parse(receipt.startedAt)).toBeGreaterThanOrEqual(startedAt);
      expect(Date.parse(receipt.finishedAt)).toBeGreaterThanOrEqual(Date.parse(receipt.startedAt));
      expect(Date.parse(receipt.finishedAt)).toBeLessThanOrEqual(completedAt);

      const finalized = await finalizeQaArtifacts(packagingInput(artifacts), report);
      expect(finalized.deliveryReport.outcome).toBe("passed");
      expect(finalized.deliveryReport.evidencePackage.status).toBe("complete");
      expect(finalized.report.evidence).toEqual({ status: "complete", warnings: [] });

      const associated = finalized.manifest.artifacts.find((artifact) =>
        artifact.path.startsWith("diagnostics/backend-network-check-"),
      );

      expect(associated).toBeDefined();

      if (!associated) {
        throw new Error("Finalization omitted the per-check backend receipt artifact");
      }

      expect(finalized.report.checks[0]?.evidenceIds).toContain(associated?.id);
      expect(await readFile(join(artifacts, associated.path), "utf8")).toBe(receiptText);

      const attachments: [string, string][] = [
        ["lifecycle-receipt.json", JSON.stringify({ requests, check, receipt }, null, 2)],
        ["report.json", await readFile(join(artifacts, "report.json"), "utf8")],
        ["manifest.json", await readFile(join(artifacts, "manifest.json"), "utf8")],
        ["report.html", await readFile(join(artifacts, "report.html"), "utf8")],
        ["backend-check.jsonl", await readFile(join(artifacts, associated.path), "utf8")],
      ];

      await Promise.all(
        attachments.map(async ([name, body]) => {
          for (const secret of [password, token, privateBody]) {
            expect(body).not.toContain(secret);
          }

          await testInfo.attach(name, {
            body,
            contentType: name.endsWith(".html") ? "text/html" : "application/json",
          });
        }),
      );
    });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

function packagingInput(artifactDirectory: string): QaWorkerProcessInput {
  const timestamp = "2026-01-01T00:00:00Z";

  return {
    request: {
      attemptId: "attempt-local-lifecycle",
      claim: {
        id: "claim-local-lifecycle",
        taskId: "task-local-lifecycle",
        taskVersion: 1,
        workType: "qa",
        claimId: "claim-local-lifecycle",
        status: "claimed",
        claimedAt: timestamp,
        createdAt: timestamp,
        consumedAt: null,
      },
      task: {
        id: "task-local-lifecycle",
        title: "Synthetic local lifecycle evidence",
        description: "No external service or production data",
        summary: null,
        source: "notion",
        sourceId: "synthetic-unused-source",
        externalId: null,
        complexity: "S",
        taskTypes: [],
        pullRequests: [],
        state: "in_qa",
        version: 1,
        queueEntry: null,
        activeAttempt: null,
        createdAt: timestamp,
        updatedAt: timestamp,
      },
    },
    authorization: { bearerToken: "synthetic-unused-callback-token" },
    artifactDirectory,
    runtimeSelection: { client: "local", backend: "local" },
    resultUrls: { passed: "unused", failed: "unused", blocked: "unused" },
  };
}
