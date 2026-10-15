#!/usr/bin/env -S node --experimental-strip-types
/**
 * Attempt-scoped factory stdio MCP, not product MCP. Authentication exists only
 * inside a single call; the trusted parent supplies all configuration.
 */
import { constants } from "node:fs";
import { lstat, mkdir, open } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { once } from "node:events";
import { isDeepStrictEqual } from "node:util";
import { parse } from "dotenv";
import * as v from "valibot";
import { null_ as nullSchema } from "valibot";
import { localMcpOAuth, OAuthFailure, type OAuthAcquisitionReceipt } from "./backend-oauth.ts";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

type JsonObject = { [key: string]: Json };

type Receipt = {
  startedAt: string;
  finishedAt?: string;
  method?: string;
  path?: string;
  authScheme: "JWT Bearer" | "API Key" | "MCP OAuth" | "None";
  credentialReused?: boolean;
  oauthAcquisition?: OAuthAcquisitionReceipt;
  loginHttpStatus?: number;
  keyAcquisition?: {
    status: "reused" | "created" | "denied" | "failed" | "retained";
    lookupHttpStatus?: number;
    createHttpStatus?: number;
    response?: { status: number; contentType: string; schema: Json };
  };
  response?: { status: number; contentType: string; schema: Json };
  assertions?: { index: number; matches: boolean; actualType: string }[];
  error?: string;
};

const FRAME_LIMIT = 64 * 1024;

const RESPONSE_LIMIT = 1024 * 1024;

const METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"] as const;

const DEFAULT_EMAIL = "PRODUCT_STAGING_QA_EMAIL";

const LOCAL_PASSWORD = "PRODUCT_LOCAL_QA_PASSWORD";

const retainedCredentials = new Map<string, string>();

const mcpSessions = new Map<string, string>();

const SENSITIVE_KEY =
  /password|passwd|secret|token|credential|authorization|cookie|api.?key|private.?key|session/i;

const JSON_SCHEMA: v.GenericSchema<unknown, Json> = v.lazy(() =>
  v.union([
    nullSchema(),
    v.boolean(),
    v.pipe(v.number(), v.finite()),
    v.string(),
    v.array(JSON_SCHEMA),
    v.record(v.string(), JSON_SCHEMA),
  ]),
);

const INPUT_SCHEMA = v.strictObject({
  auth: v.optional(v.picklist(["jwt", "api-key", "none", "mcp-oauth"]), "jwt"),
  email: v.optional(
    v.union([
      v.literal(DEFAULT_EMAIL),
      v.pipe(v.string(), v.regex(/^qa-[a-z0-9][a-z0-9-]{0,63}@example\.com$/)),
    ]),
    DEFAULT_EMAIL,
  ),
  method: v.optional(v.picklist(METHODS), "GET"),
  path: v.pipe(v.string(), v.maxLength(512), v.regex(/^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*\/?$/)),
  body: v.optional(JSON_SCHEMA),
  reuseCredential: v.optional(v.boolean(), false),
  query: v.optional(
    v.pipe(
      v.record(
        v.pipe(v.string(), v.check(safeKey)),
        v.union([
          v.pipe(v.string(), v.maxLength(512)),
          v.pipe(v.number(), v.finite()),
          v.boolean(),
        ]),
      ),
      v.check((value) => Object.keys(value).length <= 32),
    ),
    {},
  ),
  assertions: v.optional(
    v.pipe(
      v.array(
        v.strictObject({
          path: v.pipe(
            v.array(
              v.pipe(
                v.string(),
                v.check((part) => safeKey(part) || /^(0|[1-9][0-9]{0,5})$/.test(part)),
              ),
            ),
            v.maxLength(16),
          ),
          equals: JSON_SCHEMA,
        }),
      ),
      v.maxLength(32),
    ),
    [],
  ),
});

const RPC_SCHEMA = v.object({
  jsonrpc: v.literal("2.0"),
  id: v.optional(
    v.union([nullSchema(), v.pipe(v.string(), v.maxLength(128)), v.pipe(v.number(), v.finite())]),
  ),
  method: v.string(),
  params: v.optional(JSON_SCHEMA),
});

const CALL_SCHEMA = v.object({
  name: v.picklist(["backend_request", "list_plans", "create_account"]),
  arguments: v.optional(JSON_SCHEMA),
});

