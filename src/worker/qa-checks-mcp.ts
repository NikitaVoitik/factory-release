#!/usr/bin/env -S node --experimental-strip-types
/**
 * Attempt-scoped factory MCP. The trusted parent owns the artifact root and runs
 * one process per invocation; stdin backpressure serializes all journal mutations.
 */
import { constants, type Stats } from "node:fs";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, type FileHandle } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { once } from "node:events";
import * as v from "valibot";
import { QA_CHECK_EVENT_SCHEMA, QA_CHECK_JOURNAL_FILENAME } from "./qa-report.ts";

const FRAME_LIMIT = 64 * 1024;

const JOURNAL_LIMIT = 16 * 1024 * 1024;

const TEXT_LIMIT = 16 * 1024;

const COMMAND_CAPTURE_LIMIT = 16 * 1024 * 1024;

const startedFields = v.omit(QA_CHECK_EVENT_SCHEMA.options[0], ["event", "recordedAt"]);

const START_SCHEMA = v.strictObject({
  ...startedFields.entries,
  method: v.unwrap(startedFields.entries.method),
});

const COMPLETE_SCHEMA = v.omit(QA_CHECK_EVENT_SCHEMA.options[1], ["event", "recordedAt"]);

const RPC_SCHEMA = v.object({
  jsonrpc: v.literal("2.0"),
  id: v.optional(
    v.union([v.null(), v.pipe(v.string(), v.maxLength(128)), v.pipe(v.number(), v.finite())]),
  ),
  method: v.string(),
  params: v.optional(v.unknown()),
});

const CALL_SCHEMA = v.object({
  name: v.picklist(["start_check", "complete_check"]),
  arguments: v.unknown(),
});

const INITIALIZE_SCHEMA = v.object({
  protocolVersion: v.picklist(["2024-11-05", "2025-03-26", "2025-06-18"]),
});

type Event = v.InferOutput<typeof QA_CHECK_EVENT_SCHEMA>;

type Started = Extract<Event, { event: "check_started" }>;

type RpcId = string | number | null;

type CheckInput =
  | (v.InferOutput<typeof START_SCHEMA> & { event: "check_started" })
  | (v.InferOutput<typeof COMPLETE_SCHEMA> & { event: "check_completed" });

type McpResult =
  | {
      protocolVersion: string;
      capabilities: { tools: object };
      serverInfo: { name: string; version: string };
    }
  | { tools: typeof TOOLS }
  | { content: { type: "text"; text: string }[]; isError: boolean }
  | Record<string, never>;

type RpcReply = { jsonrpc: "2.0"; id: RpcId } & (
  { result: McpResult } | { error: { code: number; message: string } }
);

class SafeFailure extends Error {}

function fail(code: string): never {
  throw new SafeFailure(code);
}

function bounded(
  value: v.InferOutput<typeof START_SCHEMA> | v.InferOutput<typeof COMPLETE_SCHEMA>,
) {
  const text = "expected" in value ? [value.name, value.expected] : [value.observed];
  const paths = "evidence" in value ? value.evidence : [];

  if (
    value.checkId.length > 128 ||
    text.some((field) => field.length > TEXT_LIMIT) ||
    paths.length > 32 ||
    paths.some((path) => path.length > 512)
  ) {
    fail("invalid_arguments");
  }
}

const textProperty = { type: "string", minLength: 1, maxLength: TEXT_LIMIT };

const TOOLS = [
  {
    name: "start_check",
    description:
      "Start one QA check before action or capture. Factory records the real start time.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["checkId", "name", "method", "expected"],
      properties: {
        checkId: { ...textProperty, maxLength: 128 },
        name: textProperty,
        method: { type: "string", enum: START_SCHEMA.entries.method.options },
        expected: textProperty,
      },
    },
  },
  {
    name: "complete_check",
    description:
      "Complete the active check after action/capture. Browser and HTTP evidence is runner-owned. Command checks, including setup, require evidence: supply fresh nonempty relative log files; Factory freezes their current bytes and returns the saved evidence paths.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["checkId", "status", "observed"],
      properties: {
        checkId: { ...textProperty, maxLength: 128 },
        status: { type: "string", enum: COMPLETE_SCHEMA.entries.status.options },
        observed: textProperty,
        evidence: { type: "array", maxItems: 32, items: { type: "string", maxLength: 512 } },
      },
    },
  },
];

function sameFile(a: Stats, b: Stats) {
  return a.dev === b.dev && a.ino === b.ino;
}

async function directory(path: string) {
  const info = await lstat(path);

  if (!info.isDirectory() || info.isSymbolicLink()) {
    fail("journal_unavailable");
  }

  return info;
}

