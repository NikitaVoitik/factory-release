import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { parseArgs } from "node:util";
import { text } from "node:stream/consumers";
import * as v from "valibot";
import {
  CLOUD_COMMAND_BYTES,
  CLOUD_TURN_IMAGE_BYTES,
  CLOUD_TURN_IMAGE_COUNT,
  CLOUD_TURN_IMAGES_BYTES,
  CONVERSATION_TEXT_BYTES,
} from "../payload-limits.ts";
import { CODEX_REASONING_EFFORTS } from "../worker/codex-mcp.ts";

// Factory-owned native bridge. No browser, cookies, Keychain lookup, credential
// copying, or refresh-token implementation. Codex owns login/cache renewal.
const HTTP_ROOT = "https://codex-cloud-backend.chatgpt.com";

const WS_ROOT = "wss://codex-cloud-backend.chatgpt.com/";

// Matches Codex CLI's own proactive-renewal window for ChatGPT access tokens.
const REFRESH_WINDOW_SECONDS = 5 * 60;

const ID = v.pipe(v.string(), v.regex(/^(?!-)(?!\.{1,2}$)[A-Za-z0-9_.~-]{1,512}$/u));

const STRING = v.pipe(v.string(), v.nonEmpty());

const AUTH = v.object({
  auth_mode: v.literal("chatgpt"),
  tokens: v.object({ access_token: STRING, account_id: STRING }),
});

const CLAIMS = v.object({
  exp: v.number(),
  "https://api.openai.com/auth": v.object({
    chatgpt_account_id: STRING,
    user_id: v.optional(STRING),
    chatgpt_user_id: v.optional(STRING),
  }),
});

const ENVIRONMENT = v.object({ id: ID, name: STRING });

const PAGE = v.object({
  data: v.array(ENVIRONMENT),
  next_cursor: v.optional(v.nullable(STRING)),
  nextCursor: v.optional(v.nullable(STRING)),
});

// Filter native responses to identity/status metadata, never message items.
const RPC_ROW = v.object({
  id: ID,
  // Native thread summaries have a tagged status; turns have a scalar status.
  // The command-specific turn schema below still requires the scalar form.
  status: v.optional(v.union([STRING, v.object({ type: STRING })])),
  environments: v.optional(
    v.nullable(
      v.array(
        v.object({
          environmentConfigId: v.optional(v.string()),
        }),
      ),
    ),
  ),
});

const RPC_RESULT = v.object({
  thread: v.optional(v.object({ id: ID })),
  turn: v.optional(v.object({ id: ID, status: STRING })),
  model: v.optional(v.string()),
  data: v.optional(v.array(RPC_ROW)),
  nextCursor: v.optional(v.nullable(STRING)),
});

const CONVERSATION_THREAD = v.object({
  thread: v.object({
    id: ID,
    environments: v.optional(
      v.nullable(v.array(v.object({ environmentConfigId: v.optional(ID) }))),
    ),
  }),
});

const CONVERSATION_STATUS = v.picklist(["inProgress", "completed", "failed", "interrupted"]);

const CONVERSATION_TURN = v.object({
  id: ID,
  status: CONVERSATION_STATUS,
  items: v.array(
    v.union([
      v.object({
        type: v.literal("agentMessage"),
        phase: v.optional(v.nullable(v.string())),
        text: v.optional(v.string()),
        delivery: v.optional(v.nullable(v.literal("async"))),
      }),
      v.object({
        type: v.pipe(
          STRING,
          v.check((type) => type !== "agentMessage"),
        ),
      }),
    ]),
  ),
});

const CONVERSATION_TURNS = v.object({
  data: v.array(CONVERSATION_TURN),
  nextCursor: v.optional(v.nullable(STRING)),
});

type StartParameters = {
  environments: { environmentConfigId: string }[];
  deferredEnvironment: boolean;
  pluginsMcp: { productSku: string };
  model?: string;
};

class SafeFailure extends Error {}

type JsonValue =
  | string
  | number
  | boolean
  | null
  | undefined
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

function emit(value: JsonValue) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function fail(code: string): never {
  throw new SafeFailure(code);
}

