import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { expect, test } from "vitest";
import * as v from "valibot";

// Primary owner: the real CLI process, OAuth cache and HTTP/WebSocket boundary.
// Failure matrix: browser fallback; missing/key-only/expired/mismatched cache;
// login switch; leaked provider bodies; partial submission retried; config cursor
// loops; missing auth headers; accepted turn identity lost; fresh tokens mistaken
// for a new actor; an expired local login is not replaced by a newer S3 login, or
// is replaced by an expired, invalid, foreign or unreadable one; a valid login
// contacts S3. Dispatcher restart/SQLite persistence has its separate owner.
const environment = "synthetic~asenvcfg_123";

const credentialsAccount = "123456789012";

const credentialsKey = `/factory-credentials-${credentialsAccount}-us-east-2/codex/auth.json`;

const account = "account-a";

const user = "user-a";

const actor = createHash("sha256").update(`${account}\0${user}`).digest("hex");

const PARAMS = v.object({
  threadId: v.optional(v.string()),
  cursor: v.optional(v.string()),
  model: v.optional(v.string()),
  effort: v.optional(v.string()),
  input: v.optional(
    v.array(
      v.object({ type: v.string(), text: v.optional(v.string()), url: v.optional(v.string()) }),
    ),
  ),
});

type FixtureResult = {
  thread?: { id: string; environments?: { environmentConfigId: string }[] };
  model?: string;
  turn?: { id: string; status: string };
  nextCursor?: string | null;
  data?: {
    id: string;
    status?: string | { type: string };
    environments?: { environmentConfigId: string }[];
  }[];
};

// Private codex/auth.json object (ETag "v<version>") and each request's pins.
interface CredentialBucket {
  object?: string;
  version: number;
  denied: boolean;
  requests: {
    method: string;
    owner?: string;
    ifMatch?: string;
    encryption?: string;
  }[];
}

function token(exp = Math.floor(Date.now() / 1000) + 3600, accountId = account) {
  return `e30.${Buffer.from(
    JSON.stringify({
      exp,
      "https://api.openai.com/auth": { chatgpt_account_id: accountId, user_id: user },
    }),
  ).toString("base64url")}.test-only`;
}

