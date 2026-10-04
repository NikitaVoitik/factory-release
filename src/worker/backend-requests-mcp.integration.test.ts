import { spawn, execFileSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtemp, writeFile, readFile, rm, chmod } from "node:fs/promises";
import { createServer, type Server } from "node:https";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { afterEach, beforeEach, expect, test } from "vitest";
import * as v from "valibot";

const JWT = "private-jwt-do-not-publish";

const KEY = `ak_${"a".repeat(64)}`;

const PASSWORD = "private-password-do-not-publish";

const PRIVATE = "private-response-value";

type Seen = { method: string; path: string; jwt?: string; key?: string; body: string };

type Reply = { status?: number; body?: unknown; location?: string; disconnect?: boolean };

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
});

const RPC_REPLY_SCHEMA = v.object({
  id: v.number(),
  error: v.optional(v.unknown()),
  result: v.object({
    content: v.optional(v.array(v.object({ text: v.string() })), []),
    tools: v.optional(
      v.array(
        v.object({
          inputSchema: v.object({ properties: v.object({ auth: v.unknown() }) }),
        }),
      ),
      [],
    ),
  }),
});

type RpcReply = v.InferOutput<typeof RPC_REPLY_SCHEMA>;

type Arguments = {
  path: string;
  auth?: string;
  email?: string;
  method?: string;
  body?: object;
  headers?: object;
  assertions?: { path: string[]; equals: string | number }[];
};

let directory: string;

let server: Server;

let child: ChildProcessWithoutNullStreams;

let seen: Seen[];

let route: (request: Seen) => Reply;

let pending: Map<number, (value: RpcReply) => void>;

let output: string;

let errors: string;

let nextId: number;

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
  server = createServer(
    { key: await readFile(key), cert: await readFile(cert) },
    (request, response) => {
      const chunks: Buffer[] = [];

      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const record = {
          method: request.method ?? "",
          path: request.url ?? "",
          jwt: request.headers.authorization,
          key: v.parse(v.optional(v.string()), request.headers["x-api-key"]),
          body: Buffer.concat(chunks).toString(),
        };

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

        response.writeHead(reply.status ?? 200);
        response.end(JSON.stringify(reply.body));
      });
    },
  );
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
  child = spawn(process.execPath, [resolve("src/worker/backend-requests-mcp.ts")], {
    env: {
      ...process.env,
      NODE_EXTRA_CA_CERTS: cert,
      FACTORY_QA_BACKEND_URL: `https://localhost:${address.port}/`,
      FACTORY_QA_BACKEND_SECRETS_FILE: secrets,
      FACTORY_QA_BACKEND_EVIDENCE_DIR: directory,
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
});

afterEach(async () => {
  child?.stdin.end();

  if (child && child.exitCode === null) {
    await once(child, "close");
  }

  if (server) {
    server.closeAllConnections();
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  }

  await rm(directory, { recursive: true, force: true });
});

async function rpc(
  method: string,
  params?: { name: string; arguments: Arguments },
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
      expect(request.key).toBeUndefined();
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
  await evidence(receipts);
});
