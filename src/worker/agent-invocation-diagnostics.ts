import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open } from "node:fs/promises";
import { dirname, join, parse, resolve } from "node:path";
import * as v from "valibot";

export const INVOCATION_DIAGNOSTIC_FILES = {
  summary: "summary.json",
  stdout: "stdout.log",
  stderr: "stderr.log",
} as const;

export const MAX_INVOCATION_STREAM_BYTES = 20 * 1024 * 1024;

const MAX_AUTH_BYTES = 64 * 1024;

const HALF_STREAM_BYTES = MAX_INVOCATION_STREAM_BYTES / 2;

const OMITTED = "\n[... output omitted ...]\n";

const uuid = v.pipe(v.string(), v.uuid());

// Work-order IDs are caller-owned, not necessarily UUIDs. Only the generated
// invocationId is used as an object-store path component.
const identifier = v.pipe(v.string(), v.minLength(1), v.maxLength(256));

const identitySchema = v.strictObject({
  kind: v.picklist(["qa", "selection", "conversation", "named-agent"]),
  taskId: v.optional(identifier),
  attemptId: v.optional(identifier),
  conversationId: v.optional(identifier),
});

export interface InvocationDiagnosticContext {
  readonly directory: string;
  readonly identity: v.InferOutput<typeof identitySchema>;
  readonly outputLastMessage?: string;
  /** Installed credential home supplied by a managed caller, never child-controlled. */
  readonly credentialHome?: string;
  /** Used only for redaction; never added to the filtered child environment or metadata. */
  readonly redactionEnvironment?: NodeJS.ProcessEnv;
}

const count = v.pipe(v.number(), v.safeInteger(), v.minValue(0));

const spawnCodes = [
  "ENOENT",
  "EACCES",
  "ENOEXEC",
  "ENOTDIR",
  "EAGAIN",
  "EMFILE",
  "ENFILE",
  "ENOMEM",
  "UNKNOWN",
] as const;

const metadataSchema = v.strictObject({
  version: v.literal(1),
  invocationId: uuid,
  identity: identitySchema,
  startedAt: v.pipe(v.string(), v.isoTimestamp()),
  finishedAt: v.pipe(v.string(), v.isoTimestamp()),
  durationMs: count,
  exitCode: v.nullable(v.pipe(v.number(), v.safeInteger())),
  signal: v.nullable(
    v.picklist([
      "SIGABRT",
      "SIGALRM",
      "SIGBUS",
      "SIGCHLD",
      "SIGCONT",
      "SIGFPE",
      "SIGHUP",
      "SIGILL",
      "SIGINT",
      "SIGIO",
      "SIGKILL",
      "SIGPIPE",
      "SIGPROF",
      "SIGQUIT",
      "SIGSEGV",
      "SIGSTOP",
      "SIGSYS",
      "SIGTERM",
      "SIGTRAP",
      "SIGTSTP",
      "SIGTTIN",
      "SIGTTOU",
      "SIGURG",
      "SIGUSR1",
      "SIGUSR2",
      "SIGVTALRM",
      "SIGWINCH",
      "SIGXCPU",
      "SIGXFSZ",
    ]),
  ),
  spawnError: v.nullable(v.picklist(spawnCodes)),
  stdinError: v.boolean(),
  timedOut: v.boolean(),
  interrupted: v.boolean(),
  stdout: v.strictObject({
    file: v.literal("stdout.log"),
    bytes: count,
    storedBytes: v.pipe(count, v.maxValue(MAX_INVOCATION_STREAM_BYTES)),
    truncated: v.boolean(),
  }),
  stderr: v.strictObject({
    file: v.literal("stderr.log"),
    bytes: count,
    storedBytes: v.pipe(count, v.maxValue(MAX_INVOCATION_STREAM_BYTES)),
    truncated: v.boolean(),
  }),
  finalReply: v.picklist(["not-requested", "missing", "empty", "present", "unavailable"]),
  diagnosticStatus: v.picklist(["complete", "redaction-unavailable", "write-failed"]),
});

export type InvocationDiagnosticMetadata = v.InferOutput<typeof metadataSchema>;

/** Public summaries accept only code-owned fields; parser errors never echo input. */
export function parseInvocationDiagnosticMetadata(text: string): InvocationDiagnosticMetadata {
  try {
    if (Buffer.byteLength(text) > MAX_AUTH_BYTES) {
      throw new Error();
    }

    return v.parse(metadataSchema, JSON.parse(text));
  } catch {
    throw new Error("Invalid invocation diagnostic metadata");
  }
}

