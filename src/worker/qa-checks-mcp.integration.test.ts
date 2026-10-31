import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, rm, writeFile, stat, symlink, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createServer, type IncomingMessage } from "node:http";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { afterEach, beforeEach, expect, test } from "vitest";
import * as v from "valibot";

/*
 * Tested at the actual subprocess boundary: Factory owns check IDs and times,
 * attached files stay inside the artifact directory, the journal refuses unsafe
 * configuration or corrupt records, and framing never echoes private input.
 */
const REPLY_SCHEMA = v.object({
  id: v.union([v.number(), v.null()]),
  result: v.optional(
    v.object({
      serverInfo: v.optional(v.object({ name: v.string() })),
      tools: v.optional(
        v.array(
          v.object({
            name: v.string(),
            inputSchema: v.object({
              additionalProperties: v.boolean(),
              properties: v.record(v.string(), v.unknown()),
            }),
          }),
        ),
      ),
      content: v.optional(v.array(v.object({ text: v.string() }))),
      isError: v.optional(v.boolean()),
    }),
  ),
  error: v.optional(v.object({ code: v.number(), message: v.string() })),
});

type Reply = v.InferOutput<typeof REPLY_SCHEMA>;

type Arguments = Record<string, string | string[] | Record<string, string>>;

type Params = { protocolVersion?: string; name?: string; arguments?: Arguments };

const RECEIPT_SCHEMA = v.strictObject({
  check: v.string(),
  status: v.string(),
  files: v.array(v.string()),
  unattachedScreenshots: v.array(v.string()),
  note: v.optional(v.string()),
});

const API_RECEIPT_SCHEMA = v.strictObject({
  file: v.string(),
  status: v.nullable(v.number()),
  statusText: v.string(),
  headers: v.record(v.string(), v.string()),
  body: v.string(),
  bodyBytes: v.number(),
  bodyTruncated: v.boolean(),
  durationMs: v.number(),
  error: v.optional(v.string()),
});

const EVENT_SCHEMA = v.strictObject({
  event: v.literal("check_recorded"),
  checkId: v.string(),
  startedAt: v.pipe(v.string(), v.isoTimestamp()),
  recordedAt: v.pipe(v.string(), v.isoTimestamp()),
  name: v.string(),
  expected: v.string(),
  status: v.string(),
  observed: v.string(),
  evidence: v.array(v.string()),
  retryOf: v.optional(v.string()),
});

let root: string;

let children: ChildProcessWithoutNullStreams[];

let output: string;

let errors: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "factory-checks-"));
  children = [];
  output = "";
  errors = "";
});

afterEach(async () => {
  await Promise.all(
    children.map(async (child) => {
      if (child.exitCode === null && child.signalCode === null) {
        const closed = once(child, "close");
        child.stdin.end();
        await closed;
      }
    }),
  );
  await rm(root, { recursive: true, force: true });
});

function client(artifactRoot = root) {
  const child = spawn(process.execPath, [resolve("src/worker/qa-checks-mcp.ts")], {
    env: { ...process.env, FACTORY_QA_ARTIFACT_DIR: artifactRoot },
    stdio: "pipe",
  });

  children.push(child);
  let nextId = 0;
  const pending = new Map<number | null, (reply: Reply) => void>();
  child.stdout.on("data", (chunk: Buffer) => {
    output += chunk.toString();
  });
  child.stderr.on("data", (chunk: Buffer) => {
    errors += chunk.toString();
  });
  createInterface({ input: child.stdout }).on("line", (line) => {
    const reply = v.parse(REPLY_SCHEMA, JSON.parse(line));
    pending.get(reply.id)?.(reply);
    pending.delete(reply.id);
  });
  const closed = once(child, "close");

  return {
    child,
    closed,
    rpc(method: string, params?: Params) {
      const id = ++nextId;

      const reply = new Promise<Reply>((resolveReply, reject) => {
        pending.set(id, resolveReply);
        closed.then(() => reject(Error("MCP exited before reply"))).catch(reject);
      });

      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");

      return reply;
    },
    raw(frame: string) {
      const reply = new Promise<Reply>((resolveReply, reject) => {
        pending.set(null, resolveReply);
        closed.then(() => reject(Error("MCP exited before reply"))).catch(reject);
      });

      child.stdin.write(frame);

      return reply;
    },
    async stop() {
      child.stdin.end();
      await closed;
    },
  };
}