async function fixture(mode = "accepted") {
  const root = await mkdtemp(join(tmpdir(), "native-cli-"));
  const calls: { method: string; params?: v.InferOutput<typeof PARAMS> }[] = [];
  const httpAuth: string[] = [];
  const cache = { auth_mode: "chatgpt", tokens: { access_token: token(), account_id: account } };
  await writeFile(join(root, "auth.json"), JSON.stringify(cache));

  const s3: CredentialBucket = { version: 1, denied: false, requests: [] };
  // A fake Codex CLI ahead of any installed one: records the refresh token it
  // starts from, then renews in place (truncating write) or fails.
  const bin = await mkdtemp(join(tmpdir(), "native-cli-bin-"));

  await writeFile(
    join(bin, "codex"),
    `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const auth = path.join(process.env.CODEX_HOME, "auth.json");
fs.appendFileSync(process.env.FAKE_CODEX_LOG, JSON.stringify({
  args: process.argv.slice(2),
  refresh: JSON.parse(fs.readFileSync(auth, "utf8")).tokens.refresh_token ?? null,
}) + "\\n");
if (process.env.FAKE_CODEX_RENEWED) fs.writeFileSync(auth, process.env.FAKE_CODEX_RENEWED);
process.exit(process.env.FAKE_CODEX_RENEWED ? 0 : 1);
`,
    { mode: 0o755 },
  );

  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://fixture");

    if (url.pathname === credentialsKey) {
      // Credential bucket requests are signed SDK traffic, not provider calls.
      s3.requests.push({
        method: request.method ?? "",
        owner: request.headers["x-amz-expected-bucket-owner"]?.toString(),
        ifMatch: request.headers["if-match"]?.toString(),
        encryption: request.headers["x-amz-server-side-encryption"]?.toString(),
      });

      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        if (s3.denied || !s3.object || !["GET", "PUT"].includes(request.method ?? "")) {
          response
            .writeHead(403, { "content-type": "application/xml" })
            .end("<Error><Code>AccessDenied</Code><Message>PRIVATE-S3-BODY</Message></Error>");
        } else if (request.method === "GET") {
          response.writeHead(200, { ETag: `"v${s3.version}"` }).end(s3.object);
        } else if (request.headers["if-match"] !== `"v${s3.version}"`) {
          response
            .writeHead(412, { "content-type": "application/xml" })
            .end("<Error><Code>PreconditionFailed</Code><Message>Changed</Message></Error>");
        } else {
          s3.object = Buffer.concat(chunks).toString("utf8");
          s3.version += 1;
          response.writeHead(200, { ETag: `"v${s3.version}"` }).end();
        }
      });

      return;
    }

    httpAuth.push(request.headers.authorization ?? "");
    calls.push({ method: `GET ${url.pathname}` });
    response.setHeader("content-type", "application/json");

    if (mode === "http-error") {
      response.writeHead(403).end(JSON.stringify({ error: "PRIVATE-PROVIDER-BODY" }));
    } else if (url.pathname.includes("environment-configs/")) {
      response.end(
        JSON.stringify({
          id: environment,
          name: "synthetic",
          status: "ready",
          latest_ready_version_id: "v1",
        }),
      );
    } else {
      response.end(
        JSON.stringify({
          data: [{ id: environment, name: "synthetic" }],
          next_cursor: mode === "cursor-loop" ? "repeat" : null,
        }),
      );
    }
  });

  const sockets = new Set<import("node:stream").Duplex>();
  server.on("upgrade", (request, socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    expect(request.headers["sec-websocket-protocol"]).toContain(
      `openai-bearer.${cache.tokens.access_token}`,
    );

    const key = createHash("sha1")
      .update(`${request.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");

    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${key}\r\nSec-WebSocket-Protocol: codex-app-server\r\n\r\n`,
    );
    let pending = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);

      while (pending.length >= 2) {
        const opcode = pending[0] & 15;
        let length = pending[1] & 127;
        let offset = 2;

        if (length === 126) {
          if (pending.length < 4) {
            return;
          }

          length = pending.readUInt16BE(2);
          offset = 4;
        } else if (length === 127) {
          if (pending.length < 10) {
            return;
          }

          length = Number(pending.readBigUInt64BE(2));
          offset = 10;
        }

        if (pending.length < offset + 4 + length) {
          return;
        }

        const mask = pending.subarray(offset, offset + 4);
        const payload = Buffer.from(pending.subarray(offset + 4, offset + 4 + length));
        pending = pending.subarray(offset + 4 + length);

        for (let i = 0; i < payload.length; i++) {
          payload[i] ^= mask[i % 4];
        }

        if (opcode === 8) {
          socket.end(Buffer.from([0x88, 0x02, 0x03, 0xe8]));

          return;
        }

        if (opcode !== 1) {
          continue;
        }

        const packet = v.parse(
          v.object({
            id: v.union([v.string(), v.number()]),
            method: v.string(),
            params: v.optional(PARAMS),
          }),
          JSON.parse(payload.toString()),
        );

        calls.push({ method: packet.method, params: packet.params });
        let result: FixtureResult = {};

        if (packet.method === "thread/start") {
          result = {
            thread: { id: "thread-1", environments: [{ environmentConfigId: environment }] },
            model: "provider-default",
          };
        }

        if (packet.method === "turn/start") {
          result = { turn: { id: "turn-1", status: "inProgress" } };
        }

        if (packet.method === "thread/read") {
          result = {
            thread: { id: "thread-1", environments: [{ environmentConfigId: environment }] },
          };
        }

        if (packet.method === "thread/turns/list") {
          result = { data: [{ id: "turn-1", status: "completed" }] };
        }

        if (packet.method === "thread/list") {
          result = {
            nextCursor: packet.params?.cursor ? null : "older-page",
            data: [
              {
                id: packet.params?.cursor ? "thread-1" : "newer-thread",
                status: { type: "idle" },
                environments: [{ environmentConfigId: environment }],
              },
            ],
          };
        }

        const reply = JSON.stringify(
          mode === "partial" && packet.method === "turn/start"
            ? { id: packet.id, error: { code: -1, message: "PRIVATE-PROVIDER-BODY" } }
            : { id: packet.id, result },
        );

        const bytes = Buffer.from(reply);
        const header = Buffer.alloc(bytes.length < 126 ? 2 : 4);
        header[0] = 0x81;

        if (bytes.length < 126) {
          header[1] = bytes.length;
        } else {
          header[1] = 126;
          header.writeUInt16BE(bytes.length, 2);
        }

        socket.write(Buffer.concat([header, bytes]));
      }
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = v.parse(v.object({ port: v.number() }), server.address());
  const origin = `http://127.0.0.1:${address.port}`;

  return {
    root,
    calls,
    httpAuth,
    cache,
    s3,
    save: () => writeFile(join(root, "auth.json"), JSON.stringify(cache)),
    async renewals() {
      const log = await readFile(join(bin, "renewals.jsonl"), "utf8").catch(() => "");

      return log
        .split("\n")
        .filter(Boolean)
        .map((line) =>
          v.parse(
            v.object({ args: v.array(v.string()), refresh: v.nullable(v.string()) }),
            JSON.parse(line),
          ),
        );
    },
    run(
      args: string[],
      prompt = "Synthetic pinned software instructions.",
      overrides: Record<string, string> = {},
    ) {
      return new Promise<{ code: number | null; stdout: string; stderr: string }>(
        (done, reject) => {
          const child = spawn(
            process.execPath,
            [
              "--import",
              resolve("tests/fixtures/native-cloud-network.ts"),
              resolve("src/dispatcher/codex-native-cli.ts"),
              ...args,
            ],
            {
              env: {
                ...process.env,
                CODEX_HOME: root,
                HELIUM_PROFILE: "/must-not-read-browser",
                NATIVE_CLOUD_TEST_ORIGIN: origin,
                // The SDK's own endpoint setting reaches this fixture; production
                // containers configure only the region and instance-role access.
                AWS_ENDPOINT_URL_S3: origin,
                AWS_REGION: "us-east-2",
                AWS_ACCESS_KEY_ID: "test-only",
                AWS_SECRET_ACCESS_KEY: "test-only",
                AWS_CONFIG_FILE: "/dev/null",
                AWS_SHARED_CREDENTIALS_FILE: "/dev/null",
                AWS_EC2_METADATA_DISABLED: "true",
                FACTORY_CREDENTIALS_ACCOUNT_ID: credentialsAccount,
                PATH: `${bin}:${process.env.PATH ?? ""}`,
                FAKE_CODEX_LOG: join(bin, "renewals.jsonl"),
                ...overrides,
              },
              stdio: "pipe",
            },
          );

          let stdout = "",
            stderr = "";

          const deadline = setTimeout(() => {
            child.kill("SIGKILL");
            reject(
              new Error(
                `CLI fixture deadline: ${args[0]}; ${calls.map((c) => c.method).join(", ")}`,
              ),
            );
          }, 12_000);

          child.stdout.on("data", (chunk) => (stdout += chunk));
          child.stderr.on("data", (chunk) => (stderr += chunk));
          child.on("error", reject);
          child.on("close", (code) => {
            clearTimeout(deadline);
            done({ code, stdout, stderr });
          });
          child.stdin.on("error", (error: NodeJS.ErrnoException) => {
            // Argument validation may exit before reading a large prompt.
            if (error.code !== "EPIPE") {
              reject(error);
            }
          });
          child.stdin.end(prompt);
        },
      );
    },
    async cleanup() {
      for (const socket of sockets) {
        socket.destroy();
      }

      await new Promise<void>((done) => server.close(() => done()));
      const directory = resolve("test-results/native-cli");
      await mkdir(directory, { recursive: true });
      await writeFile(
        join(directory, `${root.split("/").at(-1)}.json`),
        JSON.stringify({ boundary: "cli-oauth-http-websocket", calls: calls.map((c) => c.method) }),
      );
      await rm(root, { recursive: true, force: true });
      await rm(bin, { recursive: true, force: true });
    },
  };
}