async function conversationPrompt() {
  const chunks: Buffer[] = [];
  let bytes = 0;

  for await (const chunk of process.stdin) {
    const value: unknown = chunk;

    if (!(value instanceof Uint8Array)) {
      fail("stdin-prompt-invalid");
    }

    const buffer = Buffer.from(value);
    bytes += buffer.length;

    if (bytes > CONVERSATION_TEXT_BYTES) {
      fail("stdin-prompt-invalid");
    }

    chunks.push(buffer);
  }

  const prompt = Buffer.concat(chunks).toString("utf8");

  if (!prompt.trim() || Buffer.byteLength(prompt) > CONVERSATION_TEXT_BYTES) {
    fail("stdin-prompt-invalid");
  }

  return prompt;
}

// Image types identified by their bytes, never by name or a caller's claim.
const IMAGE_SIGNATURES = [
  {
    mime: "image/png",
    matches: (b: Buffer) => b.subarray(0, 8).equals(Buffer.from("\x89PNG\r\n\x1a\n", "latin1")),
  },
  { mime: "image/jpeg", matches: (b: Buffer) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  {
    mime: "image/gif",
    matches: (b: Buffer) => ["GIF87a", "GIF89a"].includes(b.toString("latin1", 0, 6)),
  },
  {
    mime: "image/webp",
    matches: (b: Buffer) =>
      b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP",
  },
];

/**
 * Hosted Codex accepts inline data-URL images in turn input and moves them to
 * its own storage. Callers pass private absolute paths of regular files.
 */
async function turnImages(paths: readonly string[] = []) {
  if (paths.length > CLOUD_TURN_IMAGE_COUNT) {
    fail("image-arguments-invalid");
  }

  const images: { type: "image"; url: string }[] = [];
  let total = 0;

  for (const path of paths) {
    if (!isAbsolute(path)) {
      fail("image-arguments-invalid");
    }

    let bytes: Buffer;

    try {
      // eslint-disable-next-line no-await-in-loop -- bounded, sequential non-following reads
      const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);

      try {
        // eslint-disable-next-line no-await-in-loop
        const info = await handle.stat();

        if (!info.isFile() || info.size === 0 || info.size > CLOUD_TURN_IMAGE_BYTES) {
          fail("image-size-invalid");
        }

        // eslint-disable-next-line no-await-in-loop
        bytes = await handle.readFile();
      } finally {
        // eslint-disable-next-line no-await-in-loop
        await handle.close();
      }
    } catch (error) {
      if (error instanceof SafeFailure) {
        throw error;
      }

      fail("image-unreadable");
    }

    total += bytes.length;

    if (
      bytes.length === 0 ||
      bytes.length > CLOUD_TURN_IMAGE_BYTES ||
      total > CLOUD_TURN_IMAGES_BYTES
    ) {
      fail("image-size-invalid");
    }

    const mime = IMAGE_SIGNATURES.find((signature) => signature.matches(bytes))?.mime;

    if (!mime) {
      fail("image-type-unsupported");
    }

    images.push({ type: "image", url: `data:${mime};base64,${bytes.toString("base64")}` });
  }

  return images;
}

function conversationReceipt(
  thread: v.InferOutput<typeof CONVERSATION_THREAD>["thread"],
  actor: string,
) {
  // A parent may pin an environment only when the complete metadata names one.
  const environments = thread.environments;

  const environmentId =
    environments?.length === 1 ? (environments[0].environmentConfigId ?? null) : null;

  return {
    id: thread.id,
    url: `https://chatgpt.com/c/${thread.id}`,
    auth_actor: actor,
    environment_id: environmentId,
  };
}

function parseCredentials(content: string) {
  const auth = v.parse(AUTH, JSON.parse(content));
  const payload = auth.tokens.access_token.split(".")[1];
  const claims = v.parse(CLAIMS, JSON.parse(Buffer.from(payload, "base64url").toString("utf8")));

  return { auth, claims };
}

