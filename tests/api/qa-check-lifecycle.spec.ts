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
      content: v.optional(v.array(v.object({ text: v.string() }))),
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

// QA calls the API through api_request, which logs the call for verification.
// A hand-written transcript is refused; the packaged log keeps the response and
// never the test account's token.
test("a recorded API check attaches its verified request log and blanks the token", async ({
  request: _request,
}, testInfo) => {
  test.setTimeout(30_000);
  const root = await mkdtemp(join(tmpdir(), "qa-check-lifecycle-"));
  const artifacts = join(root, "artifacts");
  const token = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJxYS1saWZlY3ljbGUifQ.c3ludGhldGljLXNpZ25hdHVyZQ";
  const requests: { path: string; authenticated: boolean }[] = [];

  const server = createServer((incoming, response) => {
    requests.push({
      path: incoming.url ?? "",
      authenticated: incoming.headers.authorization === `Bearer ${token}`,
    });
    incoming.resume();
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ count: 2 }));
  });

  const journalPath = join(artifacts, QA_CHECK_JOURNAL_FILENAME);

  const check = {
    name: "List topics",
    expected: "Authenticated request returns HTTP 200 with count 2",
    status: "passed",
    observed: "HTTP 200 with count 2",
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
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = v.parse(v.object({ port: v.number() }), server.address());
    await withMcp(workerEntrypoint("qa-checks-mcp.ts"), environment, async (call) => {
      const listing = await call("tools/list");
      expectAccepted(listing);
      expect(listing.result?.tools?.map((tool) => tool.name)).toEqual([
        "record_check",
        "api_request",
      ]);
      expectRejected(
        await call("tools/call", {
          name: "record_check",
          arguments: { ...check, recordedAt: "2099-01-01T15:55:32Z" },
        }),
      );
      // A hand-written transcript is not evidence.
      await writeFile(
        join(artifacts, "diagnostics/curl.log"),
        `> GET /api/v1/topics\n< HTTP/1.1 200 OK\n{"count":2}\n`,
      );
      expectRejected(
        await call("tools/call", {
          name: "record_check",
          arguments: { ...check, files: ["diagnostics/curl.log"] },
        }),
      );

      const reply = await call("tools/call", {
        name: "api_request",
        arguments: {
          method: "GET",
          url: `http://127.0.0.1:${address.port}/api/v1/topics`,
          headers: { Authorization: `Bearer ${token}` },
        },
      });

      expectAccepted(reply);

      const logPath = v.parse(
        v.object({ file: v.string(), status: v.literal(200), body: v.literal('{"count":2}') }),
        JSON.parse(v.parse(v.string(), reply.result?.content?.[0]?.text)),
      ).file;

      expect(requests).toEqual([{ path: "/api/v1/topics", authenticated: true }]);

      expectAccepted(
        await call("tools/call", {
          name: "record_check",
          arguments: { ...check, files: [logPath] },
        }),
      );
      const serialized = await readFile(journalPath, "utf8");
      expect(serialized.trim().split("\n")).toHaveLength(2);

      const report = assembleQaReport(
        { summary: "Topics listed", outcome: null, blockingReason: null },
        serialized,
      );

      expect(report.outcome).toBe("passed");

      const finalized = await finalizeQaArtifacts(packagingInput(artifacts), report);
      expect(finalized.deliveryReport.outcome).toBe("passed");

      const attached = finalized.manifest.artifacts.find((artifact) => artifact.path === logPath);

      if (!attached) {
        throw new Error("Finalization omitted the attached request log");
      }

      expect(finalized.report.checks[0]?.evidenceIds).toContain(attached.id);
      expect(finalized.deliveryReport.checks[0]?.evidence).toEqual([logPath]);
      const packagedLog = await readFile(join(artifacts, logPath), "utf8");
      expect(packagedLog).toContain("Authorization: Bearer [REDACTED]");
      expect(packagedLog).toContain('{"count":2}');

      const attachments: [string, string][] = [
        ["report.json", await readFile(join(artifacts, "report.json"), "utf8")],
        ["manifest.json", await readFile(join(artifacts, "manifest.json"), "utf8")],
        ["report.md", await readFile(join(artifacts, "report.md"), "utf8")],
        ["topics-request.log", packagedLog],
      ];

      await Promise.all(
        attachments.map(async ([name, body]) => {
          expect(body).not.toContain(token);

          await testInfo.attach(name, {
            body,
            contentType: name.endsWith(".log") ? "text/plain" : "application/json",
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
