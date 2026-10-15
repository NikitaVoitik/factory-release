import { spawn, execFileSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtemp, writeFile, readFile, rm, chmod, mkdir } from "node:fs/promises";
import { createServer, type Server } from "node:https";
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type ServerResponse,
  type Server as HttpServer,
} from "node:http";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { afterEach, beforeEach, expect, test } from "vitest";
import * as v from "valibot";

const JWT = "private-jwt-do-not-publish";

const KEY = `ak_${"a".repeat(64)}`;

const PASSWORD = "private-password-do-not-publish";

const PRIVATE = "private-response-value";

type Seen = {
  method: string;
  path: string;
  jwt?: string;
  key?: string;
  body: string;
  cookie?: string;
  session?: string;
  protocol?: string;
};

type Reply = {
  status?: number;
  body?: unknown;
  location?: string;
  disconnect?: boolean;
  headers?: Record<string, string | string[]>;
  stream?: string;
};

type Receipt = {
  authScheme: string;
  error?: string;
  response?: { status: number; schema: unknown };
  assertions?: { matches: boolean }[];
  keyAcquisition?: {
    status: string;
    lookupHttpStatus?: number;
    createHttpStatus?: number;
    response?: { status: number; schema: unknown };
  };
  credentialReused?: boolean;
  oauthAcquisition?: {
    registrationHttpStatus?: number;
    authorizationHttpStatus?: number;
    tokenHttpStatus?: number;
  };
};

const RECEIPT_SCHEMA = v.looseObject({
  authScheme: v.string(),
  error: v.optional(v.string()),
  response: v.optional(v.object({ status: v.number(), schema: v.unknown() })),
  assertions: v.optional(v.array(v.looseObject({ matches: v.boolean() }))),
  keyAcquisition: v.optional(
    v.looseObject({
      status: v.string(),
      lookupHttpStatus: v.optional(v.number()),
      createHttpStatus: v.optional(v.number()),
      response: v.optional(v.object({ status: v.number(), schema: v.unknown() })),
    }),
  ),
  credentialReused: v.optional(v.boolean()),
  oauthAcquisition: v.optional(v.looseObject({ tokenHttpStatus: v.optional(v.number()) })),
});

const RPC_REPLY_SCHEMA = v.object({
  id: v.number(),
  error: v.optional(v.unknown()),
  result: v.object({
    content: v.optional(v.array(v.object({ text: v.string() })), []),
    tools: v.optional(
      v.array(
        v.object({
          name: v.string(),
          inputSchema: v.object({ properties: v.record(v.string(), v.unknown()) }),
        }),
      ),
      [],
    ),
  }),
});

type RpcReply = v.InferOutput<typeof RPC_REPLY_SCHEMA>;

const PLAN_SCHEMA = v.strictObject({
  id: v.number(),
  name: v.string(),
  period: v.nullable(v.string()),
  type: v.nullable(v.string()),
  mode: v.nullable(v.string()),
  tokens: v.nullable(v.number()),
});

const SCRIPT_REPLY_SCHEMA = v.strictObject({
  error: v.optional(v.string()),
  result: v.optional(
    v.union([
      v.strictObject({ plans: v.array(PLAN_SCHEMA) }),
      v.strictObject({
        email: v.string(),
        planId: v.nullable(v.number()),
        isAdmin: v.boolean(),
        hasSubscription: v.boolean(),
        emailVerified: v.boolean(),
        browserPassword: v.string(),
      }),
    ]),
  ),
});

type ScriptArguments = { email?: string; planId?: number; admin?: boolean };

type Arguments = {
  path: string;
  auth?: string;
  email?: string;
  method?: string;
  body?: object;
  headers?: object;
  assertions?: { path: string[]; equals: string | number }[];
  query?: Record<string, string | number | boolean>;
  reuseCredential?: boolean;
};

let directory: string;

let server: Server | HttpServer;

let child: ChildProcessWithoutNullStreams;

let seen: Seen[];

let route: (request: Seen) => Reply;

let pending: Map<number, (value: RpcReply) => void>;

let output: string;

let errors: string;

let nextId: number;

