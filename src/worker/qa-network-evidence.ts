/**
 * Turns the browser's network capture into evidence a reader (or the agent that
 * fixes a failed check) can open: an index of every request, and the app's own
 * API request and response bodies as separate, redacted files.
 *
 * Playwright records with `content: "attach"`: the HAR holds only metadata and
 * each body is a separate file next to it, so a run that loads hundreds of
 * megabytes of scripts still leaves a small HAR. Nothing raw is published: the
 * HAR and its attached files are removed once the evidence is written, and the
 * package's usual redaction runs over these files afterwards.
 */
import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import * as v from "valibot";

export const QA_NETWORK_HAR_FILENAME = "internal/network.har";

export const QA_NETWORK_INDEX_FILENAME = "network/index.jsonl";

export const QA_NETWORK_BODIES_DIRECTORY = "network/bodies";

/** Larger captures are not read: a JavaScript string cannot hold much more than 512 MB. */
const HAR_MAX_BYTES = 256 * 1024 * 1024;

const BODY_MAX_BYTES = 1024 * 1024;

const BODIES_MAX_FILES = 2_000;

const BODIES_MAX_TOTAL_BYTES = 100 * 1024 * 1024;

const REDACTED = "[REDACTED]";

/** Requests the page's own code makes; documents, scripts, styles and media are not kept. */
const API_RESOURCE_TYPES = new Set(["eventsource", "fetch", "websocket", "xhr"]);

/** Names whose values are credentials: header, query, form and JSON field names. */
const SENSITIVE_NAME =
  /pass(?:word|wd|phrase|code)|secret|token|api[-_]?key|authorization|cookie|session|signature|credential|private[-_]?key|bearer|csrf|xsrf|^otp$/iu;

/** Query parameters that carry one-time codes or signatures under ordinary names. */
const SENSITIVE_QUERY_NAME = /^(?:code|state|sig|key|x-amz-.*|x-goog-.*)$/iu;

/** The same query names the package's discovery scan looks for, with their values. */
const SENSITIVE_QUERY_VALUE =
  /((?:[?&]|&amp;|\\u0026|%3f|%26)(?:bpc_client_secret|client_secret|access_token|refresh_token|id_token|auth_token|token|code)(?:=|%3d))[^&#\s"'<>\\]*/giu;

/** Playwright names attached bodies by content hash (or a GUID for WebSocket frames). */
const ATTACHED_FILE = /^[\da-f]{32,40}\.[\w.+-]+$/iu;

const HEADERS_SCHEMA = v.optional(v.array(v.object({ name: v.string(), value: v.string() })), []);

// Playwright names its own HAR fields with a leading underscore; rename them on parse.
const ATTACHED_BODY_SCHEMA = v.pipe(
  v.object({ mimeType: v.optional(v.string(), ""), _file: v.optional(v.string()) }),
  v.transform(({ mimeType, _file: file }) => ({ mimeType, file: file ?? null })),
);

const HAR_SCHEMA = v.object({
  log: v.object({
    entries: v.array(
      v.pipe(
        v.object({
          startedDateTime: v.string(),
          time: v.optional(v.number(), -1),
          _resourceType: v.optional(v.string(), "other"),
          request: v.object({
            method: v.string(),
            url: v.string(),
            headers: HEADERS_SCHEMA,
            postData: v.optional(ATTACHED_BODY_SCHEMA),
          }),
          response: v.object({
            status: v.number(),
            statusText: v.string(),
            headers: HEADERS_SCHEMA,
            content: v.optional(ATTACHED_BODY_SCHEMA),
          }),
        }),
        v.transform(({ _resourceType: resourceType, ...entry }) => ({ ...entry, resourceType })),
      ),
    ),
  }),
});

type HarEntry = v.InferOutput<typeof HAR_SCHEMA>["log"]["entries"][number];

interface BodyBudget {
  files: number;
  bytes: number;
}

interface NetworkIndexEntry {
  readonly seq: number;
  readonly startedAt: string;
  readonly durationMs: number | null;
  readonly resourceType: string;
  readonly method: string;
  readonly url: string;
  readonly status: number;
  readonly statusText: string;
  readonly mimeType: string | null;
}

interface ApiIndexEntry extends NetworkIndexEntry {
  readonly requestHeaders: Readonly<Record<string, string>>;
  readonly responseHeaders: Readonly<Record<string, string>>;
  readonly requestBody: string | null;
  readonly responseBody: string | null;
  readonly note: string | null;
}

interface RenderedBody {
  readonly text: string;
  readonly extension: "json" | "jsonl" | "txt";
}

interface BodyResult {
  readonly path: string | null;
  readonly note: string | null;
}

/**
 * Writes the network evidence and removes the raw capture. Returns evidence
 * warnings; a missing capture is not one.
 */
export async function packageNetworkCapture(artifactDirectory: string): Promise<readonly string[]> {
  const harPath = join(artifactDirectory, QA_NETWORK_HAR_FILENAME);

  try {
    return await writeNetworkEvidence(artifactDirectory, harPath);
  } finally {
    await removeRawCapture(harPath);
  }
}

async function writeNetworkEvidence(
  artifactDirectory: string,
  harPath: string,
): Promise<readonly string[]> {
  let size: number;

  try {
    size = (await stat(harPath)).size;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return [];
    }

    throw error;
  }

  if (size > HAR_MAX_BYTES) {
    return [
      `Browser network capture was too large to read (${Math.round(size / 1024 / 1024)} MB); network evidence is unavailable.`,
    ];
  }

  const parsed = v.safeParse(
    v.pipe(v.string(), v.parseJson(), HAR_SCHEMA),
    await readFile(harPath, "utf8"),
  );

  if (!parsed.success) {
    // A stopped browser may leave an empty or truncated capture.
    return [
      "Browser network capture was empty or invalid; network request metadata is unavailable.",
    ];
  }

  const budget: BodyBudget = { files: 0, bytes: 0 };

  // One entry at a time: the body budget is spent in request order.
  const lines = await parsed.output.log.entries.reduce<Promise<string[]>>(
    async (previous, entry, index) => {
      const done = await previous;

      done.push(
        JSON.stringify(
          await indexEntry(artifactDirectory, dirname(harPath), index + 1, entry, budget),
        ),
      );

      return done;
    },
    Promise.resolve([]),
  );

  if (lines.length > 0) {
    await mkdir(dirname(join(artifactDirectory, QA_NETWORK_INDEX_FILENAME)), { recursive: true });
    await writeFile(join(artifactDirectory, QA_NETWORK_INDEX_FILENAME), `${lines.join("\n")}\n`);
  }

  return [];
}