const check = (status = "passed", files: string[] = []) => ({
  name: "Verify capture",
  expected: "Captured bytes exist",
  status,
  observed: "Captured bytes exist",
  files,
});

async function call(c: ReturnType<typeof client>, name: string, args: Arguments) {
  return c.rpc("tools/call", { name, arguments: args });
}

function receipt(reply: Reply) {
  expect(reply.error).toBeUndefined();
  expect(reply.result?.isError).toBe(false);

  return v.parse(RECEIPT_SCHEMA, JSON.parse(reply.result?.content?.[0]?.text ?? "null"));
}

function refusal(reply: Reply) {
  expect(reply.result?.isError).toBe(true);

  return reply.result?.content?.[0]?.text;
}

async function journal() {
  return readFile(join(root, "internal/qa-checks.jsonl"), "utf8");
}

function events() {
  return journal().then((text) =>
    text
      .split("\n")
      .filter((line) => line.includes('"check_recorded"'))
      .map((line) => v.parse(EVENT_SCHEMA, JSON.parse(line))),
  );
}

function lines(records: object[]) {
  return records.map((record) => JSON.stringify(record)).join("\n") + "\n";
}

async function screenshot(name: string) {
  const directory = join(root, "internal/playwright-output");
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, name), "png bytes");
}

test("records numbered checks with factory times and named screenshots", async () => {
  const before = Date.now();
  const c = client();
  expect(
    (await c.rpc("initialize", { protocolVersion: "2025-03-26" })).result?.serverInfo?.name,
  ).toBe("qa_checks");
  c.child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  const tools = (await c.rpc("tools/list")).result?.tools;
  expect(tools?.map((tool) => tool.name)).toEqual(["record_check", "api_request"]);
  expect(tools?.[0]?.inputSchema.additionalProperties).toBe(false);
  expect(Object.keys(tools?.[0]?.inputSchema.properties ?? {}).toSorted()).toEqual([
    "expected",
    "files",
    "name",
    "observed",
    "retryOf",
    "status",
  ]);

  // Screenshots are named as browser_take_screenshot returns them.
  await screenshot("page-1.png");
  await writeFile(join(root, "seed.log"), "seeded\n");

  const first = receipt(
    await call(
      c,
      "record_check",
      check("passed", ["../../internal/playwright-output/page-1.png", "seed.log"]),
    ),
  );

  expect(first).toEqual({
    check: "1",
    status: "passed",
    files: ["internal/playwright-output/page-1.png", "seed.log"],
    unattachedScreenshots: [],
  });

  const second = receipt(await call(c, "record_check", check("blocked")));
  expect(second).toEqual({ check: "2", status: "blocked", files: [], unattachedScreenshots: [] });

  // A later screenshot, clearly after the previous check's record time.
  await new Promise((resolveWait) => setTimeout(resolveWait, 20));
  await screenshot("page-2.png");
  const third = receipt(await call(c, "record_check", check("passed")));
  expect(third.unattachedScreenshots).toEqual(["page-2.png"]);
  expect(third.note).toContain("were not attached");

  const fourth = receipt(await call(c, "record_check", check("passed")));
  expect(fourth.note).toContain("No screenshot is attached");

  const recorded = await events();
  expect(recorded.map((event) => [event.checkId, event.status, event.evidence])).toEqual([
    ["1", "passed", ["internal/playwright-output/page-1.png", "seed.log"]],
    ["2", "blocked", []],
    ["3", "passed", []],
    ["4", "passed", []],
  ]);
  expect(Date.parse(recorded[0]?.startedAt ?? "")).toBeGreaterThanOrEqual(before - 1000);

  for (const event of recorded) {
    expect(Date.parse(event.recordedAt)).toBeGreaterThanOrEqual(Date.parse(event.startedAt));
    expect(Date.parse(event.recordedAt)).toBeLessThanOrEqual(Date.now());
  }

  // Each check starts where the previous one was recorded.
  expect(recorded.slice(1).map((event) => event.startedAt)).toEqual(
    recorded.slice(0, -1).map((event) => event.recordedAt),
  );

  expect((await stat(join(root, "internal/qa-checks.jsonl"))).mode & 0o777).toBe(0o600);
  await c.stop();
  expect(errors).toBe("");
  expect(output).not.toContain(root);
});