function handleRequest(request: IncomingMessage, response: ServerResponse) {
  const chunks: Buffer[] = [];

  request.on("data", (chunk: Buffer) => chunks.push(chunk));
  request.on("end", () => {
    const record: Seen = {
      method: request.method ?? "",
      path: request.url ?? "",
      jwt: request.headers.authorization,
      key: v.parse(v.optional(v.string()), request.headers["x-api-key"]),
      body: Buffer.concat(chunks).toString(),
    };

    if (request.headers.cookie) {
      record.cookie = request.headers.cookie;
    }

    if (request.headers["mcp-protocol-version"]) {
      record.protocol = String(request.headers["mcp-protocol-version"]);
    }

    if (request.headers["mcp-session-id"]) {
      record.session = String(request.headers["mcp-session-id"]);
    }

    seen.push(record);
    const reply = route(record);

    if (reply.disconnect) {
      request.socket.destroy();

      return;
    }

    response.setHeader("content-type", "application/json");

    if (reply.location) {
      response.setHeader("location", reply.location);
    }

    for (const [name, value] of Object.entries(reply.headers ?? {})) {
      response.setHeader(name, value);
    }

    response.writeHead(reply.status ?? 200);

    if (reply.stream) {
      response.write(reply.stream);
    } else {
      response.end(JSON.stringify(reply.body));
    }
  });
}

function startChild(base: string, runtime: "staging" | "local") {
  child = spawn(process.execPath, [resolve("src/worker/backend-requests-mcp.ts")], {
    env: {
      ...process.env,
      NODE_EXTRA_CA_CERTS: join(directory, "cert.pem"),
      FACTORY_QA_BACKEND_URL: base,
      FACTORY_QA_BACKEND_SECRETS_FILE: join(directory, "credentials"),
      FACTORY_QA_BACKEND_EVIDENCE_DIR: directory,
      FACTORY_QA_BACKEND_RUNTIME: runtime,
    },
    stdio: "pipe",
  });
  child.stdout.on("data", (chunk: Buffer) => {
    output += chunk.toString();
  });
  child.stderr.on("data", (chunk: Buffer) => {
    errors += chunk.toString();
  });
  createInterface({ input: child.stdout }).on("line", (line) => {
    const reply = v.parse(RPC_REPLY_SCHEMA, JSON.parse(line));
    pending.get(reply.id)?.(reply);
    pending.delete(reply.id);
  });
}

async function localHelper(baseOverride?: string) {
  child.stdin.end();
  await once(child, "close");
  server.closeAllConnections();
  await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  server = createHttpServer(handleRequest);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();

  if (!address || v.is(v.string(), address)) {
    throw Error("No local server");
  }

  await writeFile(join(directory, "credentials"), `PRODUCT_LOCAL_QA_PASSWORD=${PASSWORD}\n`, {
    mode: 0o600,
  });
  const base = `http://127.0.0.1:${address.port}/`;
  startChild(baseOverride ?? base, "local");

  return base;
}

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "factory-backend-mcp-"));
  await chmod(directory, 0o700);
  const cert = join(directory, "cert.pem");
  const key = join(directory, "key.pem");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      key,
      "-out",
      cert,
      "-days",
      "1",
      "-subj",
      "/CN=localhost",
      "-addext",
      "subjectAltName=DNS:localhost",
      "-addext",
      "basicConstraints=critical,CA:TRUE",
    ],
    { stdio: "ignore" },
  );
  await chmod(key, 0o600);
  const secrets = join(directory, "credentials");
  await writeFile(
    secrets,
    `PRODUCT_STAGING_QA_EMAIL=qa-owner@example.com\nPRODUCT_STAGING_QA_PASSWORD=${PASSWORD}\n`,
    { mode: 0o600 },
  );
  seen = [];
  route = (request) =>
    request.path === "/auth/login/v2"
      ? { body: { accessToken: JWT } }
      : { body: { "x-api-key": KEY } };
  server = createServer({ key: await readFile(key), cert: await readFile(cert) }, handleRequest);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();

  if (!address || v.is(v.string(), address)) {
    throw new Error("No local server");
  }

  pending = new Map();
  output = "";
  errors = "";
  nextId = 0;
  startChild(`https://localhost:${address.port}/`, "staging");
});

afterEach(async ({ task }) => {
  child?.stdin.end();

  if (child && child.exitCode === null) {
    await once(child, "close");
  }

  if (server) {
    server.closeAllConnections();
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  }

  const journal = join(directory, "diagnostics/backend-network-requests.jsonl");
  const artifacts = resolve("test-results/local-backend-helper");
  await mkdir(artifacts, { recursive: true, mode: 0o700 });
  await writeFile(
    join(artifacts, createHash("sha256").update(task.name).digest("hex").slice(0, 16) + ".json"),
    JSON.stringify(
      {
        scenario: task.name,
        requests: seen.map(({ method, path, jwt, key, session }) => ({
          method,
          path: path.split("?")[0],
          auth: key ? "api-key" : jwt ? "bearer" : "none",
          sessionPresent: Boolean(session),
        })),
        receipts: existsSync(journal)
          ? (await readFile(journal, "utf8"))
              .trim()
              .split("\n")
              .map((line) => v.parse(RECEIPT_SCHEMA, JSON.parse(line)))
          : [],
      },
      null,
      2,
    ) + "\n",
    { mode: 0o600 },
  );
  await rm(directory, { recursive: true, force: true });
});