test("CLI-only discovery, submission and same-actor readback run through real transports", async () => {
  const f = await fixture();

  try {
    const envs = await f.run(["envs"]);
    expect(envs.code).toBe(0);
    expect(JSON.parse(envs.stdout)).toEqual([
      { id: environment, name: "synthetic", auth_actor: actor },
    ]);
    const prompt = "Synthetic pinned software instructions.\n" + "x".repeat(3 * 1024 * 1024);

    const started = await f.run(
      [
        "exec",
        "--env",
        environment,
        "--auth-actor",
        actor,
        "--model",
        "gpt-6.1-sol",
        "--reasoning-effort",
        "high",
        "-",
      ],
      prompt,
    );

    expect(started.code).toBe(0);
    const newline = started.stdout.indexOf("\n");
    expect(JSON.parse(started.stdout.slice(newline + 1))).toMatchObject({
      id: "thread-1",
      turn_id: "turn-1",
      auth_actor: actor,
    });
    const listed = await f.run(["list", "--limit", "100", "--auth-actor", actor]);
    expect(listed.code).toBe(0);
    expect(JSON.parse(listed.stdout)).toEqual([
      {
        id: "newer-thread",
        environments: [{ environmentConfigId: environment }],
        auth_actor: actor,
      },
      {
        id: "thread-1",
        environments: [{ environmentConfigId: environment }],
        auth_actor: actor,
      },
    ]);
    f.cache.tokens.access_token = token(Math.floor(Date.now() / 1000) + 7200);
    await f.save();
    const status = await f.run(["status", "thread-1", "--auth-actor", actor]);
    expect(status.code).toBe(0);
    expect(JSON.parse(status.stdout)).toMatchObject({
      status: "completed",
      turn_id: "turn-1",
      auth_actor: actor,
    });
    expect(f.httpAuth.every((header) => header.startsWith("Bearer "))).toBe(true);
    expect(f.calls.filter((c) => c.method === "thread/start")).toHaveLength(1);
    expect(f.calls.find((c) => c.method === "thread/start")?.params?.model).toBe("gpt-6.1-sol");
    expect(f.calls.find((c) => c.method === "turn/start")?.params).toMatchObject({
      threadId: "thread-1",
      effort: "high",
      input: [{ type: "text", text: prompt }],
    });
    expect(started.stdout + started.stderr + status.stdout + status.stderr).not.toContain(
      f.cache.tokens.access_token,
    );
    expect(f.s3.requests).toEqual([]);
  } finally {
    await f.cleanup();
  }
}, 30_000);