async function credentials() {
  const home = process.env.CODEX_HOME ?? join(homedir(), ".codex");
  let auth: v.InferOutput<typeof AUTH>;
  let claims: v.InferOutput<typeof CLAIMS>;

  try {
    ({ auth, claims } = parseCredentials(await readFile(join(home, "auth.json"), "utf8")));
  } catch {
    return fail("cli-oauth-required: run codex login; file-backed ChatGPT OAuth is required");
  }

  // This bridge never refreshes OAuth itself. Adopt a newer login another
  // consumer wrote back to S3; as a last resort the official Codex CLI renews it
  // (from the freshest refresh token) and the renewal is written back.
  if (claims.exp <= Date.now() / 1000 + REFRESH_WINDOW_SECONDS) {
    const { refreshCodexLogin } = await import("../codex-auth-sync.ts");

    const refreshed = await refreshCodexLogin(
      home,
      { expiresAt: claims.exp, accountId: auth.tokens.account_id },
      Date.now() / 1000 + REFRESH_WINDOW_SECONDS,
    );

    if (refreshed) {
      try {
        ({ auth, claims } = parseCredentials(refreshed.toString("utf8")));
      } catch {
        fail("cli-oauth-required: run codex login; file-backed ChatGPT OAuth is required");
      }
    }
  }

  if (claims.exp <= Date.now() / 1000) {
    fail("cli-oauth-expired: renew credentials through Codex CLI");
  }

  const identity = claims["https://api.openai.com/auth"];
  const user = identity.user_id ?? identity.chatgpt_user_id;

  if (!user || auth.tokens.account_id !== identity.chatgpt_account_id) {
    fail("cli-oauth-account-mismatch");
  }

  return {
    token: auth.tokens.access_token,
    account: auth.tokens.account_id,
    actor: createHash("sha256").update(`${auth.tokens.account_id}\0${user}`).digest("hex"),
  };
}

class NativeCloud {
  private readonly auth: Awaited<ReturnType<typeof credentials>>;
  private readonly deadline = AbortSignal.timeout(110_000);
  private socket: WebSocket | undefined;
  private sequence = 0;

  constructor(auth: Awaited<ReturnType<typeof credentials>>) {
    this.auth = auth;
  }

  async get(path: string) {
    const response = await fetch(`${HTTP_ROOT}${path}`, {
      headers: {
        Authorization: `Bearer ${this.auth.token}`,
        "ChatGPT-Account-Id": this.auth.account,
      },
      redirect: "error",
      signal: AbortSignal.any([this.deadline, AbortSignal.timeout(30_000)]),
    });

    if (!response.ok) {
      await response.body?.cancel();
      fail("native-http-denied");
    }

    const body: unknown = await response.json();

    return body;
  }

  async environments() {
    const rows = new Map<string, v.InferOutput<typeof ENVIRONMENT>>();

    for (const scope of ["user", "workspace"]) {
      const cursors = new Set<string>();
      let cursor: string | null = null;

      for (let page = 0; page < 20; page++) {
        const query = new URLSearchParams({ scope, limit: "100", omitDraft: "true" });

        if (cursor) {
          query.set("cursor", cursor);
        }

        // eslint-disable-next-line no-await-in-loop -- each cursor depends on the preceding response
        const result = v.parse(PAGE, await this.get(`/v1/environment-configs?${query}`));

        for (const row of result.data) {
          rows.set(row.id, row);
        }

        cursor = result.next_cursor ?? result.nextCursor ?? null;

        if (!cursor) {
          break;
        }

        if (cursors.has(cursor) || page === 19) {
          fail("native-catalog-pagination-ambiguous");
        }

        cursors.add(cursor);
      }
    }

    return [...rows.values()].map((row) => ({ ...row, auth_actor: this.auth.actor }));
  }