async function rpc(
  method: string,
  params?: { name: string; arguments: Arguments | ScriptArguments },
): Promise<RpcReply> {
  const id = ++nextId;
  const response = new Promise<RpcReply>((resolveReply) => pending.set(id, resolveReply));
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);

  return response;
}

async function call(args: Arguments): Promise<Receipt> {
  const reply = await rpc("tools/call", { name: "backend_request", arguments: args });
  expect(reply.error).toBeUndefined();

  return v.parse(RECEIPT_SCHEMA, JSON.parse(reply.result.content[0].text));
}

async function script(
  name: string,
  args: ScriptArguments,
): Promise<v.InferOutput<typeof SCRIPT_REPLY_SCHEMA>> {
  const reply = await rpc("tools/call", { name, arguments: args });
  expect(reply.error).toBeUndefined();

  return v.parse(SCRIPT_REPLY_SCHEMA, JSON.parse(reply.result.content[0].text));
}

async function evidence(receipts: Receipt[]) {
  const text = await readFile(
    join(directory, "diagnostics/backend-network-requests.jsonl"),
    "utf8",
  );

  expect(
    text
      .trim()
      .split("\n")
      .map((line) => v.parse(RECEIPT_SCHEMA, JSON.parse(line))),
  ).toEqual(receipts);

  for (const secret of [JWT, KEY, PASSWORD, PRIVATE]) {
    expect(output + errors + text).not.toContain(secret);
  }
}

test("advertises selector and preserves default JWT transport, assertions and private persisted receipts", async () => {
  const listing = await rpc("tools/list");
  expect(listing.result.tools.map((tool) => tool.name)).toEqual([
    "backend_request",
    "list_plans",
    "create_account",
  ]);
  expect(listing.result.tools[0].inputSchema.properties.auth).toMatchObject({
    enum: ["jwt", "api-key"],
    default: "jwt",
  });
  route = (request) =>
    request.path === "/auth/login/v2"
      ? { body: { accessToken: JWT } }
      : { body: { count: 7, password: PRIVATE, [PRIVATE]: KEY } };
  const receipt = await call({ path: "board", assertions: [{ path: ["count"], equals: 7 }] });
  expect(receipt).toMatchObject({
    authScheme: "JWT Bearer",
    response: { status: 200 },
    assertions: [{ matches: true }],
  });
  expect(seen).toMatchObject([
    {
      method: "POST",
      path: "/auth/login/v2",
      body: JSON.stringify({ email: "qa-owner@example.com", password: PASSWORD }),
    },
    { method: "GET", path: "/board", jwt: `Bearer ${JWT}`, key: undefined },
  ]);
  await evidence([receipt]);
});

test.each(["existing", "missing"] as const)(
  "api-key %s account uses product key route and never rotates or sends JWT to public API",
  async (state) => {
    let installed = state === "existing";

    route = (request) => {
      if (request.path === "/auth/login/v2") {
        return { body: { accessToken: JWT } };
      }

      if (request.path === "/user/api-key") {
        if (request.method === "GET" && !installed) {
          return { status: 404, body: { errorKey: "USER_API_KEY_NOT_FOUND", message: PRIVATE } };
        }

        if (request.method === "POST") {
          installed = true;
        }

        return { status: request.method === "POST" ? 201 : 200, body: { "x-api-key": KEY } };
      }

      return { body: { count: 2, secret: PRIVATE } };
    };

    const first = await call({
      auth: "api-key",
      email: state === "missing" ? "qa-isolated@example.com" : undefined,
      path: "api/v1/board",
      assertions: [{ path: ["count"], equals: 2 }],
    });

    const second = await call({
      auth: "api-key",
      email: state === "missing" ? "qa-isolated@example.com" : undefined,
      path: "api/v1/board",
    });

    for (const request of seen.filter((item) => item.path === "/user/api-key")) {
      expect(request.jwt).toBe(`Bearer ${JWT}`);
    }

    expect(first.error).toBeUndefined();
    expect(first).toMatchObject({
      authScheme: "API Key",
      keyAcquisition: { status: state === "missing" ? "created" : "reused" },
      response: { status: 200 },
      assertions: [{ matches: true }],
    });
    expect(second.keyAcquisition?.status).toBe("reused");
    expect(
      seen.filter((item) => item.method === "POST" && item.path === "/user/api-key"),
    ).toHaveLength(state === "missing" ? 1 : 0);
    expect(seen.filter((item) => item.path === "/api/v1/board")).toEqual([
      { method: "GET", path: "/api/v1/board", jwt: undefined, key: KEY, body: "" },
      { method: "GET", path: "/api/v1/board", jwt: undefined, key: KEY, body: "" },
    ]);
    await evidence([first, second]);
  },
);