const ACCOUNT_EMAIL = v.pipe(v.string(), v.regex(/^qa-[a-z0-9][a-z0-9-]{0,63}@example\.com$/));

const CREATE_ACCOUNT_SCHEMA = v.strictObject({
  email: ACCOUNT_EMAIL,
  planId: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1))),
  admin: v.optional(v.boolean(), false),
});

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

const INITIALIZE_SCHEMA = v.object({
  protocolVersion: v.picklist(["2024-11-05", "2025-03-26", "2025-06-18"]),
});

const LOGIN_SCHEMA = v.object({
  accessToken: v.pipe(v.string(), v.minLength(1), v.maxLength(16_384), v.regex(/^[\x21-\x7e]+$/)),
});

type Input = v.InferOutput<typeof INPUT_SCHEMA>;

type Configuration = { base: URL; secrets: string; evidence: string; runtime: "local" | "staging" };

type McpResult =
  | {
      protocolVersion: string;
      capabilities: { tools: JsonObject };
      serverInfo: { name: string; version: string };
    }
  | { tools: Tool[] }
  | { content: { type: "text"; text: string }[]; isError: boolean }
  | JsonObject;

type RpcReply = {
  jsonrpc: "2.0";
  id: string | number | null;
} & ({ result: McpResult } | { error: { code: number; message: string } });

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

function object(value: Json | undefined): value is JsonObject {
  // Values already passed JSON_SCHEMA; this checks only the container kind.
  return v.is(v.object({}), value);
}

function typeOf(value: Json | undefined): string {
  if (value === undefined) {
    return "missing";
  }

  if (value === null) {
    return "null";
  }

  if (Array.isArray(value)) {
    return "array";
  }

  if (v.is(v.string(), value)) {
    return "string";
  }

  if (v.is(v.number(), value)) {
    return "number";
  }

  return v.is(v.boolean(), value) ? "boolean" : "object";
}

function parseJson(text: string, errorCode: string): Json {
  try {
    // Bound nesting before recursive schema validation, including hostile
    // frames and backend JSON. Braces inside strings are not structural.
    let depth = 0;
    let quoted = false;

    for (let index = 0; index < text.length; index++) {
      const character = text[index];

      if (quoted && character === "\\") {
        index++;
        continue;
      }

      if (character === '"') {
        quoted = !quoted;
      } else if (!quoted && (character === "{" || character === "[")) {
        if (++depth > 32) {
          fail(errorCode);
        }
      } else if (!quoted && (character === "}" || character === "]")) {
        depth--;
      }
    }

    const parsed = v.safeParse(JSON_SCHEMA, JSON.parse(text));

    if (!parsed.success) {
      fail(errorCode);
    }

    return parsed.output;
  } catch {
    return fail(errorCode);
  }
}

function safeKey(key: string): boolean {
  return (
    /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(key) &&
    !SENSITIVE_KEY.test(key) &&
    !["__proto__", "constructor", "prototype"].includes(key)
  );
}

function validateJson(value: Json, depth = 0, budget = { nodes: 0 }): void {
  if (++budget.nodes > 2048 || depth > 16) {
    fail("invalid_arguments");
  }

  if (Array.isArray(value)) {
    for (const child of value) {
      validateJson(child, depth + 1, budget);
    }
  } else if (object(value)) {
    for (const [key, child] of Object.entries(value)) {
      if (SENSITIVE_KEY.test(key)) {
        fail("credential_body_forbidden");
      }

      validateJson(child, depth + 1, budget);
    }
  }
}

function requestPath(value: string, runtime: Configuration["runtime"]): string {
  const segments = value.toLowerCase().split("/");
  const compact = segments.map((part) => part.replace(/[-_]/g, ""));

  if (
    (compact.includes("mcp") && runtime !== "local") ||
    (runtime === "local" &&
      compact.some((part) =>
        ["register", "authorize", "token", "callback", "revoke"].includes(part),
      )) ||
    (compact.includes("auth") && compact.some((part) => /login|token|refresh/.test(part)))
  ) {
    fail("restricted_path");
  }

  return value;
}

function requireIsolatedKeyMutation(args: Input, sharedEmail: string): void {
  if (
    args.email === sharedEmail &&
    !["GET", "HEAD"].includes(args.method) &&
    args.path
      .toLowerCase()
      .split("/")
      .some((part) => /^api[-_]?keys?$/.test(part))
  ) {
    fail("isolated_account_required");
  }
}

