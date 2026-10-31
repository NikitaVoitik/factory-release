#!/usr/bin/env -S node --experimental-strip-types
/**
 * Attempt-scoped factory MCP. The trusted parent owns the artifact root and runs
 * one process per invocation; stdin backpressure serializes all journal mutations.
 */
import { createHash } from "node:crypto";
import { constants, openAsBlob, type Stats } from "node:fs";
import { lstat, mkdir, open, readdir, readFile, type FileHandle } from "node:fs/promises";
import { basename, extname, isAbsolute, join, relative, resolve } from "node:path";
import { once } from "node:events";
import * as v from "valibot";
import {
  QA_API_REQUEST_RECORDED_SCHEMA,
  QA_CHECK_EVENT_SCHEMA,
  QA_CHECK_JOURNAL_FILENAME,
  QA_CHECK_RECORDED_SCHEMA,
} from "./qa-report.ts";

const FRAME_LIMIT = 64 * 1024;

const JOURNAL_LIMIT = 16 * 1024 * 1024;

const TEXT_LIMIT = 16 * 1024;

// Playwright MCP saves screenshots here; finalization later moves them to screenshots/.
const PLAYWRIGHT_OUTPUT_DIRECTORY = "internal/playwright-output";

// Only api_request writes here; record_check accepts these logs only unchanged.
const API_LOG_DIRECTORY = "diagnostics/api";

const SCREENSHOT_EXTENSIONS = new Set([".jpeg", ".jpg", ".png", ".webp"]);

const LOGGED_BODY_LIMIT = 1024 * 1024;

const REPLY_BODY_LIMIT = 16 * 1024;

const UPLOAD_LIMIT = 1024 * 1024 * 1024;

// A hand-written request transcript: curl -i/-v status lines or our own log's.
const HTTP_TRANSCRIPT = /^(?:< )?HTTP(?:\/[\d.]+)? \d{3}\b/mu;

const SENSITIVE_HEADER =
  /^(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-amz-security-token)$/iu;

const SENSITIVE_QUERY = /sig|token|key|secret|credential|password|code|auth/iu;

const TEXT_CONTENT = /json|text|xml|javascript|x-www-form-urlencoded|graphql/iu;

const METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"] as const;

const RECORD_SCHEMA = v.omit(QA_CHECK_RECORDED_SCHEMA, [
  "event",
  "checkId",
  "startedAt",
  "recordedAt",
]);

const RPC_SCHEMA = v.object({
  jsonrpc: v.literal("2.0"),
  id: v.optional(
    v.union([v.null(), v.pipe(v.string(), v.maxLength(128)), v.pipe(v.number(), v.finite())]),
  ),
  method: v.string(),
  params: v.optional(v.unknown()),
});

// The agent calls them files; the journal and report call them evidence.
// Paths are normalized and checked before they become evidence.
const RECORD_ARGUMENTS_SCHEMA = v.strictObject({
  ...v.omit(RECORD_SCHEMA, ["evidence", "retryOf"]).entries,
  retryOf: v.optional(v.pipe(v.string(), v.regex(/^[1-9]\d{0,5}$/u))),
  files: v.optional(v.pipe(v.array(v.pipe(v.string(), v.maxLength(1024))), v.maxLength(32)), []),
});