async function indexEntry(
  artifactDirectory: string,
  harDirectory: string,
  sequence: number,
  entry: HarEntry,
  budget: BodyBudget,
): Promise<NetworkIndexEntry | ApiIndexEntry> {
  const { resourceType } = entry;
  const api = API_RESOURCE_TYPES.has(resourceType);
  const mimeType = entry.response.content?.mimeType ?? null;
  const notes: string[] = [];

  const keep = async (
    side: "request" | "response",
    body: { readonly mimeType: string; readonly file: string | null } | undefined,
  ): Promise<string | null> => {
    const result = await keepBody(artifactDirectory, harDirectory, sequence, side, body, {
      websocket: resourceType === "websocket",
      budget,
    });

    if (result.note) {
      notes.push(`${side} body ${result.note}`);
    }

    return result.path;
  };

  const record: NetworkIndexEntry = {
    seq: sequence,
    startedAt: entry.startedDateTime,
    durationMs: entry.time >= 0 ? entry.time : null,
    resourceType,
    method: entry.request.method,
    url: sanitizeNetworkUrl(entry.request.url),
    status: entry.response.status,
    statusText: entry.response.statusText,
    mimeType,
  };

  if (!api) {
    return record;
  }

  return {
    ...record,
    requestHeaders: redactHeaders(entry.request.headers),
    responseHeaders: redactHeaders(entry.response.headers),
    requestBody: await keep("request", entry.request.postData),
    responseBody: await keep("response", entry.response.content),
    note: notes.length > 0 ? notes.join("; ") : null,
  };
}

