import { WebClient, LogLevel } from "@slack/web-api";
import * as v from "valibot";

const MAX_FILE_BYTES = 10 * 1024 * 1024;

const FILE_TIMEOUT_MS = 5_000;

const fileIdSchema = v.pipe(v.string(), v.regex(/^F[A-Z0-9]+$/));

const fileMetadataSchema = v.object({
  id: fileIdSchema,
  name: v.pipe(v.string(), v.minLength(1), v.maxLength(1024)),
  mimetype: v.optional(v.pipe(v.string(), v.maxLength(255))),
  size: v.pipe(v.number(), v.integer(), v.minValue(0)),
  url_private: v.string(),
});

/** File metadata read from Slack's copy of a message; bytes are fetched by ID. */
export interface SlackFileRef {
  fileId: string;
  /** Display-only name. Never use this value as a filesystem path. */
  filename: string;
  mimeType: string | null;
  size: number | null;
}

/** One message of a thread as Slack stores it, not as an event delivered it. */
export interface SlackThreadMessage {
  ts: string;
  /** Null unless a person wrote it: bot posts, Factory's own replies and system events. */
  userId: string | null;
  text: string;
  files: SlackFileRef[];
}

// Slack allows 10 files per message; a turn reads at most this many replies.
const MAX_MESSAGE_FILES = 10;

const MAX_THREAD_PAGES = 10;

// Subtypes a person writes; every other subtype is a system or integration event.
const PERSON_SUBTYPES = new Set([undefined, "file_share", "thread_broadcast"]);

const repliesSchema = v.object({
  messages: v.array(
    v.object({
      ts: v.string(),
      user: v.optional(v.string()),
      bot_id: v.optional(v.string()),
      subtype: v.optional(v.string()),
      text: v.optional(v.string(), ""),
      files: v.optional(v.array(v.unknown()), []),
    }),
  ),
  response_metadata: v.optional(v.object({ next_cursor: v.optional(v.string()) })),
});

const threadFileSchema = v.object({
  id: fileIdSchema,
  name: v.optional(v.string()),
  mimetype: v.optional(v.string()),
  size: v.optional(v.number()),
});

export interface SlackDownloadedFile {
  fileId: string;
  /** Display-only name. Never use this value as a filesystem path. */
  filename: string;
  mimeType: string;
  bytes: Buffer;
}

export interface SlackFileUpload {
  channelId: string;
  /** Parent message timestamp, not a reply timestamp. */
  threadTs: string;
  filename: string;
  title?: string;
  bytes: Buffer;
}

export interface SlackFileReceipt {
  fileId: string;
  filename: string;
  title: string;
}

type FileErrorCode =
  | "invalid_input"
  | "invalid_metadata"
  | "unsupported_api_response"
  | "forbidden_url"
  | "too_large"
  | "timeout"
  | "download_failed"
  | "upload_failed"
  | "completion_unknown"
  | "missing_scope";

/** Safe to report: no provider text, URLs, credentials, or raw error cause. */
export class SlackFileTransportError extends Error {
  readonly code: FileErrorCode;
  readonly fileId: string | undefined;
  readonly requiredScope: "files:read" | "files:write" | undefined;

  constructor(code: FileErrorCode, fileId?: string, requiredScope?: "files:read" | "files:write") {
    super(
      requiredScope
        ? `Slack file transport requires ${requiredScope}`
        : `Slack file transport: ${code}`,
    );
    this.name = "SlackFileTransportError";
    this.code = code;
    this.fileId = fileId;
    this.requiredScope = requiredScope;
  }
}