const API_ARGUMENTS_SCHEMA = v.pipe(
  v.strictObject({
    method: v.picklist(METHODS),
    url: v.pipe(v.string(), v.maxLength(8192)),
    headers: v.optional(
      v.pipe(
        v.record(
          v.pipe(v.string(), v.regex(/^[!#$%&'*+.^`|~\w-]{1,128}$/u)),
          v.pipe(v.string(), v.maxLength(16_384)),
        ),
        v.check((headers) => Object.keys(headers).length <= 32),
      ),
      {},
    ),
    body: v.optional(v.pipe(v.string(), v.maxLength(48 * 1024))),
    bodyFile: v.optional(v.pipe(v.string(), v.maxLength(1024))),
  }),
  v.check((value) => value.body === undefined || value.bodyFile === undefined),
);

const CALL_SCHEMA = v.object({
  name: v.picklist(["record_check", "api_request"]),
  arguments: v.unknown(),
});

const INITIALIZE_SCHEMA = v.object({
  protocolVersion: v.picklist(["2024-11-05", "2025-03-26", "2025-06-18"]),
});

type Event = v.InferOutput<typeof QA_CHECK_EVENT_SCHEMA>;

type RecordInput = v.InferOutput<typeof RECORD_ARGUMENTS_SCHEMA>;

type ApiInput = v.InferOutput<typeof API_ARGUMENTS_SCHEMA>;

type RpcId = string | number | null;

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

const MESSAGES = new Map([
  ["invalid_arguments", "The arguments do not match the tool's input schema."],
  [
    "file_unavailable",
    "Each file must be an existing regular file in the artifact directory outside internal/, or a screenshot that browser_take_screenshot saved. Fix the list and call record_check again.",
  ],
  [
    "unverified_api_log",
    "This request log was not written by qa_checks.api_request, or it changed afterwards. Repeat the request with qa_checks.api_request and attach the file it returns, then call record_check again.",
  ],
  ["invalid_url", "The URL must be an absolute http or https URL without credentials."],
  ["body_file_unavailable", "bodyFile must be an existing regular file of at most 1 GiB."],
  ["unknown_check", "retryOf must be the number of a check you already recorded."],
  [
    "already_retried",
    "That check was already retried. Set retryOf to the newest check in the chain, given in file.",
  ],
]);

const ERROR_CAUSE_SCHEMA = v.object({ cause: v.object({ code: v.string() }) });

type ApiReply = {
  file: string;
  status: number | null;
  statusText: string;
  headers: Record<string, string>;
  body: string;
  bodyBytes: number;
  bodyTruncated: boolean;
  durationMs: number;
  error?: string;
};

type Refusal = { error: string; file?: string; message?: string };

class SafeFailure extends Error {
  readonly detail: string | undefined;
  constructor(code: string, detail?: string) {
    super(code);
    this.detail = detail;
  }
}

function fail(code: string, detail?: string): never {
  throw new SafeFailure(code, detail);
}

function bounded(value: RecordInput) {
  if ([value.name, value.expected, value.observed].some((field) => field.length > TEXT_LIMIT)) {
    fail("invalid_arguments");
  }
}

const textProperty = { type: "string", minLength: 1, maxLength: TEXT_LIMIT };

const TOOLS = [
  {
    name: "record_check",
    description:
      "Record one QA check right after you finish it, before starting the next. Factory numbers it and stamps the time. In files, list the screenshots that show the result (the names browser_take_screenshot returned), the api_request log for each API call the check relies on, and any other logs you saved in the artifact directory. Request logs must come from api_request; other HTTP transcripts are rejected.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["name", "expected", "status", "observed"],
      properties: {
        name: textProperty,
        expected: textProperty,
        status: { type: "string", enum: RECORD_SCHEMA.entries.status.options },
        observed: textProperty,
        files: {
          type: "array",
          maxItems: 32,
          items: { type: "string", maxLength: 1024 },
          description:
            "Screenshot names such as page-2026-01-01T10-00-00-000Z.png, api_request logs such as diagnostics/api/001-GET-api-boards.http, or other paths relative to the artifact directory.",
        },
        retryOf: {
          type: "string",
          description:
            "Number of an earlier check this one repeats, when that check's result was wrong because of a mistake in how you ran it. Only the newest check in a retry chain decides the outcome; the earlier result stays in the report.",
        },
      },
    },
  },
  {
    name: "api_request",
    description:
      "Make one HTTP request and save a log of it that record_check can verify. Returns the full status, headers and body. Use it for every API call you want as check evidence; curl output cannot be attached. Pass credentials in headers (Factory blanks them in the log). For uploads, give the file path in bodyFile.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["method", "url"],
      properties: {
        method: { type: "string", enum: METHODS },
        url: { type: "string", description: "Absolute http(s) URL, including any query string." },
        headers: { type: "object", additionalProperties: { type: "string" } },
        body: { type: "string", description: "Request body text, up to 48 KiB." },
        bodyFile: {
          type: "string",
          description: "Path of a file to send as the body, up to 1 GiB. Not with body.",
        },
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

function sha256(bytes: Buffer | string) {
  return createHash("sha256").update(bytes).digest("hex");
}

function loggedUrl(url: URL) {
  const copy = new URL(url);

  for (const name of new Set(copy.searchParams.keys())) {
    if (SENSITIVE_QUERY.test(name)) {
      copy.searchParams.set(name, "[REDACTED]");
    }
  }

  return copy.href.replaceAll("%5BREDACTED%5D", "[REDACTED]");
}

// URLs inside logged text, such as signed upload links in a response body.
// Plain, JSON-escaped and HTML-escaped separators all occur.
const QUERY_PARAMETER = /([?&]|\\u0026|&amp;)([\w.~%-]+)=([^&#\s"'<>\\]+)/gu;

function loggedText(text: string) {
  return text.replace(QUERY_PARAMETER, (whole, separator: string, name: string) =>
    SENSITIVE_QUERY.test(name) ? `${separator}${name}=[REDACTED]` : whole,
  );
}

function loggedHeader(name: string, value: string) {
  if (!SENSITIVE_HEADER.test(name)) {
    return loggedText(value);
  }

  const scheme = /^(bearer|basic|token)\s/iu.exec(value)?.[1];

  return scheme ? `${scheme} [REDACTED]` : "[REDACTED]";
}

function isBinary(bytes: Buffer, contentType: string | null) {
  return (
    !TEXT_CONTENT.test(contentType ?? "") &&
    new TextDecoder("utf-8", { fatal: false }).decode(bytes).includes("\uFFFD")
  );
}

async function readLimited(response: Response, limit: number) {
  const reader = response.body?.getReader();
  const chunks: Buffer[] = [];
  let length = 0;
  let truncated = false;

  if (!reader) {
    return { bytes: Buffer.alloc(0), truncated };
  }

  try {
    for (;;) {
      // eslint-disable-next-line no-await-in-loop -- Consume one chunk at a time to bound memory.
      const { done, value } = await reader.read();

      if (done) {
        break;
      }

      if (length + value.byteLength > limit) {
        chunks.push(Buffer.from(value.subarray(0, limit - length)));
        length = limit;
        truncated = true;
        break;
      }

      chunks.push(Buffer.from(value));
      length += value.byteLength;
    }
  } finally {
    await reader.cancel();
  }

  return { bytes: Buffer.concat(chunks), truncated };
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
  private count = 0;
  private requests = 0;
  private readonly apiLogs = new Map<string, string>();
  // Check number -> the check that retried it.
  private readonly retried = new Map<string, string>();
  private lastTime: number;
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
    // The first check covers everything captured since this invocation began.
    this.lastTime = Date.now();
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

        // A resumed invocation continues numbering and keeps earlier request logs.
        journal.remember(v.parse(QA_CHECK_EVENT_SCHEMA, JSON.parse(line)));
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

  private remember(event: Event) {
    if (event.event === "api_request_recorded") {
      this.requests = Math.max(this.requests, Number(event.requestId) || 0);
      this.apiLogs.set(event.file, event.sha256);

      return;
    }

    this.count += 1;

    if (event.retryOf !== undefined) {
      this.retried.set(event.retryOf, event.checkId);
    }

    this.lastTime = Math.max(this.lastTime, Date.parse(event.recordedAt));
  }

  private async append(event: Event) {
    if (this.unavailable) {
      fail("journal_unavailable");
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
  }

  /** Every component must be a real directory, and the last a regular file. */
  private async regularFile(path: string, code: string) {
    const parts = path.split("/");

    if (
      path.includes("\\") ||
      parts.some((part) => !part || part === "." || part === ".." || part.includes("\0"))
    ) {
      fail(code, path);
    }

    let current = this.root;

    for (const [index, part] of parts.entries()) {
      current = join(current, part);
      let info: Stats;

      try {
        // eslint-disable-next-line no-await-in-loop -- Each ancestor must be checked before descending.
        info = await lstat(current);
      } catch {
        fail(code, path);
      }

      if (
        info.isSymbolicLink() ||
        (index === parts.length - 1 ? !info.isFile() : !info.isDirectory())
      ) {
        fail(code, path);
      }
    }

    return current;
  }

  /**
   * Normalizes attached files into evidence paths. Screenshots may be named as
   * browser_take_screenshot returned them; request logs must match api_request.
   */
  private async files(paths: readonly string[]) {
    const evidence: string[] = [];

    for (const supplied of paths) {
      const inside = isAbsolute(supplied) ? relative(this.root, supplied) : supplied;
      let path = inside.replaceAll("\\", "/").replace(/^\.\//u, "");

      if (
        SCREENSHOT_EXTENSIONS.has(extname(path).toLowerCase()) &&
        (!path.includes("/") || path.includes("playwright-output/"))
      ) {
        path = `${PLAYWRIGHT_OUTPUT_DIRECTORY}/${basename(path)}`;
        // eslint-disable-next-line no-await-in-loop -- Files are checked one at a time.
        await this.regularFile(path, "file_unavailable");
      } else {
        if (path.split("/")[0]?.toLowerCase() === "internal") {
          fail("file_unavailable", supplied);
        }

        // eslint-disable-next-line no-await-in-loop -- Files are checked one at a time.
        const absolute = await this.regularFile(path, "file_unavailable");

        if (path.startsWith(`${API_LOG_DIRECTORY}/`)) {
          // eslint-disable-next-line no-await-in-loop -- Files are checked one at a time.
          if (this.apiLogs.get(path) !== sha256(await readFile(absolute))) {
            fail("unverified_api_log", path);
          }
          // eslint-disable-next-line no-await-in-loop -- Files are checked one at a time.
        } else if (await looksLikeHttpTranscript(absolute)) {
          fail("unverified_api_log", path);
        }
      }

      if (!evidence.includes(path)) {
        evidence.push(path);
      }
    }

    return evidence;
  }

  /** Screenshot names saved since the previous check; shown to the agent, not trusted. */
  private async screenshots(since: number, until: number): Promise<string[]> {
    const output = join(this.root, PLAYWRIGHT_OUTPUT_DIRECTORY);
    let entries: string[];

    try {
      entries = await readdir(output, { recursive: true });
    } catch {
      return [];
    }

    const found = await Promise.all(
      entries
        .filter((entry) => SCREENSHOT_EXTENSIONS.has(extname(entry).toLowerCase()))
        .map(async (entry) => {
          try {
            const info = await lstat(join(output, entry));
            const modified = info.mtime.getTime();

            return info.isFile() && modified > since && modified <= until ? [entry] : [];
          } catch {
            return [];
          }
        }),
    );

    return found.flat().toSorted();
  }

  async record(input: RecordInput) {
    bounded(input);
    const { files, retryOf, ...fields } = input;

    if (retryOf !== undefined) {
      if (Number(retryOf) > this.count) {
        fail("unknown_check");
      }

      const newer = this.retried.get(retryOf);

      if (newer !== undefined) {
        fail("already_retried", newer);
      }
    }

    const evidence = await this.files(files);
    const now = Math.max(Date.now(), this.lastTime);
    const since = this.lastTime;

    const event = v.parse(QA_CHECK_RECORDED_SCHEMA, {
      event: "check_recorded",
      checkId: String(this.count + 1),
      startedAt: new Date(since).toISOString(),
      recordedAt: new Date(now).toISOString(),
      ...fields,
      evidence,
      retryOf,
    });

    await this.append(event);

    const attached = new Set(
      evidence
        .filter((path) => path.startsWith(`${PLAYWRIGHT_OUTPUT_DIRECTORY}/`))
        .map((path) => basename(path)),
    );

    const unattached = (await this.screenshots(since, now)).filter(
      (name) => !attached.has(basename(name)),
    );

    return {
      check: event.checkId,
      status: event.status,
      files: evidence,
      unattachedScreenshots: unattached,
      note:
        event.status !== "passed" || attached.size > 0
          ? undefined
          : unattached.length > 0
            ? "Screenshots taken since the previous check were not attached. Name the ones that show a check in its files."
            : "No screenshot is attached. If this was a UI check, take one and name it in files.",
    };
  }

  /** One HTTP request for the agent, logged under diagnostics/api/ and journaled by hash. */
  async apiRequest(input: ApiInput) {
    let url: URL;

    try {
      url = new URL(input.url);
    } catch {
      fail("invalid_url");
    }

    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
      fail("invalid_url");
    }

    let body: Blob | string | undefined = input.body;
    let bodyDescription = input.body ?? "";

    if (input.bodyFile !== undefined) {
      const path = isAbsolute(input.bodyFile) ? input.bodyFile : join(this.root, input.bodyFile);
      let info: Stats;

      try {
        info = await lstat(path);
      } catch {
        fail("body_file_unavailable");
      }

      if (!info.isFile() || info.size > UPLOAD_LIMIT) {
        fail("body_file_unavailable");
      }

      body = await openAsBlob(path);
      const preview = info.size <= 48 * 1024 ? await readFile(path) : null;

      bodyDescription =
        preview && !preview.toString("utf8").includes("\uFFFD")
          ? preview.toString("utf8")
          : `<${info.size} bytes from ${basename(path)}>`;
    }

    const number = this.requests + 1;
    const startedAt = new Date();
    let status: number | null = null;
    let statusText = "";
    let headers: [string, string][] = [];
    let responseBody = { bytes: Buffer.alloc(0), truncated: false };
    let error: string | undefined;

    try {
      const response = await fetch(url, {
        method: input.method,
        headers: input.headers,
        body,
        redirect: "manual",
        signal: AbortSignal.timeout(input.bodyFile === undefined ? 120_000 : 900_000),
      });

      status = response.status;
      statusText = response.statusText;
      headers = [...response.headers.entries()];
      responseBody = await readLimited(response, LOGGED_BODY_LIMIT);
    } catch (caught) {
      const network = v.safeParse(ERROR_CAUSE_SCHEMA, caught);

      error = network.success
        ? network.output.cause.code
        : caught instanceof Error
          ? caught.name
          : "request_failed";
    }

    const finishedAt = new Date();
    const contentType = headers.find(([name]) => name === "content-type")?.[1] ?? null;
    const binary = isBinary(responseBody.bytes, contentType);
    const text = new TextDecoder("utf-8", { fatal: false }).decode(responseBody.bytes);

    const responseText = binary
      ? `<${responseBody.bytes.length} bytes of binary data>`
      : responseBody.truncated
        ? `${text}\n<truncated after ${responseBody.bytes.length} bytes>`
        : text;

    const log = [
      `# Recorded by Factory qa_checks.api_request #${number}`,
      `# Started ${startedAt.toISOString()}, finished ${finishedAt.toISOString()} (${
        finishedAt.getTime() - startedAt.getTime()
      } ms)`,
      "",
      `${input.method} ${loggedUrl(url)}`,
      ...Object.entries(input.headers).map(
        ([name, value]) => `${name}: ${loggedHeader(name, value)}`,
      ),
      "",
      loggedText(bodyDescription),
      "",
      status === null ? `REQUEST FAILED ${error}` : `HTTP ${status} ${statusText}`.trimEnd(),
      ...headers.map(([name, value]) => `${name}: ${loggedHeader(name, value)}`),
      "",
      loggedText(responseText),
      "",
    ].join("\n");

    const slug = `${url.hostname}${url.pathname}`
      .toLowerCase()
      .replace(/[^a-z0-9]+/gu, "-")
      .replace(/^-|-$/gu, "")
      .slice(0, 60);

    const file = `${API_LOG_DIRECTORY}/${String(number).padStart(3, "0")}-${input.method}-${slug}.http`;
    await mkdir(join(this.root, API_LOG_DIRECTORY), { recursive: true });
    await this.regularDirectory(API_LOG_DIRECTORY);

    const handle = await open(
      join(this.root, file),
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );

    try {
      await handle.writeFile(log, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }

    await this.append(
      v.parse(QA_API_REQUEST_RECORDED_SCHEMA, {
        event: "api_request_recorded",
        requestId: String(number),
        file,
        sha256: sha256(log),
        startedAt: startedAt.toISOString(),
        finishedAt: finishedAt.toISOString(),
        method: input.method,
        url: loggedUrl(url),
        status,
      }),
    );

    const reply: ApiReply = {
      file,
      status,
      statusText,
      headers: Object.fromEntries(headers.filter(([name]) => name !== "set-cookie")),
      body: binary ? responseText : text.slice(0, REPLY_BODY_LIMIT),
      bodyBytes: responseBody.bytes.length,
      bodyTruncated: responseBody.truncated || responseBody.bytes.length > REPLY_BODY_LIMIT,
      durationMs: finishedAt.getTime() - startedAt.getTime(),
    };

    if (error) {
      reply.error = error;
    }

    return reply;
  }

  private async regularDirectory(path: string) {
    let current = this.root;

    for (const part of path.split("/")) {
      current = join(current, part);
      // eslint-disable-next-line no-await-in-loop -- Each ancestor must be checked before descending.
      const info = await lstat(current);

      if (!info.isDirectory() || info.isSymbolicLink()) {
        fail("journal_unavailable");
      }
    }
  }
}

async function looksLikeHttpTranscript(path: string) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);

  try {
    const buffer = Buffer.alloc(256 * 1024);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const head = buffer.subarray(0, bytesRead);

    return !head.includes(0) && HTTP_TRANSCRIPT.test(head.toString("utf8"));
  } finally {
    await handle.close();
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
      const receipt =
        call.output.name === "record_check"
          ? await journal.record(v.parse(RECORD_ARGUMENTS_SCHEMA, call.output.arguments))
          : await journal.apiRequest(v.parse(API_ARGUMENTS_SCHEMA, call.output.arguments));

      result = { content: [{ type: "text", text: JSON.stringify(receipt) }], isError: false };
    } catch (error) {
      const code =
        error instanceof SafeFailure
          ? error.message
          : error instanceof v.ValiError
            ? "invalid_arguments"
            : "check_unavailable";

      // Refusals explain how to fix the call; the check was not recorded.
      const refusal: Refusal = { error: code };
      const guidance = MESSAGES.get(code);

      if (error instanceof SafeFailure && error.detail) {
        refusal.file = error.detail;
      }

      if (guidance) {
        refusal.message = guidance;
      }

      result = { content: [{ type: "text", text: JSON.stringify(refusal) }], isError: true };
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