test("a restarted server continues numbering after the recorded checks", async () => {
  const first = client();
  receipt(await call(first, "record_check", check()));
  await first.stop();

  const second = client();
  expect(receipt(await call(second, "record_check", check("failed"))).check).toBe("2");
  expect((await events()).map((event) => event.checkId)).toEqual(["1", "2"]);
});

test("a retry names an earlier check once, across restarts", async () => {
  const first = client();
  receipt(await call(first, "record_check", check("failed")));

  expect(
    JSON.parse(refusal(await call(first, "record_check", { ...check(), retryOf: "2" })) ?? ""),
  ).toMatchObject({
    error: "unknown_check",
  });

  expect(receipt(await call(first, "record_check", { ...check(), retryOf: "1" })).check).toBe("2");
  await first.stop();

  const second = client();

  expect(
    JSON.parse(refusal(await call(second, "record_check", { ...check(), retryOf: "1" })) ?? ""),
  ).toMatchObject({
    error: "already_retried",
    file: "2",
  });

  expect(receipt(await call(second, "record_check", { ...check(), retryOf: "2" })).check).toBe("3");
  expect((await events()).map((event) => [event.checkId, event.retryOf])).toEqual([
    ["1", undefined],
    ["2", "1"],
    ["3", "2"],
  ]);
});

test.each(["missing", "directory", "symlink", "internal", "escape", "absolute", "screenshot"])(
  "refuses a %s attached file without journal mutation",
  async (kind) => {
    await mkdir(join(root, "logs"));
    await writeFile(join(root, "outside.log"), "private");
    await symlink(join(root, "outside.log"), join(root, "logs/link.log"));
    await mkdir(join(root, "internal"), { recursive: true });
    await writeFile(join(root, "internal/private.log"), "private");

    const path = {
      missing: "logs/missing.log",
      directory: "logs",
      symlink: "logs/link.log",
      internal: "internal/private.log",
      escape: "../outside.log",
      absolute: join(tmpdir(), "outside.log"),
      screenshot: "page-missing.png",
    }[kind];

    if (!path) {
      throw new Error("Missing file fixture");
    }

    const c = client();
    const text = refusal(await call(c, "record_check", check("passed", [path])));
    expect(text).toMatch(/file_unavailable|invalid_arguments/u);
    expect(await journal()).toBe("");
  },
);

test.each([
  ["unknown field", { ...check(), checkId: "authored" }],
  ["authored time", { ...check(), recordedAt: "2025-01-01T00:00:00.000Z" }],
  ["missing observed", { name: "x", expected: "x", status: "passed" }],
  ["unknown status", { ...check(), status: "skipped" }],
])("refuses %s without journal mutation", async (_label, args) => {
  const c = client();
  expect(refusal(await call(c, "record_check", args))).toContain("invalid_arguments");
  expect(await journal()).toBe("");
});

