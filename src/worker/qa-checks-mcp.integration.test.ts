import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import {
  mkdtemp,
  mkdir,
  readFile,
  rm,
  writeFile,
  stat,
  symlink,
  chmod,
  utimes,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { afterEach, beforeEach, expect, test } from "vitest";
import * as v from "valibot";

/* eslint-disable no-await-in-loop -- Negative lifecycle probes must check the journal after each serialized request. */

/*
 * Failure inventory, tested at the actual subprocess boundary:
 * - Caller controls timestamps/roots; acknowledgement precedes durable capture interval.
 * - Overlapping/reused IDs, unmatched completions, notifications or concurrent calls mutate state.
 * - Restart loses pending state or accepts corrupt/truncated/nonchronological records.
 * - Future persisted clock causes manufactured historical time.
 * - Evidence bypasses runner ownership, escapes root, is missing/nonregular/symlink/internal.
 * - Configuration/journal is symlinked, public, nonregular, or unbounded.
 * - Framing is unbounded or private inputs/filesystem errors leak.
 * These are this server's independent lifecycle/artifact contracts, absent from backend
 * transport coverage. Tests use no private seams; the real journal is the workflow artifact.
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

type Arguments = Record<string, string | string[]>;

type Params = { protocolVersion?: string; name?: string; arguments?: Arguments };

const RECEIPT_SCHEMA = v.strictObject({
  event: v.picklist(["check_started", "check_completed"]),
  checkId: v.string(),
  recordedAt: v.pipe(v.string(), v.isoTimestamp()),
  evidence: v.optional(v.array(v.string())),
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

const start = (checkId = "check", method = "command") => ({
  checkId,
  name: "Verify capture",
  method,
  expected: "Captured bytes exist",
});

const complete = (checkId = "check", evidence: string[] = []) => ({
  checkId,
  status: "passed",
  observed: "Captured bytes exist",
  evidence,
});

async function call(c: ReturnType<typeof client>, name: string, args: Arguments) {
  return c.rpc("tools/call", { name, arguments: args });
}

function receipt(reply: Reply) {
  expect(reply.error).toBeUndefined();
  expect(reply.result?.isError).toBe(false);

  return v.parse(RECEIPT_SCHEMA, JSON.parse(reply.result?.content?.[0]?.text ?? "null"));
}

async function journal() {
  return readFile(join(root, "internal/qa-checks.jsonl"), "utf8");
}

function lines(records: object[]) {
  return records.map((record) => JSON.stringify(record)).join("\n") + "\n";
}

test("real MCP lifecycle durably brackets a real capture", async () => {
  const c = client();
  expect(
    (await c.rpc("initialize", { protocolVersion: "2025-03-26" })).result?.serverInfo?.name,
  ).toBe("qa_checks");
  c.child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  const tools = (await c.rpc("tools/list")).result?.tools;
  expect(tools?.map((tool) => tool.name)).toEqual(["start_check", "complete_check"]);

  for (const tool of tools ?? []) {
    expect(tool.inputSchema.additionalProperties).toBe(false);
    expect(tool.inputSchema.properties).not.toHaveProperty("recordedAt");
    expect(tool.inputSchema.properties).not.toHaveProperty("artifactRoot");
  }

  const before = Date.now();
  const started = receipt(await call(c, "start_check", start()));
  expect(JSON.parse((await journal()).trim())).toMatchObject(start());
  const captureBefore = Date.now();
  await writeFile(join(root, "capture.txt"), "independent real capture\n");
  const captureAfter = Date.now();
  const completed = receipt(await call(c, "complete_check", complete("check", ["capture.txt"])));
  expect(started).toEqual({
    event: "check_started",
    checkId: "check",
    recordedAt: started.recordedAt,
  });
  expect(completed.event).toBe("check_completed");
  expect(Date.parse(started.recordedAt)).toBeGreaterThanOrEqual(before);
  expect(Date.parse(started.recordedAt)).toBeLessThanOrEqual(captureBefore);
  expect(Date.parse(completed.recordedAt)).toBeGreaterThanOrEqual(captureAfter);
  expect(Date.parse(completed.recordedAt)).toBeLessThanOrEqual(Date.now());
  expect((await stat(join(root, "internal/qa-checks.jsonl"))).mode & 0o777).toBe(0o600);
  expect((await journal()).split("\n").filter(Boolean)).toHaveLength(2);
  await c.stop();
  expect(errors).toBe("");
  expect(output).not.toContain(root);
});

// Completion must freeze fresh command bytes before acknowledging the check.
// A live log growing later, stale/empty input or capture-dir substitution must
// not create an invalid or misleading final evidence package.
test("command completion freezes a fresh live log within the check interval", async () => {
  const c = client();
  const started = receipt(await call(c, "start_check", start("startup")));
  await mkdir(join(root, "runtime-logs"));
  const source = join(root, "runtime-logs/client.log");
  await writeFile(source, "Ready; HTTP health 200\n");

  const completed = receipt(
    await call(c, "complete_check", complete("startup", ["runtime-logs/client.log"])),
  );

  const capturedPath = completed.evidence?.[0];
  expect(capturedPath).toMatch(/^diagnostics\/command-captures\/[^/]+\/capture-1\.log$/);

  if (!capturedPath) {
    throw new Error("Expected runner-owned command capture");
  }

  const frozen = join(root, capturedPath);
  await writeFile(source, "Ready; HTTP health 200\nLater request logged\n");
  expect(await readFile(frozen, "utf8")).toBe("Ready; HTTP health 200\n");
  const capturedAt = Date.parse((await stat(frozen)).mtime.toISOString());
  expect(capturedAt).toBeGreaterThanOrEqual(Date.parse(started.recordedAt));
  expect(capturedAt).toBeLessThanOrEqual(Date.parse(completed.recordedAt));
  expect((await stat(frozen)).mode & 0o777).toBe(0o400);

  const completedEvent = v.parse(
    v.object({ evidence: v.array(v.string()) }),
    JSON.parse((await journal()).trim().split("\n")[1] ?? "null"),
  );

  expect(completedEvent.evidence).toEqual([capturedPath]);
  await c.stop();
  const resumed = client();
  expect((await resumed.rpc("ping")).result).toEqual({});
});

test.each(["stale", "empty", "oversized", "symlink-capture-root"])(
  "command snapshot refuses %s evidence without completing the journal",
  async (kind) => {
    const c = client();
    receipt(await call(c, "start_check", start()));
    const previous = await journal();
    await writeFile(join(root, "capture.log"), kind === "empty" ? "" : "fresh output");

    if (kind === "stale") {
      await utimes(join(root, "capture.log"), new Date(0), new Date(0));
    }

    if (kind === "oversized") {
      await writeFile(join(root, "capture.log"), Buffer.alloc(16 * 1024 * 1024 + 1));
    }

    if (kind === "symlink-capture-root") {
      await symlink(root, join(root, "diagnostics"));
    }

    expect(
      (await call(c, "complete_check", complete("check", ["capture.log"]))).result?.isError,
    ).toBe(true);
    expect(await journal()).toBe(previous);
  },
);

test("serialized calls reject invalid transitions and authored fields without journal mutation", async () => {
  const c = client();

  for (const args of [
    { ...start(), recordedAt: "2000-01-01T00:00:00.000Z" },
    { ...start(), path: root },
    { ...start(), name: " " },
    { ...start(), method: "other" },
  ]) {
    expect((await call(c, "start_check", args)).result?.isError).toBe(true);
    expect(await journal()).toBe("");
  }

  expect((await call(c, "complete_check", complete())).result?.isError).toBe(true);
  expect(await journal()).toBe("");
  receipt(await call(c, "start_check", start("check", "http")));
  const unchanged = await journal();

  const invalid = [
    ["start_check", start("overlap")],
    ["start_check", start()],
    ["complete_check", complete("wrong")],
    ["complete_check", { ...complete(), recordedAt: "2000-01-01T00:00:00.000Z" }],
    ["complete_check", { ...complete(), artifactRoot: root }],
    ["complete_check", { ...complete(), status: "unknown" }],
  ] as const;

  for (const [name, args] of invalid) {
    expect((await call(c, name, args)).result?.isError).toBe(true);
    expect(await journal()).toBe(unchanged);
  }

  c.child.stdin.write(
    JSON.stringify({
      jsonrpc: "2.0",
      method: "tools/call",
      params: { name: "complete_check", arguments: complete() },
    }) + "\n",
  );
  expect((await c.rpc("ping")).result).toEqual({});
  expect(await journal()).toBe(unchanged);

  const [completed, reuse] = await Promise.all([
    call(c, "complete_check", complete()),
    call(c, "start_check", start("check", "http")),
  ]);

  receipt(completed);
  expect(reuse.result?.isError).toBe(true);
  const finalized = await journal();
  expect((await call(c, "complete_check", complete())).result?.isError).toBe(true);
  expect(await journal()).toBe(finalized);
  receipt(await call(c, "start_check", start("new", "http")));
  receipt(await call(c, "complete_check", { ...complete("new"), status: "failed" }));
  receipt(await call(c, "start_check", start("blocked", "http")));
  receipt(await call(c, "complete_check", { ...complete("blocked"), status: "blocked" }));
});

test.each(["passed", "failed", "blocked"])(
  "command %s completion without evidence is refused and the check stays open",
  async (status) => {
    const c = client();
    receipt(await call(c, "start_check", start()));
    const previous = await journal();
    const refused = await call(c, "complete_check", { ...complete(), status });
    expect(refused.result?.isError).toBe(true);
    expect(refused.result?.content?.[0]?.text).toContain("command_evidence_required");
    expect(await journal()).toBe(previous);
    await writeFile(join(root, "capture.log"), "setup output\n");
    receipt(await call(c, "complete_check", { ...complete("check", ["capture.log"]), status }));
  },
);

test("restart recovers exact active state preserving previous timestamps/events", async () => {
  const first = client();
  receipt(await call(first, "start_check", start("pending", "http")));
  const previous = await journal();
  await first.stop();
  const second = client();
  expect((await call(second, "start_check", start("other"))).result?.isError).toBe(true);
  expect((await call(second, "complete_check", complete("wrong"))).result?.isError).toBe(true);
  receipt(await call(second, "complete_check", complete("pending")));
  expect((await journal()).startsWith(previous)).toBe(true);
  expect((await call(second, "start_check", start("pending"))).result?.isError).toBe(true);
});

test.each(["browser", "http", "command"])(
  "enforces %s evidence ownership and existing safe regular paths",
  async (method) => {
    await writeFile(join(root, "capture.txt"), "capture");
    await symlink(join(root, "capture.txt"), join(root, "linked.txt"));
    await mkdir(join(root, "directory"));
    await writeFile(join(root, "directory/capture.txt"), "nested capture");
    await symlink(root, join(root, "linked-directory"));
    const c = client();
    receipt(await call(c, "start_check", start("check", method)));
    await writeFile(join(root, "capture.txt"), "fresh capture during the active check");
    const previous = await journal();

    const paths =
      method === "command"
        ? [
            "../outside",
            "/absolute",
            "C:\\absolute",
            "missing",
            "linked.txt",
            "linked-directory/capture.txt",
            "directory",
            "directory\\capture.txt",
            "internal/qa-checks.jsonl",
          ]
        : ["capture.txt"];

    for (const path of paths) {
      expect((await call(c, "complete_check", complete("check", [path]))).result?.isError).toBe(
        true,
      );
      expect(await journal()).toBe(previous);
    }

    receipt(
      await call(
        c,
        "complete_check",
        complete("check", method === "command" ? ["capture.txt"] : []),
      ),
    );
  },
);

test.each([
  "invalid-json",
  "truncated",
  "unknown-field",
  "completion-first",
  "overlap",
  "duplicate",
  "reverse",
  "missing-method",
  "oversized",
])("startup refuses %s records without journal mutation or diagnostics", async (kind) => {
  await mkdir(join(root, "internal"));
  const a = { ...start(), event: "check_started", recordedAt: "2025-01-01T00:00:00.000Z" };
  const b = { ...complete(), event: "check_completed", recordedAt: "2025-01-01T00:00:01.000Z" };

  const content = {
    "invalid-json": "private-corrupt-record\n",
    truncated: JSON.stringify(a),
    "unknown-field": lines([{ ...a, privateSecret: "private-corrupt-record" }]),
    "completion-first": lines([b]),
    overlap: lines([a, { ...a, checkId: "other" }]),
    duplicate: lines([a, b, a]),
    reverse: lines([a, { ...b, recordedAt: "2024-01-01T00:00:00.000Z" }]),
    "missing-method": lines([{ ...a, method: undefined }]),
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
});

test("future persisted time refuses real-clock completion rather than inventing history", async () => {
  await mkdir(join(root, "internal"));

  const content =
    JSON.stringify({ ...start(), event: "check_started", recordedAt: "9999-01-01T00:00:00.000Z" }) +
    "\n";

  await writeFile(join(root, "internal/qa-checks.jsonl"), content, { mode: 0o600 });
  const c = client();
  expect((await call(c, "complete_check", complete())).result?.isError).toBe(true);
  expect(await journal()).toBe(content);
  expect(output + errors).not.toContain(root);
});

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
    (await call(c, "start_check", { ...start(), expected: "x".repeat(17000) })).result?.isError,
  ).toBe(true);
  receipt(await call(c, "start_check", start()));
  expect(output + errors).not.toContain("private-malformed-input");
  expect(errors).toBe("");
});
