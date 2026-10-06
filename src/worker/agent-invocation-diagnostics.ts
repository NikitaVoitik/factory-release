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

export const MAX_INVOCATION_STREAM_BYTES = 1024 * 1024;

const MAX_AUTH_BYTES = 64 * 1024;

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

class Capture {
  bytes = 0;
  retained = 0;
  incomplete = false;
  private readonly chunks: Buffer[] = [];

  add(chunk: Buffer): void {
    this.bytes += chunk.length;
    const keep = Math.min(chunk.length, MAX_INVOCATION_STREAM_BYTES - this.retained);

    if (keep > 0) {
      this.chunks.push(Buffer.from(chunk.subarray(0, keep)));
      this.retained += keep;
    }
  }

  get truncated(): boolean {
    return this.incomplete || this.bytes > this.retained;
  }

  text(): string {
    let text = Buffer.concat(this.chunks).toString("utf8");

    // Never persist a cut credential, including a token crossing the capture limit
    // or an inherited pipe closed at the direct child's exit.
    if (this.truncated) {
      text = text.slice(0, text.lastIndexOf("\n") + 1);
    }

    return text;
  }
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

    const home =
      context.credentialHome ??
      environment.CODEX_HOME ??
      (environment.HOME ? join(environment.HOME, ".codex") : undefined);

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
          diagnostic.collectAuth(auth);
        } finally {
          await file.close();
        }
      } catch (error) {
        // A genuinely absent file has no credentials to learn. Unsafe, invalid or
        // unreadable auth fails closed: no text retained, but metadata still works.
        if (!hasCode(error, "ENOENT")) {
          diagnostic.redactionAvailable = false;
        } else {
          try {
            await lstat(join(home, "auth.json"));
            diagnostic.redactionAvailable = false; // dangling symlink
          } catch (missing) {
            if (!hasCode(missing, "ENOENT")) {
              diagnostic.redactionAvailable = false;
            }
          }
        }
      }
    }

    return diagnostic;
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

    return text
      .replace(
        /-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/gu,
        "[REDACTED]",
      )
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
            let text = this.sanitize(this[name].text());

            // Replacement of very short secrets can grow text. Cut only at a line
            // boundary after sanitizing, never through a credential.
            if (Buffer.byteLength(text) > MAX_INVOCATION_STREAM_BYTES) {
              text = Buffer.from(text).subarray(0, MAX_INVOCATION_STREAM_BYTES).toString("utf8");
              text = text.slice(0, text.lastIndexOf("\n") + 1);
              metadata[name].truncated = true;
            }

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