function input(value: Json | undefined, config: Configuration): Input {
  const parsed = v.safeParse(INPUT_SCHEMA, value);

  if (!parsed.success) {
    fail("invalid_arguments");
  }

  const args = parsed.output;
  args.path = requestPath(args.path, config.runtime);

  if (config.runtime !== "local" && ["none", "mcp-oauth"].includes(args.auth)) {
    fail("local_runtime_required");
  }

  if (config.runtime === "local" && args.auth !== "none" && args.email === DEFAULT_EMAIL) {
    fail("isolated_account_required");
  }

  if (args.reuseCredential && !["api-key", "mcp-oauth"].includes(args.auth)) {
    fail("invalid_arguments");
  }

  if (args.path.split("/").includes("mcp") && args.auth === "jwt") {
    fail("mcp_auth_required");
  }

  requireIsolatedKeyMutation(args, DEFAULT_EMAIL);

  if (args.body !== undefined) {
    if (args.method === "GET" || args.method === "HEAD") {
      fail("body_forbidden");
    }

    if (args.path === "auth/signup" && config.runtime === "local") {
      if (
        args.auth !== "none" ||
        args.method !== "POST" ||
        !object(args.body) ||
        args.email === DEFAULT_EMAIL ||
        args.body.email !== args.email ||
        args.body.password !== LOCAL_PASSWORD
      ) {
        fail("isolated_signup_required");
      }

      const { password: _password, ...publicBody } = args.body;
      validateJson(publicBody);
    } else {
      validateJson(args.body);
    }
  }

  for (const assertion of args.assertions) {
    validateJson(assertion.equals);
  }

  return args;
}

function configuration(): Configuration {
  try {
    const raw = process.env.FACTORY_QA_BACKEND_URL;
    const secrets = process.env.FACTORY_QA_BACKEND_SECRETS_FILE;
    const evidence = process.env.FACTORY_QA_BACKEND_EVIDENCE_DIR;
    const runtime = process.env.FACTORY_QA_BACKEND_RUNTIME ?? "staging";

    if (!raw || !secrets || !evidence) {
      fail("configuration_unavailable");
    }

    const base = new URL(raw);

    if (
      !["local", "staging"].includes(runtime) ||
      (runtime === "local"
        ? !["http:", "https:"].includes(base.protocol) ||
          !["127.0.0.1", "localhost", "[::1]"].includes(base.hostname)
        : base.protocol !== "https:") ||
      base.username ||
      base.password ||
      base.search ||
      base.hash ||
      raw.includes("?") ||
      raw.includes("#") ||
      !isAbsolute(secrets) ||
      !isAbsolute(evidence)
    ) {
      fail("configuration_unavailable");
    }

    // RuntimePolicy supplies the API base. URI versioning prefixes only routes
    // that declare a version; ordinary auth routes must retain the configured root.
    base.pathname = `${base.pathname.replace(/\/+$/, "")}/`;

    return { base, secrets, evidence, runtime: runtime === "local" ? "local" : "staging" };
  } catch {
    return fail("configuration_unavailable");
  }
}

function resolvePath(base: URL, path: string): URL {
  const url = new URL(path, base);

  if (url.origin !== base.origin || !url.pathname.startsWith(base.pathname)) {
    fail("invalid_path");
  }

  return url;
}

async function credentials(
  file: string,
  runtime: Configuration["runtime"],
): Promise<{ email: string; password: string }> {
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

    if (bytesRead > FRAME_LIMIT) {
      fail("credentials_unavailable");
    }

    const values = parse(buffer.subarray(0, bytesRead));
    const email = runtime === "local" ? DEFAULT_EMAIL : values.PRODUCT_STAGING_QA_EMAIL;

    const password =
      runtime === "local" ? values.PRODUCT_LOCAL_QA_PASSWORD : values.PRODUCT_STAGING_QA_PASSWORD;

    if (!email || !password) {
      fail("credentials_unavailable");
    }

    return { email, password };
  } catch {
    return fail("credentials_unavailable");
  } finally {
    await handle?.close();
  }
}

async function responseText(response: Response): Promise<string> {
  if (!response.body) {
    return "";
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;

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

    return Buffer.concat(chunks).toString("utf8");
  } finally {
    await reader.cancel();
  }
}