test.each([undefined, "high"] as const)(
  "Cloud conversation turn delivers its captured model/effort without inventing a default: %s",
  async (effort) => {
    const f = await fixture();

    try {
      const result = await f.run([
        "conversation-continue",
        "thread-1",
        "--env",
        environment,
        "--auth-actor",
        actor,
        ...(effort ? ["--model", "gpt-6.1-sol", "--reasoning-effort", effort] : []),
        "-",
      ]);

      expect(result.code).toBe(0);
      const turn = f.calls.find((call) => call.method === "turn/start")?.params;
      expect(turn?.model).toBe(effort ? "gpt-6.1-sol" : undefined);
      expect(turn?.effort).toBe(effort);
      expect(f.calls.filter((call) => call.method === "turn/start")).toHaveLength(1);
    } finally {
      await f.cleanup();
    }
  },
  30_000,
);

const PNG = Buffer.concat([Buffer.from("\x89PNG\r\n\x1a\n", "latin1"), Buffer.from("synthetic")]);

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);

test("a Cloud conversation turn carries attached images inline after its text", async () => {
  const f = await fixture();
  const directory = await mkdtemp(join(tmpdir(), "native-cli-images-"));

  try {
    await writeFile(join(directory, "first.png"), PNG);
    // The type comes from the bytes, not the name.
    await writeFile(join(directory, "second"), JPEG);

    const result = await f.run([
      "conversation-continue",
      "thread-1",
      "--env",
      environment,
      "--auth-actor",
      actor,
      "--image",
      join(directory, "first.png"),
      "--image",
      join(directory, "second"),
      "-",
    ]);

    expect(result.code).toBe(0);
    expect(f.calls.find((call) => call.method === "turn/start")?.params?.input).toEqual([
      { type: "text", text: "Synthetic pinned software instructions." },
      { type: "image", url: `data:image/png;base64,${PNG.toString("base64")}` },
      { type: "image", url: `data:image/jpeg;base64,${JPEG.toString("base64")}` },
    ]);
  } finally {
    await f.cleanup();
    await rm(directory, { recursive: true, force: true });
  }
}, 30_000);