/** Framing at a byte boundary: nesting depth plus bounded delimiter lookbehind. */
class PrivateKeyFraming {
  private depth = 0;
  private pending = "";

  add(chunk: Buffer): void {
    const text = this.pending + chunk.toString("latin1");

    for (const match of text.matchAll(/-----(BEGIN|END) [^-\r\n]*PRIVATE KEY-----/gu)) {
      if (match.index + match[0].length <= this.pending.length) {
        continue;
      }

      this.depth = match[1] === "BEGIN" ? this.depth + 1 : Math.max(0, this.depth - 1);
    }

    this.pending = text.slice(-128);
  }

  redact(chunk: Buffer, skip = 0): string {
    const text = this.pending + chunk.toString("latin1");
    const pieces: Buffer[] = [];
    let depth = this.depth;
    let from = skip;

    if (depth > 0) {
      pieces.push(Buffer.from("[REDACTED]"));
    }

    for (const match of text.matchAll(/-----(BEGIN|END) [^-\r\n]*PRIVATE KEY-----/gu)) {
      const end = match.index + match[0].length - this.pending.length;

      if (end <= 0) {
        continue;
      }

      if (match[1] === "BEGIN") {
        if (depth === 0) {
          const start = Math.max(from, match.index - this.pending.length);
          pieces.push(chunk.subarray(from, start), Buffer.from("[REDACTED]"));
        }

        depth += 1;
      } else if (depth > 0) {
        depth -= 1;

        if (depth === 0) {
          from = Math.max(skip, end);
        }
      }
    }

    if (depth === 0) {
      pieces.push(chunk.subarray(from));
    }

    return Buffer.concat(pieces).toString("utf8");
  }
}

class Capture {
  bytes = 0;
  incomplete = false;
  private headBytes = 0;
  private readonly head: Buffer[] = [];
  private tail: Buffer | undefined;
  private tailBytes = 0;
  private tailOffset = 0;
  private readonly tailFraming = new PrivateKeyFraming();

  add(chunk: Buffer): void {
    this.bytes += chunk.length;
    const keep = Math.min(chunk.length, HALF_STREAM_BYTES - this.headBytes);

    if (keep > 0) {
      this.head.push(Buffer.from(chunk.subarray(0, keep)));
      this.headBytes += keep;
      this.tailFraming.add(chunk.subarray(0, keep));
    }

    const rest = chunk.subarray(keep);

    if (rest.length === 0) {
      return;
    }

    this.tail ??= Buffer.alloc(HALF_STREAM_BYTES);
    // Advance framing over exactly the discarded prefix BEFORE overwriting it.
    // No event history or key bodies are retained alongside the circular bytes.
    const discard = Math.max(0, this.tailBytes + rest.length - HALF_STREAM_BYTES);
    const oldDiscard = Math.min(discard, this.tailBytes);
    const oldStart = this.tailBytes === HALF_STREAM_BYTES ? this.tailOffset : 0;
    const oldFirst = Math.min(oldDiscard, HALF_STREAM_BYTES - oldStart);
    this.tailFraming.add(this.tail.subarray(oldStart, oldStart + oldFirst));
    this.tailFraming.add(this.tail.subarray(0, oldDiscard - oldFirst));
    this.tailFraming.add(rest.subarray(0, discard - oldDiscard));
    // Circular storage copies each incoming byte at most once, irrespective of
    // how long the invocation runs. Oversized chunks need only their final half.
    const source = rest.subarray(Math.max(0, rest.length - HALF_STREAM_BYTES));
    const first = Math.min(source.length, HALF_STREAM_BYTES - this.tailOffset);
    source.copy(this.tail, this.tailOffset, 0, first);
    source.copy(this.tail, 0, first);
    this.tailOffset = (this.tailOffset + source.length) % HALF_STREAM_BYTES;
    this.tailBytes = Math.min(HALF_STREAM_BYTES, this.tailBytes + source.length);
  }

  get truncated(): boolean {
    return this.incomplete || this.bytes > MAX_INVOCATION_STREAM_BYTES;
  }