async function syncDirectory(path: string) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);

  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

class Journal {
  readonly root: string;
  readonly internal: string;
  readonly path: string;
  readonly handle: FileHandle;
  readonly rootInfo: Stats;
  readonly internalInfo: Stats;
  readonly fileInfo: Stats;
  private length: number;
  private lastTime = -Infinity;
  private active: Started | undefined;
  private readonly used = new Set<string>();
  private unavailable = false;

  constructor(
    root: string,
    handle: FileHandle,
    rootInfo: Stats,
    internalInfo: Stats,
    fileInfo: Stats,
  ) {
    this.root = root;
    this.internal = join(root, "internal");
    this.path = join(root, QA_CHECK_JOURNAL_FILENAME);
    this.handle = handle;
    this.rootInfo = rootInfo;
    this.internalInfo = internalInfo;
    this.fileInfo = fileInfo;
    this.length = fileInfo.size;
  }

  static async load() {
    const supplied = process.env.FACTORY_QA_ARTIFACT_DIR;

    if (!supplied || !isAbsolute(supplied)) {
      fail("configuration_unavailable");
    }

    const root = resolve(supplied);
    const rootInfo = await directory(root);
    const internal = join(root, "internal");
    await mkdir(internal, { recursive: true, mode: 0o700 });
    const internalInfo = await directory(internal);

    const handle = await open(
      join(root, QA_CHECK_JOURNAL_FILENAME),
      constants.O_RDWR |
        constants.O_APPEND |
        constants.O_CREAT |
        constants.O_NOFOLLOW |
        constants.O_NONBLOCK,
      0o600,
    );

    try {
      const fileInfo = await handle.stat();
      const journal = new Journal(root, handle, rootInfo, internalInfo, fileInfo);
      await journal.verifyFile();
      // Bounded read, including growth between stat and read. Never trim or repair input.
      const buffer = Buffer.alloc(JOURNAL_LIMIT + 1);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);

      if (bytesRead > JOURNAL_LIMIT || bytesRead !== fileInfo.size) {
        fail("journal_unavailable");
      }

      const text = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, bytesRead));

      if (text && !text.endsWith("\n")) {
        fail("journal_unavailable");
      }

      for (const line of text ? text.slice(0, -1).split("\n") : []) {
        if (Buffer.byteLength(line) > FRAME_LIMIT) {
          fail("journal_unavailable");
        }

        const event = v.parse(QA_CHECK_EVENT_SCHEMA, JSON.parse(line));
        journal.validate(event);

        if (event.event === "check_completed") {
          // eslint-disable-next-line no-await-in-loop -- Replay and validate events in durable order.
          await journal.evidence(event.evidence);
        }

        journal.remember(event);
      }

      // Persist file and directory entries before accepting requests, including a new journal.
      await handle.sync();
      await syncDirectory(internal);
      await syncDirectory(root);

      return journal;
    } catch (error) {
      await handle.close();
      throw error;
    }
  }

  private async verifyFile() {
    const current = await this.handle.stat();

    if (
      !current.isFile() ||
      (current.mode & 0o077) !== 0 ||
      current.nlink !== 1 ||
      !process.getuid ||
      current.uid !== process.getuid() ||
      current.size > JOURNAL_LIMIT ||
      current.size !== this.length ||
      !sameFile(current, this.fileInfo) ||
      !sameFile(current, await lstat(this.path)) ||
      !sameFile(this.rootInfo, await directory(this.root)) ||
      !sameFile(this.internalInfo, await directory(this.internal))
    ) {
      fail("journal_unavailable");
    }
  }

  private validate(event: Event) {
    const fields =
      event.event === "check_started"
        ? v.parse(START_SCHEMA, {
            checkId: event.checkId,
            name: event.name,
            method: event.method,
            expected: event.expected,
          })
        : v.parse(COMPLETE_SCHEMA, {
            checkId: event.checkId,
            status: event.status,
            observed: event.observed,
            evidence: event.evidence,
          });

    bounded(fields);

    if (Date.parse(event.recordedAt) < this.lastTime) {
      fail("clock_out_of_order");
    }

    if (
      event.event === "check_started"
        ? this.active !== undefined || this.used.has(event.checkId)
        : this.active?.checkId !== event.checkId
    ) {
      fail("invalid_lifecycle");
    }
  }

  private remember(event: Event) {
    this.lastTime = Date.parse(event.recordedAt);

    if (event.event === "check_started") {
      this.used.add(event.checkId);
      this.active = event;
    } else {
      this.active = undefined;
    }
  }

  private async evidence(paths: string[]) {
    if (this.active?.method !== "command" && paths.length) {
      fail("evidence_unavailable");
    }

    for (const path of paths) {
      const parts = path.split("/");

      if (
        path.includes("\\") ||
        parts.some((part) => !part || part === "." || part === ".." || part.includes("\0")) ||
        parts[0].toLowerCase() === "internal"
      ) {
        fail("evidence_unavailable");
      }

      let current = this.root;

      for (const [index, part] of parts.entries()) {
        current = join(current, part);
        // eslint-disable-next-line no-await-in-loop -- Each ancestor must be checked before descending.
        const info = await lstat(current);

        if (
          info.isSymbolicLink() ||
          (index === parts.length - 1 ? !info.isFile() : !info.isDirectory())
        ) {
          fail("evidence_unavailable");
        }
      }
    }
  }

  private async snapshotCommands(paths: string[]): Promise<string[]> {
    if (!paths.length) {
      return [];
    }

    const startedAt = Date.parse(this.active?.recordedAt ?? "");
    const parent = join(this.root, "diagnostics");
    const captures = join(parent, "command-captures");

    for (const path of [parent, captures]) {
      try {
        // eslint-disable-next-line no-await-in-loop -- Validate each ancestor before descending.
        await mkdir(path, { mode: 0o700 });
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) {
          throw error;
        }
      }

      // eslint-disable-next-line no-await-in-loop -- Never follow an existing capture-root symlink.
      await directory(path);
    }

    const captureId = randomUUID();
    const target = join(captures, captureId);
    await mkdir(target, { mode: 0o700 });
    const saved: string[] = [];

    for (const [index, path] of paths.entries()) {
      // eslint-disable-next-line no-await-in-loop -- Bound and freeze each source before opening the next.
      const source = await open(
        join(this.root, path),
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );

      try {
        // eslint-disable-next-line no-await-in-loop -- Source identity and bounds precede its read.
        const info = await source.stat();
        const modifiedAt = Date.parse(info.mtime.toISOString());

        if (
          !info.isFile() ||
          info.size === 0 ||
          info.size > COMMAND_CAPTURE_LIMIT ||
          modifiedAt < startedAt ||
          modifiedAt > Date.now()
        ) {
          fail("evidence_unavailable");
        }

        const bytes = Buffer.alloc(info.size);
        let offset = 0;

        while (offset < bytes.length) {
          // eslint-disable-next-line no-await-in-loop -- A log may grow; freeze only the bounded bytes observed at capture start.
          const read = await source.read(bytes, offset, bytes.length - offset, offset);

          if (read.bytesRead === 0) {
            fail("evidence_unavailable");
          }

          offset += read.bytesRead;
        }

        // eslint-disable-next-line no-await-in-loop -- Revalidate public paths after reading without following substituted ancestors.
        await this.evidence([path]);
        const relative = `diagnostics/command-captures/${captureId}/capture-${index + 1}.log`;

        // eslint-disable-next-line no-await-in-loop -- Exclusive creation preserves each receipt's ownership.
        const snapshot = await open(
          join(this.root, relative),
          constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
          0o600,
        );

        try {
          // eslint-disable-next-line no-await-in-loop -- Durable receipt bytes must precede completion acknowledgement.
          await snapshot.writeFile(bytes);
          // eslint-disable-next-line no-await-in-loop -- Keep a completed receipt read-only for later review.
          await snapshot.chmod(0o400);
          // eslint-disable-next-line no-await-in-loop -- Flush the receipt before recording completion.
          await snapshot.sync();
        } finally {
          // eslint-disable-next-line no-await-in-loop -- Close each receipt before the next capture.
          await snapshot.close();
        }

        saved.push(relative);
      } finally {
        // eslint-disable-next-line no-await-in-loop -- Release source handles even when capture fails.
        await source.close();
      }
    }

    await syncDirectory(target);

    return saved;
  }

  async record(input: CheckInput) {
    if (this.unavailable) {
      fail("journal_unavailable");
    }

    bounded(input);

    let event = v.parse(QA_CHECK_EVENT_SCHEMA, {
      ...input,
      recordedAt: new Date().toISOString(),
    });

    this.validate(event);

    if (event.event === "check_completed") {
      // The evidence package requires a command log; refuse now while the check can still attach one.
      if (this.active?.method === "command" && event.evidence.length === 0) {
        fail("command_evidence_required");
      }

      try {
        await this.evidence(event.evidence);

        if (this.active?.method === "command") {
          event = {
            ...event,
            evidence: await this.snapshotCommands(event.evidence),
            recordedAt: new Date().toISOString(),
          };
          this.validate(event);
        }
      } catch {
        fail("evidence_unavailable");
      }
    }

    const line = JSON.stringify(event) + "\n";
    const bytes = Buffer.byteLength(line);

    if (bytes > FRAME_LIMIT || this.length + bytes > JOURNAL_LIMIT) {
      fail("journal_limit");
    }

    try {
      await this.verifyFile();
      await this.handle.appendFile(line, "utf8");
      await this.handle.sync();
    } catch {
      // A failed/partial append or sync is ambiguous; never acknowledge or continue writing.
      this.unavailable = true;
      fail("journal_unavailable");
    }

    this.length += bytes;
    this.remember(event);

    const receipt = {
      checkId: event.checkId,
      recordedAt: event.recordedAt,
      event: event.event,
    };

    return event.event === "check_completed" && event.evidence.length
      ? { ...receipt, evidence: event.evidence }
      : receipt;
  }
}