test.each([201, 400, 403])(
  "direct JWT key creation exposes only sanitized status/schema/assertions (%s)",
  async (status) => {
    route = (request) =>
      request.path === "/auth/login/v2"
        ? { body: { accessToken: JWT } }
        : {
            status,
            body: status === 201 ? { "x-api-key": KEY } : { statusCode: status, message: PRIVATE },
          };

    const receipt = await call({
      auth: "jwt",
      email: "qa-isolated@example.com",
      method: "POST",
      path: "user/api-key",
      assertions: status === 201 ? [] : [{ path: ["statusCode"], equals: status }],
    });

    expect(receipt.error).toBeUndefined();
    expect(receipt.response).toMatchObject({ status, schema: { type: "object" } });
    expect(receipt.assertions).toEqual(
      status === 201 ? [] : [{ index: 0, matches: true, actualType: "number" }],
    );
    expect(seen[1]).toMatchObject({
      method: "POST",
      path: "/user/api-key",
      jwt: `Bearer ${JWT}`,
      key: undefined,
      body: "",
    });
    await evidence([receipt]);
  },
);

test.each([
  "create-denied",
  "lookup-denied",
  "wrong-404",
  "malformed",
  "redirect",
  "network",
  "login",
  "credentials",
] as const)(
  "distinguishes product acquisition result from helper/setup failure: %s",
  async (failure) => {
    route = (request) => {
      if (request.path === "/auth/login/v2") {
        return {
          status: failure === "login" ? 401 : 200,
          body: { accessToken: JWT, message: PRIVATE },
        };
      }

      if (failure === "network") {
        return { disconnect: true };
      }

      if (failure === "redirect") {
        return { status: 302, location: "/public", body: { "x-api-key": KEY } };
      }

      if (failure === "malformed") {
        return { body: { "x-api-key": "unsafe\nheader", message: PRIVATE } };
      }

      if (failure === "create-denied" && request.method === "GET") {
        return { status: 404, body: { errorKey: "USER_API_KEY_NOT_FOUND" } };
      }

      return {
        status: failure === "wrong-404" ? 404 : 403,
        body: { errorKey: "USER_NOT_FOUND", message: PRIVATE },
      };
    };

    if (failure === "credentials") {
      await chmod(join(directory, "credentials"), 0o644);
    }

    const receipt = await call({
      auth: "api-key",
      email: "qa-isolated@example.com",
      path: "api/v1/board",
    });

    const denied = ["create-denied", "lookup-denied", "wrong-404"].includes(failure);

    expect(receipt.error).toBe(
      denied
        ? undefined
        : failure === "credentials"
          ? "credentials_unavailable"
          : failure === "login"
            ? "login_failed"
            : failure === "network"
              ? "request_failed"
              : failure === "redirect"
                ? "redirect_forbidden"
                : "api_key_acquisition_failed",
    );
    expect(receipt.keyAcquisition?.status).toBe(
      denied ? "denied" : ["login", "credentials"].includes(failure) ? undefined : "failed",
    );
    expect(receipt.keyAcquisition ?? {}).toMatchObject(
      denied
        ? {
            status: "denied",
            response: { status: failure === "wrong-404" ? 404 : 403, schema: { type: "object" } },
          }
        : {},
    );
    expect(receipt.response).toBeUndefined();
    expect(seen.some((item) => item.path === "/api/v1/board" || item.path === "/public")).toBe(
      false,
    );
    expect(
      seen.filter((item) => item.method === "POST" && item.path === "/user/api-key"),
    ).toHaveLength(failure === "create-denied" ? 1 : 0);
    await evidence([receipt]);
  },
);

test("public entitlement denial is a response, not helper failure", async () => {
  route = (request) =>
    request.path === "/auth/login/v2"
      ? { body: { accessToken: JWT } }
      : request.path === "/user/api-key"
        ? { body: { "x-api-key": KEY } }
        : { status: 403, body: { statusCode: 403, message: PRIVATE } };

  const receipt = await call({
    auth: "api-key",
    method: "POST",
    path: "api/v1/board",
    body: { title: "isolated" },
    assertions: [{ path: ["statusCode"], equals: 403 }],
  });

  expect(receipt).toMatchObject({
    response: { status: 403 },
    assertions: [{ matches: true }],
    keyAcquisition: { status: "reused" },
  });
  expect(receipt.error).toBeUndefined();
  await evidence([receipt]);
});

