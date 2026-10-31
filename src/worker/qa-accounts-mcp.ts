#!/usr/bin/env -S node --experimental-strip-types
/**
 * Attempt-scoped factory stdio MCP for staging QA accounts. The staging QA
 * password is the backend's admin signup password, so only this process reads
 * it. The agent receives tokens for throwaway accounts and calls the API itself.
 */
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { once } from "node:events";
import { parse } from "dotenv";
import * as v from "valibot";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

type JsonObject = { [key: string]: Json };

type Configuration = { base: URL; secrets: string };

type Credentials = { email: string; password: string };

type Tool = { name: string; description: string; inputSchema: JsonObject };

const FRAME_LIMIT = 64 * 1024;

const RESPONSE_LIMIT = 1024 * 1024;

const JSON_SCHEMA: v.GenericSchema<unknown, Json> = v.lazy(() =>
  v.union([
    v.null(),
    v.boolean(),
    v.pipe(v.number(), v.finite()),
    v.string(),
    v.array(JSON_SCHEMA),
    v.record(v.string(), JSON_SCHEMA),
  ]),
);

const ACCOUNT_EMAIL = v.pipe(v.string(), v.regex(/^qa-[a-z0-9][a-z0-9-]{0,63}@example\.com$/));

const CREATE_ACCOUNT_SCHEMA = v.strictObject({
  email: ACCOUNT_EMAIL,
  planId: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1))),
  admin: v.optional(v.boolean(), false),
});

const SIGN_IN_SCHEMA = v.strictObject({ email: v.optional(ACCOUNT_EMAIL) });

const PLANS_SCHEMA = v.pipe(
  v.array(
    v.object({
      id: v.number(),
      name: v.string(),
      period: v.nullish(v.string()),
      type: v.nullish(v.string()),
      mode: v.nullish(v.string()),
      tokens: v.nullish(v.number()),
    }),
  ),
  v.maxLength(200),
);

const PROFILE_SCHEMA = v.object({
  isAdmin: v.boolean(),
  hasSubscription: v.nullish(v.boolean()),
  account: v.object({ emailVerified: v.nullish(v.boolean()) }),
});

const LOGIN_SCHEMA = v.object({
  accessToken: v.pipe(v.string(), v.minLength(1), v.maxLength(16_384), v.regex(/^[\x21-\x7e]+$/)),
});

const RPC_SCHEMA = v.object({
  jsonrpc: v.literal("2.0"),
  id: v.optional(
    v.union([v.null(), v.pipe(v.string(), v.maxLength(128)), v.pipe(v.number(), v.finite())]),
  ),
  method: v.string(),
  params: v.optional(JSON_SCHEMA),
});

const CALL_SCHEMA = v.object({
  name: v.picklist(["list_plans", "create_account", "sign_in"]),
  arguments: v.optional(JSON_SCHEMA),
});

const INITIALIZE_SCHEMA = v.object({
  protocolVersion: v.picklist(["2024-11-05", "2025-03-26", "2025-06-18"]),
});

const TOOLS: Tool[] = [
  {
    name: "list_plans",
    description: "List staging subscription plans (id, name, period, type, mode, tokens).",
    inputSchema: { type: "object", additionalProperties: false, properties: {} },
  },
  {
    name: "create_account",
    description:
      "Create a verified staging account for a new qa-<unique>@example.com email, optionally grant a plan by id from list_plans, and drop admin unless admin=true. Returns the final isAdmin, hasSubscription and emailVerified plus a fresh accessToken for Authorization: Bearer. Sign in through browser forms with that email and the literal PRODUCT_STAGING_QA_PASSWORD.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["email"],
      properties: {
        email: { type: "string", description: "New qa-<unique>@example.com address." },
        planId: { type: "integer", minimum: 1 },
        admin: { type: "boolean", default: false },
      },
    },
  },
  {
    name: "sign_in",
    description:
      "Return a fresh accessToken for a qa-<unique>@example.com account this run created, or for the shared QA account when email is omitted. Sign in again after changing an account's plan or admin state.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: { email: { type: "string" } },
    },
  },
];

class SafeFailure extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

function fail(code: string): never {
  throw new SafeFailure(code);
}

function configuration(): Configuration {
  try {
    const raw = process.env.FACTORY_QA_BACKEND_URL;
    const secrets = process.env.FACTORY_QA_BACKEND_SECRETS_FILE;

    if (!raw || !secrets || !isAbsolute(secrets)) {
      fail("configuration_unavailable");
    }

    const base = new URL(raw);

    if (base.protocol !== "https:" || base.username || base.password || base.search || base.hash) {
      fail("configuration_unavailable");
    }

    // URI versioning prefixes only routes that declare a version; auth routes
    // live at the configured root.
    base.pathname = `${base.pathname.replace(/\/+$/, "")}/`;

    return { base, secrets };
  } catch {
    return fail("configuration_unavailable");
  }
}