  async connect() {
    const socket = new WebSocket(WS_ROOT, [
      "codex-app-server",
      "codex-client.browser",
      `openai-bearer.${this.auth.token}`,
    ]);

    this.socket = socket;
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new SafeFailure("native-connect-timeout")), 30_000);

      const done = (error?: Error) => {
        clearTimeout(timeout);
        socket.removeEventListener("open", opened);
        socket.removeEventListener("error", failed);
        socket.removeEventListener("close", failed);

        if (error) {
          reject(error);
        } else {
          resolve();
        }
      };

      const opened = () => done();
      const failed = () => done(new SafeFailure("native-connect-failed"));
      socket.addEventListener("open", opened);
      socket.addEventListener("error", failed);
      socket.addEventListener("close", failed);
    });
    await this.rpc(
      "initialize",
      {
        clientInfo: { name: "codex-browser", title: "Codex Browser", version: "browser" },
        capabilities: { experimentalApi: true, requestAttestation: false },
      },
      RPC_RESULT,
    );
  }

  rpc<T extends v.GenericSchema>(
    method: string,
    params: { readonly [key: string]: JsonValue },
    schema: T,
  ): Promise<v.InferOutput<T>> {
    const socket = this.socket;

    if (!socket || socket.readyState !== WebSocket.OPEN) {
      fail("native-socket-not-open");
    }

    const id = ++this.sequence;

    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timeout);
        socket.removeEventListener("message", message);
        socket.removeEventListener("close", closed);
        socket.removeEventListener("error", closed);
      };

      const closed = () => {
        cleanup();
        reject(new SafeFailure("native-read-failed"));
      };

      const timeout = setTimeout(() => {
        cleanup();
        reject(new SafeFailure("native-rpc-timeout"));
      }, 90_000);

      const message = (event: MessageEvent) => {
        try {
          const value = v.parse(v.record(v.string(), v.unknown()), JSON.parse(String(event.data)));

          if (value.method && value.id !== undefined) {
            // Never approve mutations or supply invented user responses.
            socket.send(
              JSON.stringify({
                id: value.id,
                error: { code: -32601, message: "Use the Cloud UI for approval" },
              }),
            );
          }

          if (value.id !== id || value.method) {
            return;
          }

          cleanup();

          if (value.error) {
            reject(new SafeFailure("native-rpc-denied"));
          } else {
            resolve(v.parse(schema, value.result));
          }
        } catch {
          cleanup();
          reject(new SafeFailure("native-response-invalid"));
        }
      };

      socket.addEventListener("message", message);
      socket.addEventListener("close", closed);
      socket.addEventListener("error", closed);
      socket.send(JSON.stringify({ id, method, params }));
    });
  }

  close() {
    this.socket?.close();
  }
}