test("rejects malicious paths, credential controls, secret assertions and unrestricted headers before network", async () => {
  const inputs = [
    { path: "../user/api-key" },
    { path: "user/api-key?overwrite=true" },
    { path: "https://evil.example" },
    { path: "user/%61pi-key" },
    { path: "mcp" },
    { path: "api/v1/mcp" },
    { path: "auth/login/v2" },
    { path: "board", auth: "other" },
    { path: "board", headers: { "x-api-key": KEY } },
    { path: "board", method: "POST", body: { nested: { password: PASSWORD } } },
    { path: "user/api-key", assertions: [{ path: ["x-api-key"], equals: KEY }] },
  ];

  const receipts = [];

  for (const args of inputs) {
    // eslint-disable-next-line no-await-in-loop -- Calls must be serialized to verify no forbidden request runs.
    // eslint-disable-next-line no-await-in-loop -- Each rejected request must finish before checking that the child sent no network traffic.
    const receipt = await call(args);
    expect(receipt.error).toBeDefined();
    receipts.push(receipt);
  }

  expect(seen).toEqual([]);
  await evidence(receipts);
});

test("shared account can reuse but cannot create, replace or revoke persistent keys", async () => {
  route = (request) =>
    request.path === "/auth/login/v2"
      ? { body: { accessToken: JWT } }
      : { status: 404, body: { errorKey: "USER_API_KEY_NOT_FOUND", message: PRIVATE } };
  const receipts = [];

  for (const method of ["POST", "DELETE", "PUT", "PATCH"]) {
    // eslint-disable-next-line no-await-in-loop -- Exercise shared-account mutation guards sequentially on one transport.
    const receipt = await call({ path: "user/api-key", method });
    expect(receipt.error).toBe("isolated_account_required");
    receipts.push(receipt);
  }

  expect(seen).toEqual([]);

  const explicitShared = await call({
    email: "qa-owner@example.com",
    method: "POST",
    path: "user/api-key",
  });

  expect(explicitShared.error).toBe("isolated_account_required");
  expect(seen).toEqual([]);
  receipts.push(explicitShared);

  const missing = await call({ auth: "api-key", path: "api/v1/board" });
  expect(missing.error).toBe("isolated_account_required");
  expect(seen.map((request) => [request.method, request.path])).toEqual([
    ["POST", "/auth/login/v2"],
    ["GET", "/user/api-key"],
  ]);
  receipts.push(missing);
  route = (request) =>
    request.path === "/auth/login/v2"
      ? { body: { accessToken: JWT } }
      : { body: { "x-api-key": KEY } };

  const retained = await call({
    auth: "api-key",
    email: "qa-owner@example.com",
    reuseCredential: true,
    path: "api/v1/board",
  });

  const count = seen.length;

  const mutation = await call({
    auth: "api-key",
    email: "qa-owner@example.com",
    reuseCredential: true,
    method: "POST",
    path: "user/api-key",
  });

  expect(mutation.error).toBe("isolated_account_required");
  expect(seen).toHaveLength(count);
  receipts.push(retained, mutation);
  await evidence(receipts);
});

// Local failures: requiring staging secrets, leaking signup passwords, reacquiring a
// different key after downgrade, rejecting MCP, hanging on SSE, losing sessions,
// faking OAuth tokens, following foreign redirects, and exposing private responses.
test("local HTTP signs up an isolated account, logs in privately, and encodes queries", async () => {
  await localHelper();
  route = (request) => {
    if (request.path === "/auth/signup") {
      return { status: 201, body: { password: PASSWORD, user: PRIVATE } };
    }

    if (request.path === "/auth/login/v2") {
      return { body: { accessToken: JWT } };
    }

    return { body: { count: 2, secret: PRIVATE } };
  };

  const signup = await call({
    auth: "none",
    email: "qa-local@example.com",
    method: "POST",
    path: "auth/signup",
    body: { email: "qa-local@example.com", password: "PRODUCT_LOCAL_QA_PASSWORD", name: "QA" },
  });

  const request = await call({
    email: "qa-local@example.com",
    path: "api/v1/topics",
    query: { page: 2, search: "QA & local" },
    assertions: [{ path: ["count"], equals: 2 }],
  });

  expect(JSON.parse(seen[0].body)).toEqual({
    email: "qa-local@example.com",
    password: PASSWORD,
    name: "QA",
  });
  expect(signup).toMatchObject({ authScheme: "None", response: { status: 201 } });
  expect(request).toMatchObject({
    authScheme: "JWT Bearer",
    response: { status: 200 },
    assertions: [{ matches: true }],
  });
  expect(seen[1].body).toBe(JSON.stringify({ email: "qa-local@example.com", password: PASSWORD }));
  expect(seen[2]).toMatchObject({
    path: "/api/v1/topics?page=2&search=QA+%26+local",
    jwt: `Bearer ${JWT}`,
  });
  await evidence([signup, request]);
});

