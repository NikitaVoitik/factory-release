import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { expect, test } from "vitest";
import * as v from "valibot";

// Primary owner: the real CLI process, OAuth cache and HTTP/WebSocket boundary.
// Failure matrix: browser fallback; missing/key-only/expired/mismatched cache;
// login switch; leaked provider bodies; partial submission retried; config cursor
// loops; missing auth headers; accepted turn identity lost; fresh tokens mistaken
// for a new actor. Dispatcher restart/SQLite persistence has its separate owner.
const environment = "synthetic~asenvcfg_123";

const account = "account-a";

const user = "user-a";

const actor = createHash("sha256").update(`${account}\0${user}`).digest("hex");

const PARAMS = v.object({
  threadId: v.optional(v.string()),
  cursor: v.optional(v.string()),
  model: v.optional(v.string()),
  effort: v.optional(v.string()),
  input: v.optional(v.array(v.object({ type: v.string(), text: v.string() }))),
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

  const server = createServer((request, response) => {
    httpAuth.push(request.headers.authorization ?? "");
    const url = new URL(request.url ?? "/", "http://fixture");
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
    save: () => writeFile(join(root, "auth.json"), JSON.stringify(cache)),
    run(args: string[], prompt = "Synthetic pinned software instructions.") {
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