async function write(value: RpcReply) {
  if (!process.stdout.write(JSON.stringify(value) + "\n")) {
    await once(process.stdout, "drain");
  }
}

async function rpcError(id: RpcId, code: number, message: string) {
  await write({ jsonrpc: "2.0", id, error: { code, message } });
}

async function frame(line: Buffer, journal: Journal) {
  let decoded: unknown;

  try {
    decoded = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(line));
  } catch {
    await rpcError(null, -32700, "Parse error");

    return;
  }

  const parsed = v.safeParse(RPC_SCHEMA, decoded);

  if (!parsed.success) {
    await rpcError(null, -32600, "Invalid request");

    return;
  }

  const message = parsed.output;

  // Notifications never reply and never execute lifecycle mutations.
  if (message.id === undefined) {
    return;
  }

  let result: McpResult;

  if (message.method === "initialize") {
    const initialized = v.safeParse(INITIALIZE_SCHEMA, message.params);
    result = {
      protocolVersion: initialized.success ? initialized.output.protocolVersion : "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: "qa_checks", version: "1.0.0" },
    };
  } else if (message.method === "ping") {
    result = {};
  } else if (message.method === "tools/list") {
    result = { tools: TOOLS };
  } else if (message.method === "tools/call") {
    const call = v.safeParse(CALL_SCHEMA, message.params);

    if (!call.success) {
      await rpcError(message.id, -32602, "Invalid params");

      return;
    }

    try {
      const input =
        call.output.name === "start_check"
          ? { ...v.parse(START_SCHEMA, call.output.arguments), event: "check_started" as const }
          : {
              ...v.parse(COMPLETE_SCHEMA, call.output.arguments),
              event: "check_completed" as const,
            };

      const receipt = await journal.record(input);
      result = { content: [{ type: "text", text: JSON.stringify(receipt) }], isError: false };
    } catch (error) {
      result = {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              error:
                error instanceof SafeFailure
                  ? error.message
                  : error instanceof v.ValiError
                    ? "invalid_arguments"
                    : "check_unavailable",
            }),
          },
        ],
        isError: true,
      };
    }
  } else {
    await rpcError(message.id, -32601, "Method not found");

    return;
  }

  await write({ jsonrpc: "2.0", id: message.id, result });
}