test("retains the same issued key across a local plan downgrade without reacquisition", async () => {
  await localHelper();
  let pro = true;
  route = (request) => {
    if (request.path === "/auth/login/v2") {
      return { body: { accessToken: JWT } };
    }

    if (request.path === "/user/api-key") {
      return pro ? { body: { "x-api-key": KEY } } : { status: 403, body: {} };
    }

    return { status: pro ? 200 : 403, body: { statusCode: pro ? 200 : 403 } };
  };

  const first = await call({
    email: "qa-transition@example.com",
    auth: "api-key",
    reuseCredential: true,
    path: "api/v1/topics",
  });

  pro = false;

  const denied = await call({
    email: "qa-transition@example.com",
    auth: "api-key",
    reuseCredential: true,
    path: "api/v1/topics",
  });

  expect(first).toMatchObject({ response: { status: 200 }, credentialReused: false });
  expect(denied).toMatchObject({ response: { status: 403 }, credentialReused: true });
  expect(seen.filter((r) => r.path === "/user/api-key")).toHaveLength(1);
  expect(
    seen.filter((r) => r.path === "/api/v1/topics").map((r) => ({ jwt: r.jwt, key: r.key })),
  ).toEqual([
    { jwt: undefined, key: KEY },
    { jwt: undefined, key: KEY },
  ]);
  await evidence([first, denied]);
});

test("local MCP reads the matching SSE reply without waiting for stream closure and keeps its session", async () => {
  await localHelper();
  route = (request) => {
    if (request.path === "/auth/login/v2") {
      return { body: { accessToken: JWT } };
    }

    if (request.path === "/user/api-key") {
      return { body: { "x-api-key": KEY } };
    }

    const body = v.parse(v.object({ method: v.string() }), JSON.parse(request.body));

    if (body.method === "initialize") {
      return {
        headers: { "content-type": "text/event-stream", "mcp-session-id": "private-mcp-session" },
        stream: `event: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\n\nevent: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-03-26"}}\n\n`,
      };
    }

    return { body: { jsonrpc: "2.0", id: 2, result: { count: 1 } } };
  };

  const initialized = await call({
    auth: "api-key",
    email: "qa-mcp@example.com",
    path: "mcp",
    method: "POST",
    reuseCredential: true,
    body: {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "factory-qa", version: "1" },
      },
    },
    assertions: [{ path: ["result", "protocolVersion"], equals: "2025-03-26" }],
  });

  const listed = await call({
    auth: "api-key",
    email: "qa-mcp@example.com",
    path: "mcp",
    method: "POST",
    reuseCredential: true,
    body: { jsonrpc: "2.0", id: 2, method: "tools/list" },
    assertions: [{ path: ["result", "count"], equals: 1 }],
  });

  expect(initialized).toMatchObject({ response: { status: 200 }, assertions: [{ matches: true }] });
  expect(listed).toMatchObject({ assertions: [{ matches: true }], credentialReused: true });
  expect(seen.filter((r) => r.path === "/mcp")[1]).toMatchObject({
    session: "private-mcp-session",
    protocol: "2025-03-26",
    key: KEY,
    jwt: undefined,
  });
  await evidence([initialized, listed]);
  expect(output + errors).not.toContain("private-mcp-session");
});