test.each(["invalid-json", "truncated", "unknown-field", "old-lifecycle", "oversized"])(
  "startup refuses %s records without journal mutation or diagnostics",
  async (kind) => {
    await mkdir(join(root, "internal"));

    const recorded = {
      event: "check_recorded",
      checkId: "1",
      startedAt: "2025-01-01T00:00:00.000Z",
      recordedAt: "2025-01-01T00:00:01.000Z",
      ...check(),
      files: undefined,
      evidence: [],
    };

    const content = {
      "invalid-json": "private-corrupt-record\n",
      truncated: JSON.stringify(recorded),
      "unknown-field": lines([{ ...recorded, privateSecret: "private-corrupt-record" }]),
      "old-lifecycle": lines([
        { ...recorded, event: "check_started", method: "browser", status: undefined },
      ]),
      oversized: "x".repeat(16 * 1024 * 1024 + 1),
    }[kind];

    if (content === undefined) {
      throw new Error("Missing corruption fixture");
    }

    await writeFile(join(root, "internal/qa-checks.jsonl"), content, { mode: 0o600 });
    const c = client();
    expect((await c.closed)[0]).toBe(1);
    expect(await journal()).toBe(content);
    expect(output + errors).toBe("");
  },
);

test.each([
  "relative-root",
  "root-link",
  "internal-link",
  "journal-link",
  "public-journal",
  "journal-directory",
])("refuses unsafe %s configuration", async (kind) => {
  const target = join(root, "target");
  await mkdir(target);
  let configured = root;

  if (kind === "relative-root") {
    configured = "private-relative-root";
  }

  if (kind === "root-link") {
    configured = join(root, "root-link");
    await symlink(target, configured);
  } else if (kind === "internal-link") {
    await symlink(target, join(root, "internal"));
  } else if (kind.startsWith("journal") || kind === "public-journal") {
    await mkdir(join(root, "internal"));

    if (kind === "journal-link") {
      await writeFile(join(target, "private-journal"), "", { mode: 0o600 });
      await symlink(join(target, "private-journal"), join(root, "internal/qa-checks.jsonl"));
    } else if (kind === "journal-directory") {
      await mkdir(join(root, "internal/qa-checks.jsonl"));
    } else {
      await writeFile(join(root, "internal/qa-checks.jsonl"), "");
      await chmod(join(root, "internal/qa-checks.jsonl"), 0o644);
    }
  }

  const c = client(configured);
  expect((await c.closed)[0]).toBe(1);
  expect(output + errors).toBe("");
});

test("bounded framing recovers without echoing private input", async () => {
  const c = client();
  expect((await c.raw("private-malformed-input\n")).error?.code).toBe(-32700);
  expect((await c.raw("x".repeat(65537) + "\n")).error?.code).toBe(-32600);
  expect((await c.rpc("unsupported-private-method")).error?.code).toBe(-32601);
  expect((await c.rpc("tools/call", { name: "unsupported", arguments: {} })).error?.code).toBe(
    -32602,
  );
  expect(
    (await call(c, "record_check", { ...check(), expected: "x".repeat(17000) })).result?.isError,
  ).toBe(true);
  receipt(await call(c, "record_check", check()));
  expect(output + errors).not.toContain("private-malformed-input");
  expect(errors).toBe("");
});

async function withServer(
  run: (base: string, seen: { auth?: string; body: string }[]) => Promise<void>,
) {
  const seen: { auth?: string; body: string }[] = [];

  const server = createServer((request: IncomingMessage, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      seen.push({ auth: request.headers.authorization, body: Buffer.concat(chunks).toString() });

      if (request.url === "/upload-url") {
        const signed =
          "https://bucket.s3.amazonaws.com/f.json?X-Amz-Credential=private-credential&X-Amz-Expires=900&X-Amz-Signature=private-signature";

        response.writeHead(201, { "content-type": "application/json", location: signed });
        response.end(JSON.stringify({ url: signed, html: signed.replaceAll("&", "&amp;") }));

        return;
      }

      response.writeHead(request.url === "/missing" ? 404 : 201, {
        "content-type": "application/json",
      });
      response.end(JSON.stringify({ count: 2, path: request.url?.split("?")[0] }));
    });
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();

  try {
    await run(`http://127.0.0.1:${v.parse(v.object({ port: v.number() }), address).port}`, seen);
  } finally {
    await new Promise<void>((done) => server.close(() => done()));
  }
}

