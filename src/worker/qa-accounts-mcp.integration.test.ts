import { spawn, execFileSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtemp, writeFile, readFile, rm, chmod } from "node:fs/promises";
import { createServer, type Server } from "node:https";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { afterEach, beforeEach, expect, test } from "vitest";
import * as v from "valibot";

const JWT = "account-jwt";

const PASSWORD = "private-password-do-not-publish";

type Seen = { method: string; path: string; authorization?: string; body: string };

type Reply = { status?: number; body?: unknown };

const RPC_REPLY_SCHEMA = v.object({
  id: v.number(),
  error: v.optional(v.unknown()),
  result: v.optional(
    v.object({
      content: v.optional(v.array(v.object({ text: v.string() })), []),
      tools: v.optional(v.array(v.object({ name: v.string() })), []),
    }),
  ),
});

type RpcReply = v.InferOutput<typeof RPC_REPLY_SCHEMA>;

let directory: string;

let server: Server;

let base: string;

let child: ChildProcessWithoutNullStreams;

let seen: Seen[];

let route: (request: Seen) => Reply;

let pending: Map<number, (value: RpcReply) => void>;

let output: string;

let nextId: number;

function handleRequest(request: IncomingMessage, response: ServerResponse) {
  const chunks: Buffer[] = [];

  request.on("data", (chunk: Buffer) => chunks.push(chunk));
  request.on("end", () => {
    const record: Seen = {
      method: request.method ?? "",
      path: request.url ?? "",
      authorization: request.headers.authorization,
      body: Buffer.concat(chunks).toString(),
    };

    seen.push(record);
    const reply = route(record);
    response.setHeader("content-type", "application/json");
    response.writeHead(reply.status ?? 200);
    response.end(JSON.stringify(reply.body));
  });
}

function startChild(url: string) {
  child = spawn(process.execPath, [resolve("src/worker/qa-accounts-mcp.ts")], {
    env: {
      ...process.env,
      NODE_EXTRA_CA_CERTS: join(directory, "cert.pem"),
      FACTORY_QA_BACKEND_URL: url,
      FACTORY_QA_BACKEND_SECRETS_FILE: join(directory, "credentials"),
    },
    stdio: "pipe",
  });
  child.stdout.on("data", (chunk: Buffer) => {
    output += chunk.toString();
  });
  child.stderr.on("data", (chunk: Buffer) => {
    output += chunk.toString();
  });
  createInterface({ input: child.stdout }).on("line", (line) => {
    const reply = v.parse(RPC_REPLY_SCHEMA, JSON.parse(line));
    pending.get(reply.id)?.(reply);
    pending.delete(reply.id);
  });
}

async function restartChild(url: string) {
  child.stdin.end();
  await once(child, "close");
  startChild(url);
}

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "factory-qa-accounts-"));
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
  await writeFile(
    join(directory, "credentials"),
    `PRODUCT_STAGING_QA_EMAIL=qa-owner@example.com\nPRODUCT_STAGING_QA_PASSWORD=${PASSWORD}\n`,
    { mode: 0o600 },
  );
  seen = [];
  route = () => ({ body: { accessToken: JWT } });
  server = createServer({ key: await readFile(key), cert: await readFile(cert) }, handleRequest);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();

  if (!address || v.is(v.string(), address)) {
    throw new Error("No local server");
  }

  base = `https://localhost:${address.port}/`;
  pending = new Map();
  output = "";
  nextId = 0;
  startChild(base);
});

afterEach(async () => {
  child?.stdin.end();

  if (child && child.exitCode === null) {
    await once(child, "close");
  }

  server.closeAllConnections();
  await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  await rm(directory, { recursive: true, force: true });
});

type CallParams = { name: string; arguments: CallArguments };

type CallArguments = { email?: string; planId?: number; admin?: boolean };