test.each(["relative", "symlink", "unsupported", "oversized", "too-many", "other-command"])(
  "an invalid image attachment fails before any remote request: %s",
  async (mode) => {
    const f = await fixture();
    const directory = await mkdtemp(join(tmpdir(), "native-cli-images-"));

    try {
      const image = join(directory, "image.png");
      await writeFile(image, PNG);
      let paths = [image];

      if (mode === "relative") {
        paths = ["image.png"];
      } else if (mode === "symlink") {
        paths = [join(directory, "link.png")];
        await symlink(image, paths[0]);
      } else if (mode === "unsupported") {
        await writeFile(image, "not an image");
      } else if (mode === "oversized") {
        await writeFile(image, Buffer.concat([PNG, Buffer.alloc(10 * 1024 * 1024)]));
      } else if (mode === "too-many") {
        paths = Array.from({ length: 9 }, () => image);
      }

      const command =
        mode === "other-command"
          ? ["conversation-create", "--env", environment, "--auth-actor", actor]
          : ["conversation-continue", "thread-1", "--env", environment, "--auth-actor", actor];

      const result = await f.run([
        ...command,
        ...paths.flatMap((path) => ["--image", path]),
        ...(mode === "other-command" ? [] : ["-"]),
      ]);

      expect(result.code).not.toBe(0);
      expect(result.stderr.trim()).toMatch(/^image-[a-z-]+$/u);
      expect(f.calls).toHaveLength(0);
    } finally {
      await f.cleanup();
      await rm(directory, { recursive: true, force: true });
    }
  },
  30_000,
);

test("invalid reasoning effort fails before any remote request", async () => {
  const f = await fixture();

  try {
    const result = await f.run([
      "exec",
      "--env",
      environment,
      "--reasoning-effort",
      "not-an-effort",
      "-",
    ]);

    expect(result.code).not.toBe(0);
    expect(f.calls).toEqual([]);
  } finally {
    await f.cleanup();
  }
}, 30_000);

test.each(["missing", "key-only", "expired", "account-mismatch", "changed-actor"])(
  "CLI credentials fail closed without browser fallback: %s",
  async (mode) => {
    const f = await fixture();

    try {
      if (mode === "missing") {
        await rm(join(f.root, "auth.json"));
      }

      if (mode === "key-only") {
        await writeFile(
          join(f.root, "auth.json"),
          JSON.stringify({ OPENAI_API_KEY: "test-only-private-key" }),
        );
      }

      if (mode === "expired") {
        f.cache.tokens.access_token = token(1);
        await f.save();
      }

      if (mode === "account-mismatch") {
        f.cache.tokens.account_id = "other-account";
        await f.save();
      }

      const r = await f.run([
        "status",
        "thread-1",
        "--auth-actor",
        mode === "changed-actor" ? "b".repeat(64) : actor,
      ]);

      expect(r.code).not.toBe(0);
      expect(f.calls).toEqual([]);
      expect(r.stdout + r.stderr).not.toContain("test-only-private-key");
      expect(r.stdout + r.stderr).not.toContain(f.cache.tokens.access_token);
    } finally {
      await f.cleanup();
    }
  },
  30_000,
);