function contentType(response: Response): string {
  const mime = response.headers.get("content-type")?.split(";")[0].trim();

  return [
    "application/json",
    "application/problem+json",
    "text/plain",
    "text/html",
    "text/event-stream",
  ].includes(mime ?? "")
    ? (mime ?? "other")
    : "other";
}

function schema(value: Json | undefined, depth = 0, budget = { nodes: 0 }): Json {
  const type = typeOf(value);

  if (++budget.nodes > 200 || depth >= 8) {
    return { type, truncated: true };
  }

  if (Array.isArray(value)) {
    return { type, items: value.slice(0, 8).map((item) => schema(item, depth + 1, budget)) };
  }

  if (object(value)) {
    // Never copy response property names: maps can be keyed by emails, tokens
    // or other user data. Property shapes alone are enough to describe types.
    const properties: Json[] = [];

    for (const child of Object.values(value)) {
      if (budget.nodes >= 200) {
        break;
      }

      properties.push(schema(child, depth + 1, budget));
    }

    return { type, properties, truncated: properties.length < Object.keys(value).length };
  }

  return { type };
}

function assertionValue(value: Json | undefined, path: string[]): Json | undefined {
  let current = value;

  for (const part of path) {
    if ((!object(current) && !Array.isArray(current)) || !Object.hasOwn(current, part)) {
      return undefined;
    }

    if (Array.isArray(current)) {
      if (!/^(0|[1-9][0-9]{0,5})$/.test(part)) {
        return undefined;
      }

      current = current[Number(part)];
    } else {
      current = current[part];
    }
  }

  return current;
}

async function appendEvidence(directory: string, receipt: Receipt): Promise<void> {
  let handle;

  try {
    const diagnostics = join(directory, "diagnostics");
    await mkdir(diagnostics, { recursive: true, mode: 0o700 });
    const dir = await lstat(diagnostics);

    if (!dir.isDirectory() || dir.isSymbolicLink()) {
      fail("evidence_unavailable");
    }

    handle = await open(
      join(diagnostics, "backend-network-requests.jsonl"),
      constants.O_WRONLY |
        constants.O_APPEND |
        constants.O_CREAT |
        constants.O_NOFOLLOW |
        constants.O_NONBLOCK,
      0o600,
    );
    const stat = await handle.stat();

    if (
      !stat.isFile() ||
      (stat.mode & 0o077) !== 0 ||
      !process.getuid ||
      stat.uid !== process.getuid() ||
      stat.nlink !== 1 ||
      stat.size > 16 * 1024 * 1024
    ) {
      fail("evidence_unavailable");
    }

    await handle.appendFile(`${JSON.stringify(receipt)}\n`, "utf8");
  } catch {
    fail("evidence_unavailable");
  } finally {
    await handle?.close();
  }
}

async function responsePayload(
  response: Response,
  summary: { status: number; contentType: string; schema: Json },
  requestId?: Json,
): Promise<Json | undefined> {
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel();
    fail("redirect_forbidden");
  }

  if (summary.contentType === "text/event-stream") {
    const payload = await streamPayload(response, requestId);
    summary.schema = schema(payload);

    return payload;
  }

  const text = await responseText(response);

  const payload =
    text && summary.contentType.includes("json")
      ? parseJson(text, "invalid_response_json")
      : text || undefined;

  summary.schema = schema(payload);

  return payload;
}

async function accountKey(
  config: Configuration,
  jwt: string,
  signal: AbortSignal,
  receipt: Receipt,
  isolated: boolean,
): Promise<string | undefined> {
  const acquisition: NonNullable<Receipt["keyAcquisition"]> = { status: "failed" };
  receipt.keyAcquisition = acquisition;
  const url = resolvePath(config.base, "user/api-key");
  const headers = { Authorization: `Bearer ${jwt}` };
  const lookup = await fetch(url, { headers, redirect: "manual", signal });
  acquisition.lookupHttpStatus = lookup.status;
  acquisition.response = {
    status: lookup.status,
    contentType: contentType(lookup),
    schema: { type: "unavailable" },
  };
  let payload = await responsePayload(lookup, acquisition.response);
  let response = lookup;

  // A user-not-found 404 is not permission to create. Only the product's
  // explicit missing-key result permits a non-overwriting creation attempt.
  if (lookup.status === 404 && object(payload) && payload.errorKey === "USER_API_KEY_NOT_FOUND") {
    if (!isolated) {
      fail("isolated_account_required");
    }

    response = await fetch(url, { method: "POST", headers, redirect: "manual", signal });
    acquisition.createHttpStatus = response.status;
    acquisition.response = {
      status: response.status,
      contentType: contentType(response),
      schema: { type: "unavailable" },
    };
    payload = await responsePayload(response, acquisition.response);
  }

  if (!response.ok) {
    // Product denials are observable results, not credential-install failures.
    if (response.status >= 400 && response.status < 500) {
      acquisition.status = "denied";

      return undefined;
    }

    fail("api_key_acquisition_failed");
  }

  if (
    !object(payload) ||
    !v.is(v.string(), payload["x-api-key"]) ||
    !/^ak_[a-f0-9]{64}$/.test(payload["x-api-key"])
  ) {
    fail("api_key_acquisition_failed");
  }

  acquisition.status = acquisition.createHttpStatus === undefined ? "reused" : "created";

  return payload["x-api-key"];
}