test("api_request returns the response and writes a verifiable log with credentials blanked", async () => {
  await withServer(async (base, seen) => {
    const c = client();
    await writeFile(join(root, "upload.json"), '{"conversations":[]}');

    const reply = await call(c, "api_request", {
      method: "POST",
      url: `${base}/boards?limit=2&X-Amz-Signature=private-signature`,
      headers: { Authorization: "Bearer private-token", "Content-Type": "application/json" },
      bodyFile: "upload.json",
    });

    expect(reply.result?.isError).toBe(false);
    const api = v.parse(API_RECEIPT_SCHEMA, JSON.parse(reply.result?.content?.[0]?.text ?? ""));
    expect(api).toMatchObject({
      status: 201,
      body: '{"count":2,"path":"/boards"}',
    });
    expect(api.file).toBe("diagnostics/api/001-POST-127-0-0-1-boards.http");
    expect(seen).toEqual([{ auth: "Bearer private-token", body: '{"conversations":[]}' }]);

    const log = await readFile(join(root, api.file), "utf8");
    expect(log).toContain("Authorization: Bearer [REDACTED]");
    expect(log).toContain("X-Amz-Signature=[REDACTED]");
    expect(log).toContain("limit=2");
    expect(log).toContain("HTTP 201 Created");
    expect(log).not.toContain("private-token");
    expect(log).not.toContain("private-signature");

    const recorded = receipt(await call(c, "record_check", check("passed", [api.file])));
    expect(recorded.files).toEqual([api.file]);

    // A restarted server still recognises the log it wrote.
    await c.stop();
    const restarted = client();
    expect(receipt(await call(restarted, "record_check", check("passed", [api.file]))).check).toBe(
      "2",
    );
  });
});

test("api_request blanks signed URL parameters in the logged response but returns them", async () => {
  await withServer(async (base) => {
    const c = client();
    const reply = await call(c, "api_request", { method: "POST", url: `${base}/upload-url` });
    const api = v.parse(API_RECEIPT_SCHEMA, JSON.parse(reply.result?.content?.[0]?.text ?? ""));

    // The agent still needs the signed URL to use it.
    expect(api.body).toContain("X-Amz-Signature=private-signature");

    const log = await readFile(join(root, api.file), "utf8");
    expect(log).not.toContain("private-");
    expect(log).toContain("X-Amz-Expires=900");
    expect(log).toContain("&amp;X-Amz-Signature=[REDACTED]");
    expect(log).toMatch(/^location: .*X-Amz-Credential=\[REDACTED\]/mu);
    expect(receipt(await call(c, "record_check", check("passed", [api.file]))).files).toEqual([
      api.file,
    ]);
  });
});

test.each(["edited", "invented", "transcript"])(
  "record_check refuses an %s request log and records nothing",
  async (kind) => {
    await withServer(async (base) => {
      const c = client();

      const api = v.parse(
        API_RECEIPT_SCHEMA,
        JSON.parse(
          (await call(c, "api_request", { method: "GET", url: `${base}/missing` })).result
            ?.content?.[0]?.text ?? "",
        ),
      );

      expect(api.status).toBe(404);
      let path = api.file;

      if (kind === "edited") {
        await writeFile(
          join(root, path),
          (await readFile(join(root, path), "utf8")).replace("404", "200"),
        );
      } else if (kind === "invented") {
        path = "diagnostics/api/999-GET-invented.http";
        await writeFile(join(root, path), "GET /boards\n\nHTTP 200 OK\n");
      } else {
        path = "diagnostics/curl.log";
        await writeFile(join(root, path), "> GET /boards\n< HTTP/1.1 200 OK\n{}\n");
      }

      const before = await journal();
      const text = refusal(await call(c, "record_check", check("passed", [path]))) ?? "";
      expect(JSON.parse(text)).toMatchObject({ error: "unverified_api_log", file: path });
      expect(text).toContain("Repeat the request with qa_checks.api_request");
      expect(await journal()).toBe(before);
    });
  },
);