async function main() {
  const [command, ...args] = process.argv.slice(2);

  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      env: { type: "string" },
      model: { type: "string" },
      "reasoning-effort": { type: "string" },
      limit: { type: "string" },
      "auth-actor": { type: "string" },
      image: { type: "string", multiple: true },
    },
  });

  if (values.image && !["exec", "conversation-continue"].includes(command ?? "")) {
    fail("image-arguments-invalid");
  }

  // Read and validate before any credential use or remote request.
  const images = await turnImages(values.image);

  const effort =
    values["reasoning-effort"] === undefined
      ? undefined
      : v.parse(v.picklist(CODEX_REASONING_EFFORTS), values["reasoning-effort"]);

  const auth = await credentials();

  if (
    ["conversation-create", "conversation-continue", "conversation-turn"].includes(command ?? "") &&
    !values["auth-actor"]
  ) {
    fail("cli-auth-actor-required");
  }

  if (values["auth-actor"] && values["auth-actor"] !== auth.actor) {
    fail("cli-auth-actor-changed");
  }

  const cloud = new NativeCloud(auth);

  try {
    if (command === "envs") {
      emit(await cloud.environments());

      return;
    }

    if (command === "exec") {
      const environmentId = v.parse(ID, values.env);

      if (positionals.length !== 1 || positionals[0] !== "-") {
        fail("stdin-prompt-required");
      }

      const prompt = await text(process.stdin);

      if (!prompt.trim() || Buffer.byteLength(prompt) > CLOUD_COMMAND_BYTES) {
        fail("stdin-prompt-invalid");
      }

      const config = v.parse(
        v.object({
          ...ENVIRONMENT.entries,
          status: v.optional(v.string()),
          latest_ready_version_id: v.optional(v.nullable(STRING)),
        }),
        await cloud.get(`/v1/environment-configs/${encodeURIComponent(environmentId)}`),
      );

      if (
        config.id !== environmentId ||
        (!config.latest_ready_version_id && config.status !== "ready")
      ) {
        fail("environment-not-ready");
      }

      await cloud.connect();

      const startParameters: StartParameters = {
        environments: [{ environmentConfigId: environmentId }],
        deferredEnvironment: true,
        pluginsMcp: { productSku: "codex" },
      };

      if (values.model) {
        startParameters.model = values.model;
      }

      const started = v.parse(
        v.object({ thread: v.object({ id: ID }), model: v.optional(v.string()) }),
        await cloud.rpc("thread/start", startParameters, RPC_RESULT),
      );

      const receipt = {
        id: started.thread.id,
        url: `https://chatgpt.com/c/${started.thread.id}`,
        auth_actor: auth.actor,
      };

      emit(receipt); // Preserve partial creation identity; never retry submission.

      const turn = v.parse(
        v.object({ turn: v.object({ id: ID, status: STRING }) }),
        await cloud.rpc(
          "turn/start",
          {
            threadId: receipt.id,
            input: [{ type: "text", text: prompt }, ...images],
            effort,
          },
          RPC_RESULT,
        ),
      );

      emit({ ...receipt, turn_id: turn.turn.id, status: turn.turn.status });

      return;
    }

    if (command === "conversation-create") {
      const environmentId = v.parse(ID, values.env);

      if (positionals.length !== 0) {
        fail("conversation-arguments-invalid");
      }

      const config = v.parse(
        v.object({
          ...ENVIRONMENT.entries,
          status: v.optional(v.string()),
          latest_ready_version_id: v.optional(v.nullable(STRING)),
        }),
        await cloud.get(`/v1/environment-configs/${encodeURIComponent(environmentId)}`),
      );

      if (
        config.id !== environmentId ||
        (!config.latest_ready_version_id && config.status !== "ready")
      ) {
        fail("environment-not-ready");
      }

      await cloud.connect();

      const parameters: StartParameters = {
        environments: [{ environmentConfigId: environmentId }],
        deferredEnvironment: true,
        pluginsMcp: { productSku: "codex" },
      };

      if (values.model) {
        parameters.model = values.model;
      }

      const started = await cloud.rpc("thread/start", parameters, CONVERSATION_THREAD);

      emit(conversationReceipt(started.thread, auth.actor));

      return;
    }

    if (command === "conversation-continue" || command === "conversation-turn") {
      if (
        positionals.length !== 2 ||
        (command === "conversation-continue" && positionals[1] !== "-")
      ) {
        fail("conversation-arguments-invalid");
      }

      const threadId = v.parse(ID, positionals[0]);
      const environmentId = v.parse(ID, values.env);
      const turnId = command === "conversation-turn" ? v.parse(ID, positionals[1]) : undefined;
      const prompt = command === "conversation-continue" ? await conversationPrompt() : undefined;
      await cloud.connect();

      const read = await cloud.rpc(
        "thread/read",
        { threadId, includeTurns: false },
        CONVERSATION_THREAD,
      );

      if (read.thread.id !== threadId) {
        fail("native-conversation-thread-mismatch");
      }

      const receipt = conversationReceipt(read.thread, auth.actor);

      if (receipt.environment_id !== environmentId) {
        fail("native-conversation-environment-mismatch");
      }

      if (command === "conversation-continue") {
        const accepted = await cloud.rpc(
          "turn/start",
          {
            threadId,
            input: [{ type: "text", text: prompt }, ...images],
            model: values.model,
            effort,
          },
          v.object({
            turn: v.object({ id: ID, status: v.picklist(["inProgress", "completed"]) }),
          }),
        );

        emit({ ...receipt, turn_id: accepted.turn.id, status: accepted.turn.status });

        return;
      }

      // Search the requested identity, not the newest turn. Exhaust bounded pages
      // before emitting so duplicate identities or incomplete paging fail closed.
      const ids = new Set<string>();
      const cursors = new Set<string>();
      let cursor: string | undefined;
      let target: v.InferOutput<typeof CONVERSATION_TURN> | undefined;

      for (let page = 0; page < 20; page++) {
        // eslint-disable-next-line no-await-in-loop -- native cursor pages are sequential
        const result = await cloud.rpc(
          "thread/turns/list",
          { threadId, limit: 100, cursor, itemsView: "full", sortDirection: "desc" },
          CONVERSATION_TURNS,
        );

        for (const turn of result.data) {
          if (ids.has(turn.id)) {
            fail("native-conversation-turn-pagination-ambiguous");
          }

          ids.add(turn.id);

          if (turn.id === turnId) {
            target = turn;
          }
        }

        cursor = result.nextCursor ?? undefined;

        if (!cursor) {
          break;
        }

        if (cursors.has(cursor) || page === 19) {
          fail("native-conversation-turn-pagination-ambiguous");
        }

        cursors.add(cursor);
      }

      let reply: string | null = null;

      if (target?.status === "completed") {
        const answers = target.items.filter(
          (item): item is Extract<typeof item, { text?: string }> =>
            item.type === "agentMessage" &&
            "phase" in item &&
            item.phase === "final_answer" &&
            item.delivery !== "async",
        );

        const answer = answers[0]?.text;

        if (
          answers.length !== 1 ||
          !answer?.trim() ||
          Buffer.byteLength(answer) > CONVERSATION_TEXT_BYTES
        ) {
          fail("native-conversation-final-answer-invalid");
        }

        reply = answer;
      }

      emit({
        ...receipt,
        turn_id: turnId,
        status: target?.status ?? "notVisible",
        reply,
      });

      return;
    }

    if (command === "list") {
      const limit = Number(values.limit ?? "100");

      if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
        fail("list-limit-invalid");
      }

      await cloud.connect();

      const pageSchema = v.object({
        nextCursor: v.optional(v.nullable(STRING)),
        data: v.array(
          v.object({
            id: ID,
            environments: v.optional(
              v.nullable(v.array(v.object({ environmentConfigId: v.optional(v.string()) }))),
            ),
          }),
        ),
      });

      const rows: v.InferOutput<typeof pageSchema>["data"] = [];
      const cursors = new Set<string>();
      let cursor: string | undefined;

      do {
        const result = v.parse(
          pageSchema,
          // eslint-disable-next-line no-await-in-loop -- each native page depends on its cursor
          await cloud.rpc("thread/list", { limit, cursor, useStateDbOnly: true }, RPC_RESULT),
        );

        rows.push(...result.data);
        cursor = result.nextCursor ?? undefined;

        if (cursor && cursors.has(cursor)) {
          fail("native-thread-pagination-ambiguous");
        }

        if (cursor) {
          cursors.add(cursor);
        }
        // The command-wide deadline bounds pagination; never truncate silently.
      } while (cursor);

      emit(rows.map((row) => ({ ...row, auth_actor: auth.actor })));

      return;
    }

    if (command === "status") {
      const id = v.parse(ID, positionals[0]);
      await cloud.connect();
      await cloud.rpc("thread/read", { threadId: id, includeTurns: false }, RPC_RESULT);

      const turns = v.parse(
        v.object({ data: v.array(v.object({ id: ID, status: STRING })) }),
        await cloud.rpc(
          "thread/turns/list",
          {
            threadId: id,
            limit: 1,
            itemsView: "notLoaded",
            sortDirection: "desc",
          },
          RPC_RESULT,
        ),
      );

      const turn = turns.data[0];
      emit({
        id,
        url: `https://chatgpt.com/c/${id}`,
        turn_id: turn?.id,
        status: turn?.status ?? "no-turns",
        auth_actor: auth.actor,
      });

      if (turn?.status === "failed" || turn?.status === "interrupted") {
        process.exitCode = 1;
      }

      return;
    }

    fail("unknown-command");
  } finally {
    cloud.close();
  }
}

void main().catch((error) => {
  // Never print provider messages, schema/parser excerpts, causes, or headers.
  process.stderr.write(
    `${error instanceof SafeFailure ? error.message : "native-cloud-command-failed-safely"}\n`,
  );
  process.exitCode = 1;
});