async function streamPayload(response: Response, requestId: Json | undefined): Promise<Json> {
  if (!response.body) {
    fail("stream_response_missing");
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  let length = 0;

  try {
    for (;;) {
      // eslint-disable-next-line no-await-in-loop -- Bound and consume the stream until the matching JSON-RPC response, never await connection closure.
      const { done, value } = await reader.read();

      if (value) {
        length += value.byteLength;
      }

      if (length > RESPONSE_LIMIT) {
        fail("response_too_large");
      }

      pending += decoder.decode(value, { stream: !done }).replace(/\r\n/g, "\n");
      let separator: number;

      // eslint-disable-next-line no-unmodified-loop-condition -- Pending is consumed each iteration, including the final unterminated frame.
      while ((separator = pending.indexOf("\n\n")) !== -1 || (done && pending.length)) {
        const eventFrame = separator === -1 ? pending : pending.slice(0, separator);
        pending = separator === -1 ? "" : pending.slice(separator + 2);

        const text = eventFrame
          .split("\n")
          .flatMap((line) => (line.startsWith("data:") ? [line.slice(5).replace(/^ /, "")] : []))
          .join("\n");

        if (!text) {
          continue;
        }

        const payload = parseJson(text, "invalid_response_json");

        if (requestId === undefined || (object(payload) && payload.id === requestId)) {
          return payload;
        }
      }

      if (done) {
        fail("stream_response_missing");
      }
    }
  } finally {
    await reader.cancel();
  }
}

async function requestHeaders(
  config: Configuration,
  args: Input,
  receipt: Receipt,
  signal: AbortSignal,
  identity: string,
): Promise<Headers> {
  const headers = new Headers();

  if (args.auth === "none") {
    return headers;
  }

  const installed = await credentials(config.secrets, config.runtime);
  requireIsolatedKeyMutation(args, installed.email);

  const cached = args.reuseCredential ? retainedCredentials.get(identity) : undefined;

  if (args.reuseCredential) {
    receipt.credentialReused = Boolean(cached);
  }

  if (cached) {
    if (args.auth === "api-key") {
      headers.set("x-api-key", cached);
      receipt.keyAcquisition = { status: "retained" };
    } else {
      headers.set("Authorization", `Bearer ${cached}`);
    }

    return headers;
  }

  const login = await fetch(resolvePath(config.base, "auth/login/v2"), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      email: args.email === DEFAULT_EMAIL ? installed.email : args.email,
      password: installed.password,
    }),
    redirect: "manual",
    signal,
  });

  receipt.loginHttpStatus = login.status;

  if (!login.ok) {
    await login.body?.cancel();
    fail("login_failed");
  }

  const loginResult = v.safeParse(
    LOGIN_SCHEMA,
    parseJson(await responseText(login), "login_failed"),
  );

  if (!loginResult.success) {
    fail("login_failed");
  }

  let credential: string | undefined;

  if (args.auth === "api-key") {
    credential = await accountKey(
      config,
      loginResult.output.accessToken,
      signal,
      receipt,
      args.email !== DEFAULT_EMAIL && args.email !== installed.email,
    );

    if (credential !== undefined) {
      headers.set("x-api-key", credential);
    }
  } else if (args.auth === "mcp-oauth") {
    const acquisition: OAuthAcquisitionReceipt = {};
    receipt.oauthAcquisition = acquisition;
    credential = await localMcpOAuth(config.base, login.headers, signal, acquisition, responseText);
    headers.set("Authorization", `Bearer ${credential}`);
  } else {
    headers.set("Authorization", `Bearer ${loginResult.output.accessToken}`);
  }

  if (args.reuseCredential && credential) {
    if (retainedCredentials.size >= 64 && !retainedCredentials.has(identity)) {
      fail("credential_limit");
    }

    retainedCredentials.set(identity, credential);
  }

  return headers;
}