test.each(["http-error", "cursor-loop", "partial"])(
  "unsafe provider outcome remains bounded and private: %s",
  async (mode) => {
    const f = await fixture(mode);

    try {
      const r = await f.run(
        mode === "partial" ? ["exec", "--env", environment, "--auth-actor", actor, "-"] : ["envs"],
      );

      expect(r.code).not.toBe(0);
      expect(r.stdout + r.stderr).not.toContain("PRIVATE-PROVIDER-BODY");
      expect(f.calls.filter((c) => c.method === "thread/start")).toHaveLength(
        mode === "partial" ? 1 : 0,
      );

      const receipt = r.stdout
        ? v.parse(
            v.object({
              id: v.string(),
              url: v.string(),
              auth_actor: v.string(),
            }),
            JSON.parse(r.stdout),
          )
        : null;

      expect(receipt).toEqual(
        mode === "partial"
          ? {
              id: "thread-1",
              url: "https://chatgpt.com/c/thread-1",
              auth_actor: actor,
            }
          : null,
      );
      expect(r.stdout).not.toContain("turn_id");

      expect(f.calls.length).toBeLessThan(10);
    } finally {
      await f.cleanup();
    }
  },
  30_000,
);

function login(
  exp: number,
  accountId = account,
  accessToken = token(exp, accountId),
  refresh = "test-only-refresh",
) {
  return JSON.stringify({
    auth_mode: "chatgpt",
    OPENAI_API_KEY: null,
    tokens: { access_token: accessToken, refresh_token: refresh, account_id: accountId },
  });
}

const seconds = () => Math.floor(Date.now() / 1000);

test("an expired local login is replaced by a newer S3 login before any provider request", async () => {
  const f = await fixture();

  try {
    f.cache.tokens.access_token = token(1);
    await f.save();
    const later = seconds() + 10 * 86_400;
    const renewedToken = token(later);
    const renewed = login(later, account, renewedToken);
    f.s3.object = renewed;
    const r = await f.run(["envs"]);

    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual([
      { id: environment, name: "synthetic", auth_actor: actor },
    ]);
    expect(f.s3.requests).toEqual([{ method: "GET", owner: credentialsAccount }]);
    expect(await f.renewals()).toEqual([]);
    expect(await readFile(join(f.root, "auth.json"), "utf8")).toBe(renewed);
    expect((await stat(join(f.root, "auth.json"))).mode & 0o777).toBe(0o600);
    expect(f.httpAuth.length).toBeGreaterThan(0);
    expect(f.httpAuth.every((header) => header === `Bearer ${renewedToken}`)).toBe(true);
    expect(r.stdout + r.stderr).not.toContain("test-only-refresh");
  } finally {
    await f.cleanup();
  }
}, 30_000);