async function credentials(file: string): Promise<Credentials> {
  let handle;

  try {
    const before = await lstat(file);

    if (!before.isFile() || before.isSymbolicLink()) {
      fail("credentials_unavailable");
    }

    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = await handle.stat();

    if (
      !stat.isFile() ||
      stat.size > FRAME_LIMIT ||
      stat.size === 0 ||
      (stat.mode & 0o077) !== 0 ||
      !process.getuid ||
      stat.uid !== process.getuid() ||
      stat.dev !== before.dev ||
      stat.ino !== before.ino
    ) {
      fail("credentials_unavailable");
    }

    const buffer = Buffer.alloc(FRAME_LIMIT + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const values = parse(buffer.subarray(0, bytesRead));
    const email = values.PRODUCT_STAGING_QA_EMAIL;
    const password = values.PRODUCT_STAGING_QA_PASSWORD;

    if (bytesRead > FRAME_LIMIT || !email || !password) {
      fail("credentials_unavailable");
    }

    return { email, password };
  } catch {
    return fail("credentials_unavailable");
  } finally {
    await handle?.close();
  }
}

async function responseJson(response: Response): Promise<Json | undefined> {
  const reader = response.body?.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;

  if (!reader) {
    return undefined;
  }

  try {
    for (;;) {
      // eslint-disable-next-line no-await-in-loop -- Consume one stream chunk at a time to enforce the byte bound.
      const { done, value } = await reader.read();

      if (done) {
        break;
      }

      length += value.byteLength;

      if (length > RESPONSE_LIMIT) {
        fail("response_too_large");
      }

      chunks.push(value);
    }
  } finally {
    await reader.cancel();
  }

  const text = Buffer.concat(chunks).toString("utf8");

  if (!text) {
    return undefined;
  }

  try {
    const parsed = v.safeParse(JSON_SCHEMA, JSON.parse(text));

    return parsed.success ? parsed.output : fail("invalid_response_json");
  } catch {
    return fail("invalid_response_json");
  }
}

// One setup step. Failures name the route and status, never the response body.
async function step(
  config: Configuration,
  method: "GET" | "POST" | "DELETE",
  path: string,
  options: { token?: string; body?: JsonObject } = {},
): Promise<Json | undefined> {
  const headers = new Headers();

  const request: RequestInit = {
    method,
    headers,
    redirect: "manual",
    signal: AbortSignal.timeout(20_000),
  };

  if (options.token) {
    headers.set("Authorization", `Bearer ${options.token}`);
  }

  if (options.body) {
    headers.set("Content-Type", "application/json");
    request.body = JSON.stringify(options.body);
  }

  let response: Response;

  try {
    response = await fetch(new URL(path, config.base), request);
  } catch {
    return fail("request_failed");
  }

  if (!response.ok) {
    await response.body?.cancel();
    fail(`${path.split("/").join("_")}_http_${response.status}`);
  }

  return responseJson(response);
}

async function login(config: Configuration, email: string, password: string): Promise<string> {
  const parsed = v.safeParse(
    LOGIN_SCHEMA,
    await step(config, "POST", "auth/login/v2", { body: { email, password } }),
  );

  return parsed.success ? parsed.output.accessToken : fail("login_failed");
}

async function listPlans(config: Configuration, installed: Credentials): Promise<JsonObject> {
  const token = await login(config, installed.email, installed.password);

  const plans = v.safeParse(
    PLANS_SCHEMA,
    await step(config, "GET", "subscription/shortened", { token }),
  );

  if (!plans.success) {
    fail("invalid_response_json");
  }

  return {
    plans: plans.output.map((plan) => ({
      id: plan.id,
      name: plan.name,
      period: plan.period ?? null,
      type: plan.type ?? null,
      mode: plan.mode ?? null,
      tokens: plan.tokens ?? null,
    })),
  };
}

async function createAccount(
  config: Configuration,
  installed: Credentials,
  argumentsValue: Json | undefined,
): Promise<JsonObject> {
  const parsed = v.safeParse(CREATE_ACCOUNT_SCHEMA, argumentsValue);

  if (!parsed.success) {
    fail("invalid_arguments");
  }

  const { email, planId, admin } = parsed.output;
  const { password } = installed;

  // The admin signup password starts the account verified and admin, which
  // also authorizes granting its own plan.
  await step(config, "POST", "auth/signup", { body: { email, password, name: "QA" } });
  const token = await login(config, email, password);

  if (planId !== undefined) {
    await step(config, "POST", "subscription/grant", {
      token,
      body: { email, subscriptionId: planId, count: 1 },
    });
  }

  if (!admin) {
    await step(config, "DELETE", "user/admin/self", { token });
  }

  // A fresh token carries the final plan and admin claims.
  const accessToken = await login(config, email, password);

  const profile = v.safeParse(
    PROFILE_SCHEMA,
    await step(config, "GET", "auth/profile", { token: accessToken }),
  );

  if (!profile.success) {
    fail("invalid_response_json");
  }

  return {
    email,
    planId: planId ?? null,
    isAdmin: profile.output.isAdmin,
    hasSubscription: profile.output.hasSubscription ?? false,
    emailVerified: profile.output.account.emailVerified ?? false,
    accessToken,
    browserPassword: "PRODUCT_STAGING_QA_PASSWORD",
  };
}

async function signIn(
  config: Configuration,
  installed: Credentials,
  argumentsValue: Json | undefined,
): Promise<JsonObject> {
  const parsed = v.safeParse(SIGN_IN_SCHEMA, argumentsValue ?? {});

  if (!parsed.success) {
    fail("invalid_arguments");
  }

  const email = parsed.output.email ?? installed.email;

  return { email, accessToken: await login(config, email, installed.password) };
}

async function callTool(
  name: v.InferOutput<typeof CALL_SCHEMA>["name"],
  argumentsValue: Json | undefined,
): Promise<{ result: JsonObject } | { error: string }> {
  try {
    const config = configuration();
    const installed = await credentials(config.secrets);

    if (name === "list_plans") {
      return { result: await listPlans(config, installed) };
    }

    return {
      result:
        name === "create_account"
          ? await createAccount(config, installed, argumentsValue)
          : await signIn(config, installed, argumentsValue),
    };
  } catch (error) {
    return { error: error instanceof SafeFailure ? error.code : "request_failed" };
  }
}

async function write(value: JsonObject): Promise<void> {
  if (!process.stdout.write(`${JSON.stringify(value)}\n`)) {
    await once(process.stdout, "drain");
  }
}

async function frame(line: Buffer): Promise<void> {
  let decoded: unknown;

  try {
    decoded = JSON.parse(line.toString("utf8"));
  } catch {
    await write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });

    return;
  }

  const parsed = v.safeParse(RPC_SCHEMA, decoded);

  if (!parsed.success) {
    await write({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid request" } });

    return;
  }

  const { id, method, params } = parsed.output;

  // Notifications never receive replies.
  if (id === undefined) {
    return;
  }

  if (method === "initialize") {
    const initialization = v.safeParse(INITIALIZE_SCHEMA, params);

    await write({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: initialization.success
          ? initialization.output.protocolVersion
          : "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "factory-qa-accounts", version: "1.0.0" },
      },
    });
  } else if (method === "ping") {
    await write({ jsonrpc: "2.0", id, result: {} });
  } else if (method === "tools/list") {
    await write({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
  } else if (method === "tools/call") {
    const call = v.safeParse(CALL_SCHEMA, params);

    if (!call.success) {
      await write({ jsonrpc: "2.0", id, error: { code: -32602, message: "Invalid params" } });

      return;
    }

    const reply = await callTool(call.output.name, call.output.arguments);

    await write({
      jsonrpc: "2.0",
      id,
      result: {
        content: [{ type: "text", text: JSON.stringify(reply) }],
        isError: "error" in reply,
      },
    });
  } else {
    await write({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
  }
}

async function main(): Promise<void> {
  // Await every frame: input backpressure serializes account setup.
  let pending = Buffer.alloc(0);
  let oversized = false;

  for await (const chunk of process.stdin) {
    if (!Buffer.isBuffer(chunk)) {
      fail("invalid_transport");
    }

    let start = 0;

    while (start < chunk.length) {
      const newline = chunk.indexOf(10, start);
      const part = chunk.subarray(start, newline === -1 ? chunk.length : newline);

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
        // eslint-disable-next-line no-await-in-loop -- Protocol writes must respect stdout backpressure.
        await write({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: "Frame too large" },
        });
      } else if (pending.length) {
        // eslint-disable-next-line no-await-in-loop -- Serialize account setup; never queue mutations.
        await frame(pending);
      }

      pending = Buffer.alloc(0);
      oversized = false;
      start = newline + 1;
    }
  }

  if (pending.length || oversized) {
    await write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Incomplete frame" } });
  }
}

process.stdout.on("error", () => {
  process.exitCode = 1;
  process.stdin.destroy();
});

main().catch(() => {
  // Protocol stdout only; never expose raw network or credential exceptions.
  process.exitCode = 1;
  process.stdin.destroy();
});