async function backendRequest(argumentsValue: Json | undefined): Promise<Receipt> {
  const receipt: Receipt = {
    startedAt: new Date().toISOString(),
    authScheme: "JWT Bearer",
  };

  let evidenceDirectory: string | undefined;

  try {
    const config = configuration();
    evidenceDirectory = config.evidence;
    const args = input(argumentsValue, config);
    receipt.authScheme =
      args.auth === "api-key"
        ? "API Key"
        : args.auth === "mcp-oauth"
          ? "MCP OAuth"
          : args.auth === "none"
            ? "None"
            : "JWT Bearer";
    receipt.method = args.method;
    receipt.path = args.path;
    const signal = AbortSignal.timeout(20_000);
    const identity = `${config.base.href}|${args.email}|${args.auth}`;
    const headers = await requestHeaders(config, args, receipt, signal, identity);
    let body = args.body;

    if (args.path === "auth/signup" && object(body) && config.runtime === "local") {
      const installed = await credentials(config.secrets, config.runtime);
      body = { ...body, password: installed.password };
    }

    const isMcp = args.path.split("/").includes("mcp");

    if (isMcp) {
      headers.set("Accept", "application/json, text/event-stream");
      headers.set("MCP-Protocol-Version", "2025-03-26");

      if (object(body) && body.method === "initialize") {
        mcpSessions.delete(identity);
      }

      const session = mcpSessions.get(identity);

      if (session) {
        headers.set("Mcp-Session-Id", session);
      }
    }

    // A denied acquisition still finishes through the common receipt writer,
    // but cannot fall back to JWT on the public route.
    if (args.auth === "none" || headers.has("Authorization") || headers.has("x-api-key")) {
      const request: RequestInit = {
        method: args.method,
        headers,
        redirect: "manual",
        signal,
      };

      if (body !== undefined) {
        headers.set("Content-Type", "application/json");
        request.body = JSON.stringify(body);
      }

      const target = resolvePath(config.base, args.path);

      for (const [name, value] of Object.entries(args.query)) {
        target.searchParams.set(name, String(value));
      }

      const response = await fetch(target, request);
      const session = response.headers.get("mcp-session-id");

      if (isMcp && response.ok && session && /^[A-Za-z0-9._:-]{1,256}$/.test(session)) {
        if (mcpSessions.size >= 64 && !mcpSessions.has(identity)) {
          fail("session_limit");
        }

        mcpSessions.set(identity, session);
      }

      receipt.response = {
        status: response.status,
        contentType: contentType(response),
        schema: { type: "unavailable" },
      };

      const payload = await responsePayload(
        response,
        receipt.response,
        object(body) ? body.id : undefined,
      );

      receipt.assertions = args.assertions.map((assertion, index) => {
        const actual = assertionValue(payload, assertion.path);

        return {
          // Index links back to the caller's assertions without publishing keys.
          index,
          matches: isDeepStrictEqual(actual, assertion.equals),
          actualType: typeOf(actual),
        };
      });
    }
  } catch (error) {
    receipt.error =
      error instanceof SafeFailure || error instanceof OAuthFailure ? error.code : "request_failed";
  }

  receipt.finishedAt = new Date().toISOString();

  if (evidenceDirectory) {
    try {
      await appendEvidence(evidenceDirectory, receipt);
    } catch {
      receipt.error = "evidence_unavailable";
    }
  }

  return receipt;
}