test("local MCP OAuth performs real registration, cookie authorization and PKCE exchange, then retains its token", async () => {
  const base = await localHelper();
  let state = "";
  let challenge = "";
  let redirectUri = "";
  let pro = true;
  route = (request) => {
    if (request.path === "/auth/login/v2") {
      return {
        headers: { "set-cookie": [`access_token=${JWT}; HttpOnly; Path=/`] },
        body: { accessToken: JWT },
      };
    }

    if (request.path === "/register") {
      const body = v.parse(
        v.object({ redirect_uris: v.array(v.string()) }),
        JSON.parse(request.body),
      );

      redirectUri = body.redirect_uris[0];

      return { status: 201, body: { client_id: "private-oauth-client" } };
    }

    if (request.path.startsWith("/authorize?")) {
      const query = new URL(request.path, base).searchParams;
      state = query.get("state") ?? "";
      challenge = query.get("code_challenge") ?? "";

      return {
        status: 302,
        location: base + "callback?product_auth=1",
        headers: { "set-cookie": ["oauth_session=private-oauth-session; HttpOnly; Path=/"] },
      };
    }

    if (request.path === "/callback?product_auth=1") {
      return { status: 302, location: redirectUri + `?state=${state}&code=private-oauth-code` };
    }

    if (request.path === "/token") {
      return { body: { access_token: "private-mcp-oauth-token", token_type: "Bearer" } };
    }

    return { status: pro ? 200 : 403, body: { allowed: pro } };
  };

  const args = {
    auth: "mcp-oauth",
    email: "qa-oauth@example.com",
    reuseCredential: true,
    method: "POST",
    path: "mcp",
    body: { jsonrpc: "2.0", id: 1, method: "initialize" },
  };

  const allowed = await call(args);
  pro = false;
  const denied = await call(args);
  expect(allowed).toMatchObject({
    authScheme: "MCP OAuth",
    oauthAcquisition: { tokenHttpStatus: 200 },
    response: { status: 200 },
    credentialReused: false,
  });
  expect(denied).toMatchObject({ response: { status: 403 }, credentialReused: true });
  expect(JSON.parse(seen.find((r) => r.path === "/register")?.body ?? "null")).toMatchObject({
    token_endpoint_auth_method: "none",
  });
  const authorization = seen.find((r) => r.path.startsWith("/authorize?"));
  expect(authorization).toBeDefined();
  const query = new URL(authorization?.path ?? "", base).searchParams;
  expect(query.get("code_challenge_method")).toBe("S256");
  expect(query.get("resource")).toBe(base + "mcp");
  expect(authorization?.cookie).toContain(`access_token=${JWT}`);
  expect(seen.find((r) => r.path === "/callback?product_auth=1")?.cookie).toContain(
    "oauth_session=private-oauth-session",
  );
  const body = new URLSearchParams(seen.find((r) => r.path === "/token")?.body);
  expect(body.get("grant_type")).toBe("authorization_code");
  expect(body.get("code")).toBe("private-oauth-code");
  expect(
    createHash("sha256")
      .update(body.get("code_verifier") ?? "")
      .digest("base64url"),
  ).toBe(challenge);
  expect(seen.filter((r) => r.path === "/mcp").map((r) => ({ jwt: r.jwt, key: r.key }))).toEqual([
    { jwt: "Bearer private-mcp-oauth-token", key: undefined },
    { jwt: "Bearer private-mcp-oauth-token", key: undefined },
  ]);
  expect(seen.filter((r) => r.path === "/token")).toHaveLength(1);
  expect(seen.some((r) => r.path.startsWith("/factory-qa/"))).toBe(false);
  await evidence([allowed, denied]);

  const journal = await readFile(
    join(directory, "diagnostics/backend-network-requests.jsonl"),
    "utf8",
  );

  for (const secret of ["private-mcp-oauth-token", "private-oauth-code", "private-oauth-session"]) {
    expect(output + errors + journal).not.toContain(secret);
  }
});

test.each([
  "http://example.com:80/",
  "http://169.254.169.254/",
  "https://example.com/",
  "http://127.0.0.1.evil.example/",
  "http://127.0.0.2/",
])("local mode refuses non-loopback configuration before network: %s", async (base) => {
  await localHelper(base);
  const receipt = await call({ auth: "none", path: "health" });
  expect(receipt.error).toBe("configuration_unavailable");
  expect(seen).toEqual([]);
});

test.each(["foreign", "state", "cookie-default"])(
  "OAuth rejects %s authorization without exposing credentials or reaching the MCP target",
  async (failure) => {
    const base = await localHelper();
    route = (request) => {
      if (request.path === "/auth/login/v2") {
        return {
          headers: {
            "set-cookie": [
              failure === "cookie-default" ? `access_token=${JWT}` : `access_token=${JWT}; Path=/`,
            ],
          },
          body: { accessToken: JWT },
        };
      }

      if (request.path === "/register") {
        return { body: { client_id: "private-client" } };
      }

      const query = new URL(request.path, base).searchParams;
      const uri = query.get("redirect_uri") ?? "";

      return {
        status: 302,
        location:
          failure === "foreign"
            ? "http://127.0.0.1:1/steal"
            : uri + "?state=wrong&code=private-code",
      };
    };

    const receipt = await call({
      auth: "mcp-oauth",
      email: "qa-oauth-fail@example.com",
      path: "mcp",
      method: "POST",
    });

    expect(receipt.error).toBe(
      failure === "foreign"
        ? "redirect_forbidden"
        : failure === "state"
          ? "oauth_state_mismatch"
          : "oauth_login_session_unavailable",
    );
    expect(receipt.response).toBeUndefined();
    await evidence([receipt]);
  },
);