function displayName(name: string): string {
  // Do not interpret untrusted names as paths, executable content, or archives.
  return (
    name
      .replace(/^.*\//, "")
      // Deliberately remove controls from display-only names.
      // oxlint-disable-next-line eslint/no-control-regex
      .replace(/[\\\u0000-\u001f\u007f]/g, "_")
      .replace(/^\.+/, "")
      .slice(0, 200) || "file"
  );
}

function normalizedFileError(
  cause: unknown,
  fallback: FileErrorCode,
  scope: "files:read" | "files:write",
  fileId?: string,
): SlackFileTransportError {
  if (cause instanceof SlackFileTransportError) {
    return cause;
  }

  const requestError = v.safeParse(
    v.object({
      code: v.literal("slack_webapi_request_error"),
      original: v.instance(SlackFileTransportError),
    }),
    cause,
  );

  if (
    requestError.success &&
    requestError.output.original.code === "unsupported_api_response" &&
    fallback !== "completion_unknown"
  ) {
    return new SlackFileTransportError("unsupported_api_response", fileId);
  }

  const parsed = v.safeParse(
    v.object({
      code: v.literal("slack_webapi_platform_error"),
      data: v.object({ error: v.literal("missing_scope") }),
    }),
    cause,
  );

  return parsed.success
    ? new SlackFileTransportError("missing_scope", fileId, scope)
    : new SlackFileTransportError(fallback, fileId);
}

export type { SlackUserMessage } from "./thread-store.ts";

const userSchema = v.object({
  team_id: v.string(),
  deleted: v.boolean(),
  is_bot: v.boolean(),
  is_restricted: v.boolean(),
  is_ultra_restricted: v.boolean(),
  is_stranger: v.optional(v.boolean(), false),
});

export interface SlackUser {
  teamId: string;
  deleted: boolean;
  isBot: boolean;
  /** Multi-channel guest; single-channel guests set both guest flags. */
  isRestricted: boolean;
  isUltraRestricted: boolean;
  /** A Slack Connect user outside this bot's workspace. */
  isStranger: boolean;
}

export interface SlackReply {
  channelId: string;
  threadTs: string;
  text: string;
}

export interface SlackClientOptions {
  botToken: string;
  /** Override for a Slack-compatible endpoint (including local transport tests). */
  apiUrl?: string;
}

export class SlackClient {
  private readonly client: WebClient;
  private readonly fileClient: WebClient;
  private readonly botToken: string;
  private readonly compatibleOrigin?: string;

  constructor(options: SlackClientOptions) {
    this.botToken = options.botToken;
    this.compatibleOrigin = options.apiUrl ? new URL(options.apiUrl).origin : undefined;
    this.client = new WebClient(options.botToken, {
      slackApiUrl: options.apiUrl,
      // Posting is not idempotent: never retry a reply whose result is unknown.
      retryConfig: { retries: 0 },
      rejectRateLimitedCalls: true,
      // Abort stalled requests, including informational status updates.
      timeout: 5_000,
    });
    this.fileClient = new WebClient(options.botToken, {
      slackApiUrl: options.apiUrl,
      // Bound the entire response body before the SDK parses it.
      fetch: (url, init) => this.boundedRequest(url, init, "json"),
      // Provider response metadata can contain private URLs and credentials.
      logLevel: LogLevel.ERROR,
      logger: {
        debug() {},
        info() {},
        warn() {},
        error() {},
        getLevel: () => LogLevel.ERROR,
        setLevel() {},
        setName() {},
      },
      // Posting is not idempotent: never retry a reply whose result is unknown.
      retryConfig: { retries: 0 },
      rejectRateLimitedCalls: true,
      // Abort stalled requests, including informational status updates.
      timeout: 5_000,
    });
  }

  private fileUrl(value: string, fileId: string): URL {
    let url: URL;

    try {
      url = new URL(value);
    } catch {
      throw new SlackFileTransportError("forbidden_url", fileId);
    }

    const slackOrigin =
      url.protocol === "https:" && url.hostname === "files.slack.com" && !url.port;

    const compatibleOrigin =
      this.compatibleOrigin === url.origin &&
      (url.protocol === "http:" || url.protocol === "https:");

    if ((!slackOrigin && !compatibleOrigin) || url.username || url.password || url.hash) {
      throw new SlackFileTransportError("forbidden_url", fileId);
    }

    return url;
  }

  private async boundedRequest(
    url: string | URL | Request,
    init: RequestInit | undefined,
    responseFormat: "json" | "bytes",
  ): Promise<Response> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;

    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new SlackFileTransportError("timeout"));
        controller.abort();
      }, FILE_TIMEOUT_MS);
    });

    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;

    try {
      const response = await Promise.race([
        fetch(url, {
          ...init,
          redirect: "error",
          signal: controller.signal,
        }),
        deadline,
      ]);

      // File API methods return JSON. SDK 8.1.1 treats application/gzip as
      // analytics data and performs unbounded unzip after fetch has returned.
      // Reject unsupported API formats at headers, before reading any body.
      // This rule never applies to opaque private file bytes.
      if (
        responseFormat === "json" &&
        response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !==
          "application/json"
      ) {
        throw new SlackFileTransportError("unsupported_api_response");
      }

      const declaredLength = response.headers.get("content-length");

      if (
        declaredLength &&
        (!/^\d+$/.test(declaredLength) || Number(declaredLength) > MAX_FILE_BYTES)
      ) {
        throw new SlackFileTransportError("too_large");
      }

      reader = response.body?.getReader();
      const chunks: Buffer[] = [];
      let size = 0;

      if (reader) {
        for (;;) {
          // Sequential reads enforce the byte boundary before accumulating data.
          // oxlint-disable-next-line eslint/no-await-in-loop
          const part = await Promise.race([reader.read(), deadline]);

          if (part.done) {
            break;
          }

          size += part.value.byteLength;

          if (size > MAX_FILE_BYTES) {
            throw new SlackFileTransportError("too_large");
          }

          chunks.push(Buffer.from(part.value));
        }
      }

      return new Response(new Uint8Array(Buffer.concat(chunks)), {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    } catch (error) {
      if (error instanceof SlackFileTransportError) {
        throw error;
      }

      if (controller.signal.aborted) {
        throw new SlackFileTransportError("timeout");
      }

      throw error;
    } finally {
      clearTimeout(timer);
      controller.abort();
      // A broken peer must not extend the deadline during stream cleanup.
      void reader?.cancel().catch(() => {});
    }
  }

  private async transfer(url: URL, fileId: string, bytes?: Buffer): Promise<Buffer> {
    try {
      const response = await this.boundedRequest(
        url,
        {
          method: bytes ? "POST" : "GET",
          headers: bytes
            ? { "Content-Type": "application/octet-stream" }
            : { Authorization: `Bearer ${this.botToken}` },
          body: bytes ? new Uint8Array(bytes) : undefined,
        },
        "bytes",
      );

      if (!response.ok) {
        throw new SlackFileTransportError(bytes ? "upload_failed" : "download_failed", fileId);
      }

      return bytes ? Buffer.alloc(0) : Buffer.from(await response.arrayBuffer());
    } catch (error) {
      if (error instanceof SlackFileTransportError) {
        throw new SlackFileTransportError(error.code, fileId);
      }

      throw new SlackFileTransportError(bytes ? "upload_failed" : "download_failed", fileId);
    }
  }

  async downloadFile(fileId: string): Promise<SlackDownloadedFile> {
    if (!v.safeParse(fileIdSchema, fileId).success) {
      throw new SlackFileTransportError("invalid_input");
    }

    try {
      const response = await this.fileClient.files.info({ file: fileId });
      const metadata = v.safeParse(fileMetadataSchema, response.file);

      if (!metadata.success || metadata.output.id !== fileId) {
        throw new SlackFileTransportError("invalid_metadata", fileId);
      }

      const file = metadata.output;

      if (file.size > MAX_FILE_BYTES) {
        throw new SlackFileTransportError("too_large", fileId);
      }

      const bytes = await this.transfer(this.fileUrl(file.url_private, fileId), fileId);

      return {
        fileId,
        bytes,
        filename: displayName(file.name),
        mimeType:
          file.mimetype && /^[\w.+-]+\/[\w.+-]+$/.test(file.mimetype)
            ? file.mimetype
            : "application/octet-stream",
      };
    } catch (error) {
      throw normalizedFileError(error, "download_failed", "files:read", fileId);
    }
  }

  async uploadFile(input: SlackFileUpload): Promise<SlackFileReceipt> {
    const valid = v.safeParse(
      v.object({
        channelId: v.pipe(v.string(), v.regex(/^[CGD][A-Z0-9]+$/)),
        threadTs: v.pipe(v.string(), v.regex(/^\d+\.\d+$/)),
        filename: v.pipe(v.string(), v.minLength(1), v.maxLength(1024)),
        title: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(1024))),
        bytes: v.instance(Buffer),
      }),
      input,
    );

    if (!valid.success) {
      throw new SlackFileTransportError("invalid_input");
    }

    if (input.bytes.length > MAX_FILE_BYTES) {
      throw new SlackFileTransportError("too_large");
    }

    const filename = displayName(input.filename);
    const title = displayName(input.title ?? filename);
    let fileId: string | undefined;

    try {
      const allocated = await this.fileClient.files.getUploadURLExternal({
        filename,
        length: input.bytes.length,
      });

      const allocation = v.safeParse(
        v.object({ file_id: fileIdSchema, upload_url: v.string() }),
        allocated,
      );

      if (!allocation.success) {
        throw new SlackFileTransportError("invalid_metadata");
      }

      fileId = allocation.output.file_id;
      await this.transfer(this.fileUrl(allocation.output.upload_url, fileId), fileId, input.bytes);
    } catch (error) {
      throw normalizedFileError(error, "upload_failed", "files:write", fileId);
    }

    // Sharing is a separate, non-idempotent side effect. Never retry a completion
    // whose response is unknown; the caller owns reconciliation via fileId.
    try {
      const completed = await this.fileClient.files.completeUploadExternal({
        files: [{ id: fileId, title }],
        channel_id: input.channelId,
        thread_ts: input.threadTs,
      });

      const receipt = v.safeParse(
        v.object({
          files: v.pipe(v.array(v.object({ id: fileIdSchema })), v.length(1)),
        }),
        completed,
      );

      if (!receipt.success || receipt.output.files[0]?.id !== fileId) {
        throw new SlackFileTransportError("completion_unknown", fileId);
      }

      return { fileId, filename, title };
    } catch (error) {
      throw normalizedFileError(error, "completion_unknown", "files:write", fileId);
    }
  }

  /**
   * Every message of one thread, root first, read from Slack rather than from
   * event payloads or stored text, so authors and files cannot be forged.
   */
  async thread(channelId: string, threadTs: string): Promise<SlackThreadMessage[]> {
    const messages = new Map<string, SlackThreadMessage>();
    let cursor: string | undefined;

    for (let page = 0; page < MAX_THREAD_PAGES; page++) {
      // eslint-disable-next-line no-await-in-loop -- each page depends on the previous cursor
      const response = await this.fileClient.conversations.replies({
        channel: channelId,
        ts: threadTs,
        limit: 200,
        cursor,
      });

      const parsed = v.safeParse(repliesSchema, response);

      if (!parsed.success) {
        throw new Error("Slack thread replies were invalid");
      }

      for (const message of parsed.output.messages) {
        if (messages.has(message.ts)) {
          continue;
        }

        messages.set(message.ts, {
          ts: message.ts,
          userId:
            message.user && !message.bot_id && PERSON_SUBTYPES.has(message.subtype)
              ? message.user
              : null,
          text: message.text,
          files: message.files.slice(0, MAX_MESSAGE_FILES).flatMap((file) => {
            const metadata = v.safeParse(threadFileSchema, file);

            if (!metadata.success) {
              return [];
            }

            const { id, name, mimetype, size } = metadata.output;

            return [
              {
                fileId: id,
                filename: displayName(name ?? id),
                mimeType: mimetype && /^[\w.+-]+\/[\w.+-]+$/.test(mimetype) ? mimetype : null,
                size: size !== undefined && Number.isInteger(size) && size >= 0 ? size : null,
              },
            ];
          }),
        });
      }

      cursor = parsed.output.response_metadata?.next_cursor || undefined;

      if (!cursor) {
        break;
      }
    }

    return [...messages.values()];
  }

  async getIdentity(): Promise<{ botUserId: string; workspaceId: string }> {
    const identity = await this.client.auth.test();

    if (!identity.user_id || !identity.team_id) {
      throw new Error("Slack auth.test returned no bot user or workspace identity");
    }

    return { botUserId: identity.user_id, workspaceId: identity.team_id };
  }

  /**
   * The sender's membership flags, or null when Slack cannot resolve the user for this
   * bot or omits a flag. Throws when Slack does not answer.
   */
  async userInfo(userId: string): Promise<SlackUser | null> {
    let user: unknown;

    try {
      user = (await this.client.users.info({ user: userId })).user;
    } catch (error) {
      const failure = v.safeParse(
        v.object({
          code: v.string(),
          data: v.optional(v.object({ error: v.string() })),
        }),
        error,
      );

      const code = failure.success
        ? (failure.output.data?.error ?? failure.output.code)
        : "unknown";

      if (code === "user_not_found") {
        return null;
      }

      throw new Error(
        code === "missing_scope"
          ? "Slack membership checks require the users:read bot scope"
          : `Slack users.info failed: ${code}`,
        { cause: error },
      );
    }

    // Guest flags are required: a record without them is unresolved, not a full member.
    const parsed = v.safeParse(userSchema, user);

    return parsed.success
      ? {
          teamId: parsed.output.team_id,
          deleted: parsed.output.deleted,
          isBot: parsed.output.is_bot,
          isRestricted: parsed.output.is_restricted,
          isUltraRestricted: parsed.output.is_ultra_restricted,
          isStranger: parsed.output.is_stranger,
        }
      : null;
  }

  async postReply(reply: SlackReply): Promise<void> {
    // Slack message delivery, not Window.postMessage.
    // oxlint-disable-next-line unicorn/require-post-message-target-origin
    await this.postMessage(reply);
  }

  async postMessage(reply: SlackReply): Promise<string> {
    // Slack's API method, not the browser Window.postMessage API.
    /* oxlint-disable unicorn/require-post-message-target-origin */
    const message = await this.client.chat.postMessage({
      channel: reply.channelId,
      thread_ts: reply.threadTs,
      markdown_text: reply.text,
      unfurl_links: false,
      unfurl_media: false,
    });
    /* oxlint-enable unicorn/require-post-message-target-origin */

    const timestamp = v.safeParse(v.pipe(v.string(), v.regex(/^\d+\.\d+$/)), message.ts);

    if (!timestamp.success) {
      throw new Error("Slack chat.postMessage returned no valid message timestamp");
    }

    return timestamp.output;
  }

  async updateMessage(message: { channelId: string; ts: string; text: string }): Promise<void> {
    await this.client.chat.update({
      channel: message.channelId,
      ts: message.ts,
      markdown_text: message.text,
    });
  }
}