async function main() {
  const journal = await Journal.load();

  try {
    let pending = Buffer.alloc(0);
    let oversized = false;

    for await (const chunk of process.stdin) {
      if (!Buffer.isBuffer(chunk)) {
        fail("invalid_transport");
      }

      let start = 0;

      while (start < chunk.length) {
        const newline = chunk.indexOf(10, start);
        const end = newline === -1 ? chunk.length : newline;
        const part = chunk.subarray(start, end);

        if (!oversized) {
          if (pending.length + part.length > FRAME_LIMIT) {
            pending = Buffer.alloc(0);
            oversized = true;
          } else {
            pending = Buffer.concat([pending, part]);
          }
        }

        if (newline === -1) {
          break;
        }

        if (oversized) {
          // eslint-disable-next-line no-await-in-loop -- Respect stdout backpressure without queuing frames.
          await rpcError(null, -32600, "Frame too large");
        } else if (pending.length) {
          // eslint-disable-next-line no-await-in-loop -- Serialize calls and durable appends.
          await frame(pending, journal);
        }

        pending = Buffer.alloc(0);
        oversized = false;
        start = newline + 1;
      }
    }

    if (pending.length || oversized) {
      await rpcError(null, -32700, "Incomplete frame");
    }
  } finally {
    await journal.handle.close();
  }
}

process.stdout.on("error", () => {
  process.exitCode = 1;
  process.stdin.destroy();
});

main().catch(() => {
  // Protocol stdout only; never publish caller text, paths, journal contents, or raw exceptions.
  process.exitCode = 1;
  process.stdin.destroy();
});