  texts(): string[] {
    let head = Buffer.concat(this.head, this.headBytes);

    let tail = this.tail
      ? this.tailBytes < HALF_STREAM_BYTES
        ? this.tail.subarray(0, this.tailBytes)
        : Buffer.concat([
            this.tail.subarray(this.tailOffset),
            this.tail.subarray(0, this.tailOffset),
          ])
      : Buffer.alloc(0);

    if (this.bytes <= MAX_INVOCATION_STREAM_BYTES) {
      const whole = Buffer.concat([head, tail]);

      return [
        (this.incomplete ? whole.subarray(0, whole.lastIndexOf(10) + 1) : whole).toString("utf8"),
      ];
    }

    // Drop whole cut lines BEFORE decoding at both ends: no partial UTF-8,
    // encoded token, or partial physical line of a multiline credential escapes.
    head = head.subarray(0, head.lastIndexOf(10) + 1);
    const skip = tail.indexOf(10) < 0 ? tail.length : tail.indexOf(10) + 1;

    if (this.incomplete) {
      tail = tail.subarray(0, tail.lastIndexOf(10) + 1);
    }

    return [head.toString("utf8"), this.tailFraming.redact(tail, skip)];
  }
}

/** Size enforcement happens after redaction, including its expansion and marker. */
function retainedText(parts: string[], truncated: boolean): string {
  const whole = parts[0] ?? "";

  if (parts.length === 1) {
    const text = whole + (truncated ? OMITTED : "");

    if (Buffer.byteLength(text) <= MAX_INVOCATION_STREAM_BYTES) {
      return text;
    }
  }

  const head = Buffer.from(parts[0] ?? "");
  const tail = Buffer.from(parts.at(-1) ?? "");
  const budget = Math.floor((MAX_INVOCATION_STREAM_BYTES - Buffer.byteLength(OMITTED)) / 2);
  const beginning = head.subarray(0, budget);
  const ending = tail.subarray(Math.max(0, tail.length - budget));

  return (
    beginning.subarray(0, beginning.lastIndexOf(10) + 1).toString("utf8") +
    OMITTED +
    (ending.length < tail.length
      ? ending.subarray(ending.indexOf(10) < 0 ? ending.length : ending.indexOf(10) + 1)
      : ending
    ).toString("utf8")
  );
}

export interface InvocationOutcome {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  spawnError: unknown;
  stdinError: boolean;
  timedOut: boolean;
  interrupted: boolean;
}

/**
 * Raw bytes are bounded in memory only. No file is opened until sanitization
 * completes; all persistence is exclusive and private. Failure is best-effort
 * and cannot replace a child result.
 */
export class AgentInvocationDiagnostics {
  readonly stdout = new Capture();
  readonly stderr = new Capture();
  private readonly context: InvocationDiagnosticContext;
  private readonly started = Date.now();
  private readonly invocationId = randomUUID();
  private readonly secrets = new Set<string>();
  private redactionAvailable = true;
  private credentialHome: string | undefined;

  private constructor(context: InvocationDiagnosticContext) {
    this.context = context;
  }

  static async create(
    context: InvocationDiagnosticContext,
    environment: NodeJS.ProcessEnv,
  ): Promise<AgentInvocationDiagnostics> {
    const diagnostic = new AgentInvocationDiagnostics(context);

    for (const [name, value] of Object.entries({
      ...environment,
      ...context.redactionEnvironment,
    })) {
      if (
        value &&
        /secret|token|password|passwd|credential|api.?key|access.?key|authorization|cookie|private.?key/iu.test(
          name,
        )
      ) {
        diagnostic.collect(value);
      }
    }

    diagnostic.credentialHome =
      context.credentialHome ??
      environment.CODEX_HOME ??
      (environment.HOME ? join(environment.HOME, ".codex") : undefined);

    await diagnostic.collectCredentialHome();

    return diagnostic;
  }