const CALL_REPLY_SCHEMA = v.union([
  v.object({ error: v.string() }),
  v.object({ result: v.record(v.string(), v.unknown()) }),
]);

async function rpc(method: string, params?: CallParams): Promise<RpcReply> {
  const id = ++nextId;
  const response = new Promise<RpcReply>((resolveReply) => pending.set(id, resolveReply));
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);

  return response;
}

async function call(
  name: string,
  args: CallArguments = {},
): Promise<v.InferOutput<typeof CALL_REPLY_SCHEMA>> {
  const reply = await rpc("tools/call", { name, arguments: args });
  expect(reply.error).toBeUndefined();

  return v.parse(CALL_REPLY_SCHEMA, JSON.parse(reply.result?.content[0]?.text ?? "null"));
}

test("lists plans and creates a verified, subscribed non-admin account with its own token", async () => {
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

  expect((await rpc("tools/list")).result?.tools.map((tool) => tool.name)).toEqual([
    "list_plans",
    "create_account",
    "sign_in",
  ]);
  expect(await call("list_plans")).toEqual({ result: { plans: [plan] } });
  expect(await call("create_account", { email: "qa-member@example.com", planId: 7 })).toEqual({
    result: {
      email: "qa-member@example.com",
      planId: 7,
      isAdmin: false,
      hasSubscription: true,
      emailVerified: true,
      accessToken: JWT,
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
  expect(seen[4].authorization).toBe(`Bearer ${JWT}`);
  expect(output).not.toContain(PASSWORD);
});

test("signs in to the shared or an isolated account and never returns the password", async () => {
  expect(await call("sign_in")).toEqual({
    result: { email: "qa-owner@example.com", accessToken: JWT },
  });
  expect(await call("sign_in", { email: "qa-member@example.com" })).toEqual({
    result: { email: "qa-member@example.com", accessToken: JWT },
  });
  expect(seen.map((request) => v.parse(v.unknown(), JSON.parse(request.body)))).toEqual([
    { email: "qa-owner@example.com", password: PASSWORD },
    { email: "qa-member@example.com", password: PASSWORD },
  ]);

  route = () => ({ status: 401, body: { message: "Unauthorized" } });
  expect(await call("sign_in", { email: "qa-member@example.com" })).toEqual({
    error: "auth_login_v2_http_401",
  });
  expect(output).not.toContain(PASSWORD);
});

test("stops on a failed step and refuses foreign emails before any request", async () => {
  route = (request) =>
    request.path === "/subscription/grant"
      ? { status: 403, body: { message: "Forbidden" } }
      : { status: 201, body: { accessToken: JWT } };

  expect(await call("create_account", { email: "qa-member@example.com", planId: 7 })).toEqual({
    error: "subscription_grant_http_403",
  });
  expect(seen.map((request) => request.path)).not.toContain("/user/admin/self");

  seen = [];

  for (const email of ["PRODUCT_STAGING_QA_EMAIL", "member@gmail.com", "qa-member@example.org"]) {
    // eslint-disable-next-line no-await-in-loop -- The helper serializes calls on one stdio stream.
    expect(await call("create_account", { email })).toEqual({ error: "invalid_arguments" });
    // eslint-disable-next-line no-await-in-loop -- The helper serializes calls on one stdio stream.
    expect(await call("sign_in", { email })).toEqual({ error: "invalid_arguments" });
  }

  expect(seen).toEqual([]);
});

test("refuses unsafe configuration and credentials without contacting the backend", async () => {
  await restartChild(base.replace("https:", "http:"));
  expect(await call("sign_in")).toEqual({ error: "configuration_unavailable" });

  await restartChild(base);
  await chmod(join(directory, "credentials"), 0o644);
  expect(await call("sign_in")).toEqual({ error: "credentials_unavailable" });
  expect(seen).toEqual([]);

  const unknown = await rpc("tools/call", { name: "backend_request", arguments: {} });
  expect(unknown.error).toBeDefined();
});