test.each(["invalid", "foreign-account", "denied", "unconfigured"] as const)(
  "an expired local login fails closed without renewal when S3 is not a usable source: %s",
  async (mode) => {
    const f = await fixture();

    try {
      await writeFile(join(f.root, "auth.json"), login(1));
      const local = await readFile(join(f.root, "auth.json"), "utf8");
      const later = seconds() + 10 * 86_400;

      f.s3.object = {
        invalid: login(later, account, "test-only-not-a-jwt"),
        "foreign-account": login(later, "account-b"),
        denied: login(later),
        unconfigured: login(later),
      }[mode];

      f.s3.denied = mode === "denied";

      const r = await f.run(
        ["status", "thread-1", "--auth-actor", actor],
        undefined,
        mode === "unconfigured" ? { FACTORY_CREDENTIALS_ACCOUNT_ID: "" } : {},
      );

      expect(r.code).not.toBe(0);
      expect(r.stderr).toContain("cli-oauth-expired");
      expect(f.calls).toEqual([]);
      // Renewing without knowing the freshest S3 refresh token could fork the chain.
      expect(await f.renewals()).toEqual([]);
      expect(f.s3.requests).toHaveLength(mode === "unconfigured" ? 0 : 1);
      expect(await readFile(join(f.root, "auth.json"), "utf8")).toBe(local);
      expect(r.stdout + r.stderr).not.toMatch(/PRIVATE-S3-BODY|test-only|AccessDenied/u);
    } finally {
      await f.cleanup();
    }
  },
  30_000,
);

// Renewal starts from whichever expired login is newer, then the Codex result is
// adopted and written back only if it is a usable, same-account, newer login.
test.each([
  { mode: "s3-newer", local: 1, remote: -60, renewal: "renewed", outcome: "renewed" },
  { mode: "local-newer", local: -60, remote: 1, renewal: "renewed", outcome: "renewed" },
  { mode: "codex-fails", local: 1, remote: -60, renewal: undefined, outcome: "expired" },
  { mode: "still-expired", local: 1, remote: -60, renewal: "expired", outcome: "expired" },
  { mode: "foreign-renewal", local: 1, remote: -60, renewal: "foreign", outcome: "expired" },
] as const)(
  "when local and S3 logins are both expired, Codex CLI renews and the result is written back: $mode",
  async ({ local, remote, renewal, outcome }) => {
    const f = await fixture();

    try {
      const relative = (offset: number) => (offset === 1 ? 1 : seconds() + offset);
      const later = seconds() + 10 * 86_400;
      const renewedToken = token(later, renewal === "foreign" ? "account-b" : account);
      const remoteLogin = login(relative(remote), account, undefined, "test-only-s3");

      const renewed = {
        renewed: login(later, account, renewedToken, "test-only-renewed"),
        expired: login(seconds() - 30, account, undefined, "test-only-renewed"),
        foreign: login(later, "account-b", renewedToken, "test-only-renewed"),
      };

      await writeFile(
        join(f.root, "auth.json"),
        login(relative(local), account, undefined, "test-only-local"),
      );

      f.s3.object = remoteLogin;

      const r = await f.run(
        ["envs"],
        undefined,
        renewal ? { FAKE_CODEX_RENEWED: renewed[renewal] } : {},
      );

      expect(await f.renewals()).toEqual([
        {
          args: ["cloud", "list", "--limit", "1"],
          refresh: relative(remote) > relative(local) ? "test-only-s3" : "test-only-local",
        },
      ]);
      expect(r.stdout + r.stderr).not.toMatch(/test-only|PRIVATE-S3-BODY/u);

      const succeeded = outcome === "renewed";
      expect(r.code === 0).toBe(succeeded);
      expect(r.stderr.includes("cli-oauth-expired")).toBe(!succeeded);
      expect(f.calls.length > 0).toBe(succeeded);
      expect(f.httpAuth.every((header) => header === `Bearer ${renewedToken}`)).toBe(true);
      expect((await readFile(join(f.root, "auth.json"), "utf8")) === renewed.renewed).toBe(
        succeeded,
      );
      expect(f.s3.object).toBe(succeeded ? renewed.renewed : remoteLogin);
      expect(f.s3.requests.filter(({ method }) => method === "PUT")).toEqual(
        succeeded
          ? [{ method: "PUT", owner: credentialsAccount, ifMatch: '"v1"', encryption: "AES256" }]
          : [],
      );
    } finally {
      await f.cleanup();
    }
  },
  30_000,
);