// Scripts run multi-step staging setup with the installed QA password, which
// the agent never sees. Each HTTP step is receipted like backend_request.
async function scriptStep(
  config: Configuration,
  method: (typeof METHODS)[number],
  path: string,
  options: { token?: string; body?: Json } = {},
): Promise<Json | undefined> {
  const receipt: Receipt = {
    startedAt: new Date().toISOString(),
    authScheme: options.token ? "JWT Bearer" : "None",
    method,
    path,
  };

  try {
    const headers = new Headers();

    if (options.token) {
      headers.set("Authorization", `Bearer ${options.token}`);
    }

    const request: RequestInit = {
      method,
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(20_000),
    };

    if (options.body !== undefined) {
      headers.set("Content-Type", "application/json");
      request.body = JSON.stringify(options.body);
    }

    const response = await fetch(resolvePath(config.base, path), request);

    receipt.response = {
      status: response.status,
      contentType: contentType(response),
      schema: { type: "unavailable" },
    };

    const payload = await responsePayload(response, receipt.response);

    if (!response.ok) {
      fail(`${path.split("/").join("_")}_http_${response.status}`);
    }

    return payload;
  } catch (error) {
    receipt.error = error instanceof SafeFailure ? error.code : "request_failed";
    throw error instanceof SafeFailure ? error : new SafeFailure("request_failed");
  } finally {
    receipt.finishedAt = new Date().toISOString();
    await appendEvidence(config.evidence, receipt);
  }
}

async function scriptLogin(config: Configuration, email: string, password: string) {
  const login = v.safeParse(
    LOGIN_SCHEMA,
    await scriptStep(config, "POST", "auth/login/v2", { body: { email, password } }),
  );

  return login.success ? login.output.accessToken : fail("login_failed");
}

function stagingConfiguration(): Configuration {
  const config = configuration();

  return config.runtime === "staging" ? config : fail("staging_runtime_required");
}