async function keepBody(
  artifactDirectory: string,
  harDirectory: string,
  sequence: number,
  side: "request" | "response",
  body: { readonly mimeType: string; readonly file: string | null } | undefined,
  options: { readonly websocket: boolean; readonly budget: BodyBudget },
): Promise<BodyResult> {
  const file = body?.file;

  if (!file) {
    return { path: null, note: null };
  }

  const type = body.mimeType.toLowerCase();

  if (!options.websocket && !isTextual(type)) {
    return { path: null, note: `not kept (${type || "unknown type"})` };
  }

  if (!ATTACHED_FILE.test(file)) {
    return { path: null, note: "not kept (unexpected capture file)" };
  }

  const { budget } = options;

  if (budget.files >= BODIES_MAX_FILES || budget.bytes >= BODIES_MAX_TOTAL_BYTES) {
    return { path: null, note: "not kept (the run's body limit was reached)" };
  }

  let raw: Buffer;

  try {
    raw = await readFile(join(harDirectory, file));
  } catch {
    return { path: null, note: "not kept (capture file missing)" };
  }

  let truncated = false;

  if (raw.length > BODY_MAX_BYTES) {
    if (!options.websocket) {
      return {
        path: null,
        note: `not kept (${Math.ceil(raw.length / 1024)} KB, over the 1 MB limit)`,
      };
    }

    // WebSocket frames are one JSON message per line; keep the first whole lines.
    raw = raw.subarray(0, raw.lastIndexOf(0x0a, BODY_MAX_BYTES) + 1);
    truncated = true;
  }

  const rendered = renderBody(raw.toString("utf8"), type, options.websocket);
  const path = `${QA_NETWORK_BODIES_DIRECTORY}/${String(sequence).padStart(5, "0")}-${side}.${rendered.extension}`;
  const contents = Buffer.from(redactSensitiveQueryValues(rendered.text));

  await mkdir(join(artifactDirectory, QA_NETWORK_BODIES_DIRECTORY), { recursive: true });
  await writeFile(join(artifactDirectory, path), contents);
  budget.files += 1;
  budget.bytes += contents.length;

  return { path, note: truncated ? "truncated to its first 1 MB" : null };
}

function isTextual(type: string): boolean {
  if (type.startsWith("multipart/")) {
    return false;
  }

  return (
    type.startsWith("text/") ||
    /^application\/(?:[\w.-]+\+)?(?:json|xml)\b/u.test(type) ||
    /^application\/(?:x-ndjson|graphql|x-www-form-urlencoded)\b/u.test(type)
  );
}

function renderBody(text: string, type: string, websocket: boolean): RenderedBody {
  if (websocket) {
    return {
      text: text
        .split("\n")
        .map((line) => (line ? (redactJsonText(line) ?? line) : line))
        .join("\n"),
      extension: "jsonl",
    };
  }

  if (type.includes("x-www-form-urlencoded")) {
    return { text: redactQueryString(text), extension: "txt" };
  }

  if (type.includes("json")) {
    const redacted = redactJsonText(text, 2);

    if (redacted !== null) {
      return { text: `${redacted}\n`, extension: "json" };
    }
  }

  return { text, extension: "txt" };
}

/** Blanks string values under credential-like names; null when the text is not JSON. */
function redactJsonText(text: string, indent?: number): string | null {
  try {
    return JSON.stringify(
      // eslint-disable-next-line anti-slop/no-unknown-parameters -- a reviver sees untyped JSON
      JSON.parse(text, (key, value: unknown) =>
        SENSITIVE_NAME.test(key) && v.is(v.string(), value) ? REDACTED : value,
      ),
      null,
      indent,
    );
  } catch {
    return null;
  }
}

function redactHeaders(
  headers: readonly { readonly name: string; readonly value: string }[],
): Record<string, string> {
  return Object.fromEntries(
    headers.map((header) => [
      header.name.toLowerCase(),
      SENSITIVE_NAME.test(header.name) ? REDACTED : header.value,
    ]),
  );
}

function isSensitiveQueryName(name: string): boolean {
  return SENSITIVE_NAME.test(name) || SENSITIVE_QUERY_NAME.test(name);
}

function redactQueryString(query: string): string {
  return [...new URLSearchParams(query)]
    .map(
      ([name, value]) =>
        `${encodeURIComponent(name)}=${isSensitiveQueryName(name) ? REDACTED : encodeURIComponent(value)}`,
    )
    .join("&");
}

/** Keeps the query, which often matters for a bug, but never a credential in it. */
export function sanitizeNetworkUrl(value: string): string {
  try {
    const url = new URL(value);
    const query = url.search ? `?${redactQueryString(url.search)}` : "";

    return `${url.origin}${url.pathname}${query}`;
  } catch {
    return "[invalid URL]";
  }
}

/**
 * Bodies often embed URLs. The package's discovery scan refuses to publish a short
 * value after `token=` or `code=`, so blank those values here first.
 */
function redactSensitiveQueryValues(text: string): string {
  return text.replace(SENSITIVE_QUERY_VALUE, `$1${REDACTED}`);
}

async function removeRawCapture(harPath: string): Promise<void> {
  const directory = dirname(harPath);
  let names: readonly string[];

  try {
    names = await readdir(directory);
  } catch {
    return;
  }

  await rm(harPath, { force: true });
  await Promise.all(
    names
      .filter((name) => ATTACHED_FILE.test(name))
      .map((name) => rm(join(directory, name), { force: true })),
  );
}
