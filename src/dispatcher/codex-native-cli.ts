import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { text } from "node:stream/consumers";
import * as v from "valibot";
import { CLOUD_COMMAND_BYTES } from "../payload-limits.ts";

// Factory-owned native bridge. No browser, cookies, Keychain lookup, credential
// copying, or refresh-token implementation. Codex owns login/cache renewal.
const HTTP_ROOT = "https://codex-cloud-backend.chatgpt.com";

const WS_ROOT = "wss://codex-cloud-backend.chatgpt.com/";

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

async function credentials() {
  let auth: v.InferOutput<typeof AUTH>;
  let claims: v.InferOutput<typeof CLAIMS>;

  try {
    auth = v.parse(
      AUTH,
      JSON.parse(
        await readFile(
          join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "auth.json"),
          "utf8",
        ),
      ),
    );
    const payload = auth.tokens.access_token.split(".")[1];
    claims = v.parse(CLAIMS, JSON.parse(Buffer.from(payload, "base64url").toString("utf8")));
  } catch {
    return fail("cli-oauth-required: run codex login; file-backed ChatGPT OAuth is required");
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
    await this.rpc("initialize", {
      clientInfo: { name: "codex-browser", title: "Codex Browser", version: "browser" },
      capabilities: { experimentalApi: true, requestAttestation: false },
    });
  }

  rpc(
    method: string,
    params: { readonly [key: string]: JsonValue },
  ): Promise<v.InferOutput<typeof RPC_RESULT>> {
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
            resolve(v.parse(RPC_RESULT, value.result));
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
      limit: { type: "string" },
      "auth-actor": { type: "string" },
    },
  });

  const auth = await credentials();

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
        await cloud.rpc("thread/start", startParameters),
      );

      const receipt = {
        id: started.thread.id,
        url: `https://chatgpt.com/c/${started.thread.id}`,
        auth_actor: auth.actor,
      };

      emit(receipt); // Preserve partial creation identity; never retry submission.

      const turn = v.parse(
        v.object({ turn: v.object({ id: ID, status: STRING }) }),
        await cloud.rpc("turn/start", {
          threadId: receipt.id,
          input: [{ type: "text", text: prompt }],
        }),
      );

      emit({ ...receipt, turn_id: turn.turn.id, status: turn.turn.status });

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
          await cloud.rpc("thread/list", { limit, cursor, useStateDbOnly: true }),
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
      await cloud.rpc("thread/read", { threadId: id, includeTurns: false });

      const turns = v.parse(
        v.object({ data: v.array(v.object({ id: ID, status: STRING })) }),
        await cloud.rpc("thread/turns/list", {
          threadId: id,
          limit: 1,
          itemsView: "notLoaded",
          sortDirection: "desc",
        }),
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