test("local mode cannot use staging secrets, arbitrary passwords, default accounts or auth endpoints", async () => {
  await localHelper();

  const inputs = [
    { path: "board" },
    {
      auth: "none",
      path: "auth/signup",
      email: "qa-one@example.com",
      method: "POST",
      body: { email: "qa-one@example.com", password: PASSWORD },
    },
    {
      auth: "none",
      path: "auth/signup",
      email: "qa-one@example.com",
      method: "POST",
      body: { email: "qa-two@example.com", password: "PRODUCT_LOCAL_QA_PASSWORD" },
    },
    { auth: "none", path: "auth/login/v2", method: "POST" },
    { auth: "none", path: "token", method: "POST" },
    { auth: "none", path: "mcp", query: { access_token: JWT } },
  ];

  const receipts = [];

  for (const args of inputs) {
    // eslint-disable-next-line no-await-in-loop -- Each rejected request must finish before checking that the child sent no network traffic.
    const receipt = await call(args);
    expect(receipt.error).toBeDefined();
    receipts.push(receipt);
  }

  expect(seen).toEqual([]);
  await writeFile(join(directory, "credentials"), `PRODUCT_STAGING_QA_PASSWORD=${PASSWORD}\n`, {
    mode: 0o600,
  });
  const staged = await call({ email: "qa-one@example.com", path: "board" });
  expect(staged.error).toBe("credentials_unavailable");
  receipts.push(staged);
  expect(seen).toEqual([]);
  await evidence(receipts);
});

test("staging scripts list plans and create a verified, subscribed non-admin account privately", async () => {
  let admin = true;

  const plan = {
    id: 7,
    name: "Pro Monthly",
    period: "month",
    type: "PRO",
    mode: "SUBSCRIPTION",
    tokens: 100,
  };

  route = (request) => {
    switch (request.path) {
      case "/auth/login/v2":
        return { body: { accessToken: JWT } };
      case "/subscription/shortened":
        return { body: [plan] };
      case "/auth/signup":
      case "/subscription/grant":
        return { status: 201, body: { success: true } };
      case "/user/admin/self":
        admin = false;

        return { body: { message: "Admin permissions removed" } };
      case "/auth/profile":
        return {
          body: {
            isAdmin: admin,
            hasSubscription: true,
            account: { email: "qa-member@example.com", emailVerified: true },
          },
        };
      default:
        return { status: 404, body: {} };
    }
  };

  expect(await script("list_plans", {})).toEqual({ result: { plans: [plan] } });
  expect(await script("create_account", { email: "qa-member@example.com", planId: 7 })).toEqual({
    result: {
      email: "qa-member@example.com",
      planId: 7,
      isAdmin: false,
      hasSubscription: true,
      emailVerified: true,
      browserPassword: "PRODUCT_STAGING_QA_PASSWORD",
    },
  });
  expect(seen.map((request) => `${request.method} ${request.path}`)).toEqual([
    "POST /auth/login/v2",
    "GET /subscription/shortened",
    "POST /auth/signup",
    "POST /auth/login/v2",
    "POST /subscription/grant",
    "DELETE /user/admin/self",
    "POST /auth/login/v2",
    "GET /auth/profile",
  ]);
  expect(JSON.parse(seen[2].body)).toEqual({
    email: "qa-member@example.com",
    password: PASSWORD,
    name: "QA",
  });
  expect(JSON.parse(seen[4].body)).toEqual({
    email: "qa-member@example.com",
    subscriptionId: 7,
    count: 1,
  });
  expect(seen[4].jwt).toBe(`Bearer ${JWT}`);

  const journal = await readFile(
    join(directory, "diagnostics/backend-network-requests.jsonl"),
    "utf8",
  );

  expect(journal.trim().split("\n")).toHaveLength(8);

  for (const secret of [JWT, PASSWORD]) {
    expect(output + errors + journal).not.toContain(secret);
  }
});

test("account scripts stop on a failed step and reject shared, foreign or local use", async () => {
  route = (request) =>
    request.path === "/subscription/grant"
      ? { status: 403, body: { message: "Forbidden" } }
      : { status: 201, body: { accessToken: JWT } };

  expect(await script("create_account", { email: "qa-member@example.com", planId: 7 })).toEqual({
    error: "subscription_grant_http_403",
  });
  expect(seen.map((request) => request.path)).not.toContain("/user/admin/self");

  seen = [];

  for (const email of ["PRODUCT_STAGING_QA_EMAIL", "member@gmail.com", "qa-member@example.org"]) {
    // eslint-disable-next-line no-await-in-loop -- The helper serializes calls on one stdio stream.
    expect(await script("create_account", { email })).toEqual({ error: "invalid_arguments" });
  }

  expect(seen).toEqual([]);

  await localHelper();
  const listing = await rpc("tools/list");
  expect(listing.result.tools.map((tool) => tool.name)).toEqual(["backend_request"]);
  expect(await script("list_plans", {})).toEqual({ error: "staging_runtime_required" });
  expect(seen).toEqual([]);
});