async function listPlans(): Promise<JsonObject> {
  const config = stagingConfiguration();
  const installed = await credentials(config.secrets, "staging");
  const token = await scriptLogin(config, installed.email, installed.password);

  const plans = v.safeParse(
    PLANS_SCHEMA,
    await scriptStep(config, "GET", "subscription/shortened", { token }),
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

async function createAccount(argumentsValue: Json | undefined): Promise<JsonObject> {
  const parsed = v.safeParse(CREATE_ACCOUNT_SCHEMA, argumentsValue);

  if (!parsed.success) {
    fail("invalid_arguments");
  }

  const { email, planId, admin } = parsed.output;
  const config = stagingConfiguration();
  const { password } = await credentials(config.secrets, "staging");

  // The staging QA password is the backend's admin signup password: the account
  // starts verified and admin, which also authorizes granting its own plan.
  await scriptStep(config, "POST", "auth/signup", { body: { email, password, name: "QA" } });
  const token = await scriptLogin(config, email, password);

  if (planId !== undefined) {
    await scriptStep(config, "POST", "subscription/grant", {
      token,
      body: { email, subscriptionId: planId, count: 1 },
    });
  }

  if (!admin) {
    await scriptStep(config, "DELETE", "user/admin/self", { token });
  }

  // A fresh token carries the final plan and admin claims.
  const fresh = await scriptLogin(config, email, password);

  const profile = v.safeParse(
    PROFILE_SCHEMA,
    await scriptStep(config, "GET", "auth/profile", { token: fresh }),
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
    browserPassword: "PRODUCT_STAGING_QA_PASSWORD",
  };
}

async function runScript(name: "list_plans" | "create_account", argumentsValue: Json | undefined) {
  try {
    return {
      result: name === "list_plans" ? await listPlans() : await createAccount(argumentsValue),
    };
  } catch (error) {
    return { error: error instanceof SafeFailure ? error.code : "request_failed" };
  }
}

type Tool = { name: string; description: string; inputSchema: object };

const SCRIPT_TOOLS: Tool[] = [
  {
    name: "list_plans",
    description:
      "Staging script: list subscription plans (id, name, period, type, mode, tokens) for create_account.",
    inputSchema: { type: "object", additionalProperties: false, properties: {} },
  },
  {
    name: "create_account",
    description:
      "Staging script: create a verified account for a new qa-<unique>@example.com email, optionally grant a plan by id from list_plans, and drop admin unless admin=true. Returns the final isAdmin, hasSubscription and emailVerified. Sign in through browser forms with the email and the literal PRODUCT_STAGING_QA_PASSWORD; backend_request accepts the same email.",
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
];

const TOOL = {
  name: "backend_request",
  description:
    "Fresh staging login and one backend HTTP request using jwt (default) or api-key. API-key auth privately retrieves the account key via GET user/api-key and creates via POST only when absent and an isolated email is selected; never overwrites. Shared-account key mutation is forbidden. To check creation directly, use jwt, POST user/api-key with an isolated qa-<unique>@example.com email. Public versioned routes include api/v1/board. Paths are relative to the configured API base. Local mode supports private signup using PRODUCT_LOCAL_QA_PASSWORD, none/jwt/api-key/mcp-oauth authentication, MCP JSON/SSE sessions and PKCE OAuth. Set reuseCredential=true to retain exactly the same key or MCP OAuth token across plan changes. Query parameters are separate from path. No custom headers or raw credentials. Returns status, types and assertion outcomes, never response values or credentials.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["path"],
    properties: {
      auth: { type: "string", enum: ["jwt", "api-key"], default: "jwt" },
      email: {
        type: "string",
        default: DEFAULT_EMAIL,
        description: "PRODUCT_STAGING_QA_EMAIL or isolated qa-<unique>@example.com.",
      },
      method: { type: "string", enum: METHODS, default: "GET" },
      path: { type: "string" },
      body: {},
      query: { type: "object", additionalProperties: { type: ["string", "number", "boolean"] } },
      reuseCredential: { type: "boolean", default: false },
      assertions: {
        type: "array",
        maxItems: 32,
        items: {
          type: "object",
          additionalProperties: false,
          required: ["path", "equals"],
          properties: {
            path: { type: "array", items: { type: "string" }, maxItems: 16 },
            equals: {},
          },
        },
      },
    },
  },
};

async function write(value: RpcReply): Promise<void> {
  if (!process.stdout.write(`${JSON.stringify(value)}\n`)) {
    await once(process.stdout, "drain");
  }
}

async function frame(line: Buffer): Promise<void> {
  let decoded: Json;

  try {
    decoded = parseJson(line.toString("utf8"), "invalid_frame");
  } catch {
    await write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });

    return;
  }

  const parsed = v.safeParse(RPC_SCHEMA, decoded);

  if (!parsed.success) {
    await write({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid request" } });

    return;
  }

  const message = parsed.output;

  // Notifications never receive replies and never execute backend calls.
  if (message.id === undefined) {
    return;
  }

  const id = message.id;
  const params = message.params;
  let result: McpResult;

  if (message.method === "initialize") {
    const initialization = v.safeParse(INITIALIZE_SCHEMA, params);
    result = {
      protocolVersion: initialization.success
        ? initialization.output.protocolVersion
        : "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: "factory-backend-requests", version: "1.0.0" },
    };
  } else if (message.method === "ping") {
    result = {};
  } else if (message.method === "tools/list") {
    const local = process.env.FACTORY_QA_BACKEND_RUNTIME === "local";
    result = {
      tools: [
        {
          ...TOOL,
          inputSchema: {
            ...TOOL.inputSchema,
            properties: {
              ...TOOL.inputSchema.properties,
              auth: {
                ...TOOL.inputSchema.properties.auth,
                enum: local ? ["none", "jwt", "api-key", "mcp-oauth"] : ["jwt", "api-key"],
              },
            },
          },
        },
        ...(local ? [] : SCRIPT_TOOLS),
      ],
    };
  } else if (message.method === "tools/call") {
    const call = v.safeParse(CALL_SCHEMA, params);

    if (!call.success) {
      await write({ jsonrpc: "2.0", id, error: { code: -32602, message: "Invalid params" } });

      return;
    }

    const reply =
      call.output.name === "backend_request"
        ? await backendRequest(call.output.arguments)
        : await runScript(call.output.name, call.output.arguments);

    result = {
      content: [{ type: "text", text: JSON.stringify(reply) }],
      isError: Boolean(reply.error),
    };
  } else {
    await write({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });

    return;
  }

  await write({ jsonrpc: "2.0", id, result });
}

async function main(): Promise<void> {
  // Await every frame: input backpressure serializes calls and evidence writes,
  // without an unbounded pending-call queue.
  let pending = Buffer.alloc(0);
  let oversized = false;

  for await (const chunk of process.stdin) {
    if (!Buffer.isBuffer(chunk)) {
      fail("invalid_transport");
    }

    const bytes = chunk;
    let start = 0;

    while (start < bytes.length) {
      const newline = bytes.indexOf(10, start);
      const end = newline === -1 ? bytes.length : newline;
      const part = bytes.subarray(start, end);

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
        // eslint-disable-next-line no-await-in-loop -- Serialize backend calls and evidence appends; never queue mutations.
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