  /**
   * Codex CLI renews its login in place during a turn, so the cache is read at
   * start and again before persistence; both generations are redacted.
   */
  private async collectCredentialHome(): Promise<void> {
    const home = this.credentialHome;

    if (home) {
      try {
        await assertDirectories(home);

        const file = await open(
          join(home, "auth.json"),
          constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
        );

        try {
          const info = await file.stat();

          if (!info.isFile() || info.size > MAX_AUTH_BYTES) {
            throw new Error();
          }

          const buffer = Buffer.alloc(MAX_AUTH_BYTES + 1);
          const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);

          if (bytesRead > MAX_AUTH_BYTES) {
            throw new Error();
          }

          const auth: unknown = JSON.parse(buffer.subarray(0, bytesRead).toString("utf8"));
          this.collectAuth(auth);
        } finally {
          await file.close();
        }
      } catch (error) {
        // A genuinely absent file has no credentials to learn. Unsafe, invalid or
        // unreadable auth fails closed: no text retained, but metadata still works.
        if (!hasCode(error, "ENOENT")) {
          this.redactionAvailable = false;
        } else {
          try {
            await lstat(join(home, "auth.json"));
            this.redactionAvailable = false; // dangling symlink
          } catch (missing) {
            if (!hasCode(missing, "ENOENT")) {
              this.redactionAvailable = false;
            }
          }
        }
      }
    }
  }

  private collect(value: string): void {
    if (!value) {
      return;
    }

    // Each physical line is independently sensitive: a bounded capture can
    // retain the first lines of a multiline credential without its suffix.
    if (/[\r\n]/u.test(value)) {
      for (const line of value.split(/[\r\n]+/u).filter(Boolean)) {
        this.collect(line);
      }
    }

    const variants = [
      value,
      JSON.stringify(value).slice(1, -1),
      JSON.stringify(value).slice(1, -1).replaceAll("/", "\\/"),
      encodeURIComponent(Buffer.from(value).toString("utf8")),
      encodeURIComponent(Buffer.from(value).toString("utf8")).replace(/%[0-9A-F]{2}/gu, (match) =>
        match.toLowerCase(),
      ),
      Buffer.from(value).toString("base64"),
      Buffer.from(value).toString("base64").replace(/=+$/u, ""),
      Buffer.from(value).toString("base64url"),
      value
        .split("")
        .map((char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`)
        .join(""),
    ];

    for (const variant of variants) {
      this.secrets.add(variant);
      this.secrets.add(JSON.stringify(variant).slice(1, -1));
    }
  }

  // eslint-disable-next-line anti-slop/no-unknown-parameters -- bounded parsed auth JSON intentionally retains every string, regardless of provider schema
  private collectAuth(value: unknown): void {
    if (v.is(v.string(), value)) {
      this.collect(value);
    } else if (v.is(v.array(v.unknown()), value)) {
      for (const child of value) {
        this.collectAuth(child);
      }
    } else if (v.is(v.record(v.string(), v.unknown()), value)) {
      for (const child of Object.values(value)) {
        this.collectAuth(child);
      }
    }
  }

  private sanitize(text: string): string {
    if (!this.redactionAvailable) {
      return "";
    }

    for (const secret of [...this.secrets].toSorted((a, b) => b.length - a.length)) {
      text = text.split(secret).join("[REDACTED]");
    }

    if (text.includes("-----BEGIN ")) {
      text = new PrivateKeyFraming().redact(Buffer.from(text));
    }

    return text
      .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9+/_.=-]+/giu, "[REDACTED]")
      .replace(
        /\b(?:sk-[A-Za-z0-9_-]+|gh[pousr]_[A-Za-z0-9]+|github_pat_[A-Za-z0-9_]+|xox[baprs]-[A-Za-z0-9-]+|(?:AKIA|ASIA)[A-Z0-9]{16}|eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)\b/gu,
        "[REDACTED]",
      )
      .replace(
        /(["']?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|password|secret|authorization)["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;}\]]+)/giu,
        "$1[REDACTED]",
      )
      .replace(/(https?:\/\/)[^/\s:@]+:[^/\s@]+@/giu, "$1[REDACTED]@");
  }

  async finish(outcome: InvocationOutcome): Promise<void> {
    try {
      await this.collectCredentialHome();
      await this.persist(outcome);
    } catch {
      // An unsafe/unwritable target has no safe reporting channel. Do not log its
      // path or replace an invocation result with a diagnostic capture failure.
    } finally {
      this.secrets.clear();
    }
  }

  private async persist(outcome: InvocationOutcome): Promise<void> {
    const directory = resolve(this.context.directory);
    await assertDirectories(dirname(directory));

    try {
      await mkdir(directory, { mode: 0o700 });
    } catch (error) {
      if (!hasCode(error, "EEXIST")) {
        throw error;
      }
    }

    await assertDirectories(directory);

    const handle = await open(
      directory,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );

    try {
      const info = await handle.stat();

      if (info.uid !== process.getuid?.() || !info.isDirectory()) {
        throw new Error();
      }

      await handle.chmod(0o700);
      // Linux workers anchor writes to the opened directory, so a rename cannot
      // redirect persistence. Other POSIX platforms use the verified owned path.
      const target = process.platform === "linux" ? `/proc/self/fd/${handle.fd}` : directory;
      const finished = Date.now();

      const metadata: InvocationDiagnosticMetadata = {
        version: 1,
        invocationId: this.invocationId,
        identity: v.parse(identitySchema, this.context.identity),
        startedAt: new Date(this.started).toISOString(),
        finishedAt: new Date(finished).toISOString(),
        durationMs: Math.max(0, finished - this.started),
        exitCode: outcome.exitCode,
        signal: v.parse(metadataSchema.entries.signal, outcome.signal),
        spawnError:
          outcome.spawnError === null ? null : invocationSpawnErrorCode(outcome.spawnError),
        stdinError: outcome.stdinError,
        timedOut: outcome.timedOut,
        interrupted: outcome.interrupted,
        stdout: {
          file: "stdout.log",
          bytes: this.stdout.bytes,
          storedBytes: 0,
          truncated: this.stdout.truncated,
        },
        stderr: {
          file: "stderr.log",
          bytes: this.stderr.bytes,
          storedBytes: 0,
          truncated: this.stderr.truncated,
        },
        finalReply: await finalReplyState(this.context.outputLastMessage),
        diagnosticStatus: this.redactionAvailable ? "complete" : "redaction-unavailable",
      };

      await Promise.all(
        (["stdout", "stderr"] as const).map(async (name) => {
          try {
            const parts = this[name].texts().map((text) => this.sanitize(text));
            metadata[name].truncated ||= parts.some(
              (text) => Buffer.byteLength(text) > MAX_INVOCATION_STREAM_BYTES,
            );

            const text = this.redactionAvailable
              ? retainedText(parts, metadata[name].truncated)
              : "";

            await privateWrite(join(target, INVOCATION_DIAGNOSTIC_FILES[name]), text);
            metadata[name].storedBytes = Buffer.byteLength(text);
          } catch {
            metadata.diagnosticStatus = "write-failed";
          }
        }),
      );

      // Validate even internally generated metadata before any public summary.
      const summary = JSON.stringify(v.parse(metadataSchema, metadata), null, 2) + "\n";
      await privateWrite(join(target, INVOCATION_DIAGNOSTIC_FILES.summary), summary);
    } finally {
      await handle.close();
    }
  }
}

async function privateWrite(path: string, text: string): Promise<void> {
  const file = await open(
    path,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );

  try {
    await file.chmod(0o600);
    await file.writeFile(text);
  } finally {
    await file.close();
  }
}

async function assertDirectories(path: string): Promise<void> {
  const absolute = resolve(path);
  let current = parse(absolute).root;
  const paths: string[] = [];

  for (const part of absolute.slice(current.length).split("/").filter(Boolean)) {
    current = join(current, part);
    paths.push(current);
  }

  await Promise.all(
    paths.map(async (directory) => {
      const info = await lstat(directory);

      if (!info.isDirectory() || info.isSymbolicLink()) {
        throw new Error();
      }
    }),
  );
}

async function finalReplyState(
  path: string | undefined,
): Promise<InvocationDiagnosticMetadata["finalReply"]> {
  if (!path) {
    return "not-requested";
  }

  try {
    await assertDirectories(dirname(path));
    const info = await lstat(path);

    if (!info.isFile() || info.isSymbolicLink()) {
      return "unavailable";
    }

    return info.size === 0 ? "empty" : "present";
  } catch (error) {
    return hasCode(error, "ENOENT") ? "missing" : "unavailable";
  }
}

// eslint-disable-next-line anti-slop/no-unknown-parameters -- filesystem errors are untrusted; only a matching literal code leaves this boundary
function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

export function invocationSpawnErrorCode(
  // eslint-disable-next-line anti-slop/no-unknown-parameters -- native spawn errors may include private arguments; extract only allowlisted codes
  error: unknown,
): NonNullable<InvocationDiagnosticMetadata["spawnError"]> {
  return spawnCodes.find((code) => hasCode(error, code)) ?? "UNKNOWN";
}
