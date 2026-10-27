import { execFile } from "node:child_process";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { once } from "node:events";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";
import * as v from "valibot";
import { expect, it } from "vitest";
import { SlackClient, SlackFileTransportError } from "./slack-client.ts";

it("loads Slack transport and its safe error contract with native Node TypeScript stripping", async () => {
  // Vitest transforms TypeScript that the production Node runtime may reject.
  const moduleUrl = new URL("./slack-client.ts", import.meta.url).href;

  const { stdout } = await promisify(execFile)(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `const { SlackClient, SlackFileTransportError } = await import(${JSON.stringify(moduleUrl)});
      new SlackClient({ botToken: "synthetic-token" });
      const error = new SlackFileTransportError("missing_scope", "F123", "files:read");
      console.log(JSON.stringify({
        name: error.name, message: error.message, code: error.code,
        fileId: error.fileId, requiredScope: error.requiredScope,
      }));`,
    ],
    { env: { ...process.env, NODE_OPTIONS: "" }, timeout: 10_000, maxBuffer: 64 * 1024 },
  );

  expect(JSON.parse(stdout)).toEqual({
    name: "SlackFileTransportError",
    message: "Slack file transport requires files:read",
    code: "missing_scope",
    fileId: "F123",
    requiredScope: "files:read",
  });
});

it("posts a threaded reply through Slack's HTTP contract and surfaces rejection", async () => {
  const requests: { url?: string; authorization?: string; body: string }[] = [];

  async function respond(request: IncomingMessage, response: ServerResponse): Promise<void> {
    let body = "";

    for await (const chunk of request) {
      body += chunk;
    }

    requests.push({ url: request.url, authorization: request.headers.authorization, body });
    response.setHeader("Content-Type", "application/json");
    response.end(
      JSON.stringify(
        request.url === "/auth.test"
          ? { ok: true, user_id: "BOT", team_id: "T1" }
          : requests.length === 1
            ? { ok: true, ts: "2.001" }
            : { ok: false, error: "channel_not_found" },
      ),
    );
  }

  const server = createServer((request, response) => {
    void respond(request, response).catch((error: Error) => response.destroy(error));
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");

  try {
    const client = new SlackClient({
      botToken: "synthetic-bot-token",
      apiUrl: `http://127.0.0.1:${v.parse(v.object({ port: v.number() }), server.address()).port}/`,
    });

    await client.postReply({
      channelId: "C1",
      threadTs: "1.001",
      text: "https://public.example/report",
    });
    expect(requests[0]?.url).toBe("/chat.postMessage");
    expect(requests[0]?.authorization).toBe("Bearer synthetic-bot-token");
    const fields = new URLSearchParams(requests[0]?.body);
    expect(Object.fromEntries(fields)).toMatchObject({
      channel: "C1",
      thread_ts: "1.001",
      markdown_text: "https://public.example/report",
      unfurl_links: "false",
      unfurl_media: "false",
    });
    await expect(
      client.postReply({ channelId: "missing", threadTs: "1.001", text: "reply" }),
    ).rejects.toThrow("channel_not_found");
    expect(await client.getIdentity()).toEqual({ botUserId: "BOT", workspaceId: "T1" });
    expect(requests[2]?.authorization).toBe("Bearer synthetic-bot-token");
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

it.each(["missing timestamp", "rate limited", "server failure"])(
  "rejects a %s post without retrying",
  async (failure) => {
    let requests = 0;

    const server = createServer((_request, response) => {
      requests++;
      response.setHeader("Content-Type", "application/json");

      if (failure === "rate limited") {
        response.statusCode = 429;
        response.setHeader("Retry-After", "1");
      } else if (failure === "server failure") {
        response.statusCode = 503;
      }

      response.end(JSON.stringify({ ok: true }));
    });

    server.listen(0, "127.0.0.1");
    await once(server, "listening");

    try {
      const client = new SlackClient({
        botToken: "synthetic-bot-token",
        apiUrl: `http://127.0.0.1:${v.parse(v.object({ port: v.number() }), server.address()).port}/`,
      });

      await expect(
        // Slack delivery, not Window.postMessage.
        // oxlint-disable-next-line unicorn/require-post-message-target-origin
        client.postMessage({ channelId: "C1", threadTs: "1.001", text: "reply" }),
      ).rejects.toThrow(
        failure === "missing timestamp"
          ? "no valid message timestamp"
          : failure === "rate limited"
            ? "rate-limit"
            : "503",
      );
      expect(requests).toBe(1);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  },
);

async function fileProvider(
  handle: (
    request: IncomingMessage,
    response: ServerResponse,
    origin: string,
  ) => Promise<void> | void,
) {
  let origin = "";

  const server = createServer((request, response) => {
    void Promise.resolve(handle(request, response, origin)).catch(() => response.destroy());
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  origin = `http://127.0.0.1:${v.parse(v.object({ port: v.number() }), server.address()).port}`;

  return {
    origin,
    client: new SlackClient({ botToken: "synthetic-private-token", apiUrl: `${origin}/` }),
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    },
  };
}

interface FakeSlackResponse {
  ok: boolean;
  error?: string;
  needed?: string;
  secret?: string;
  file_id?: string;
  upload_url?: string;
  files?: { id: string }[];
  file?: {
    id: string;
    name: string;
    mimetype?: string;
    size: number | string;
    url_private: string;
  };
}

function json(response: ServerResponse, body: FakeSlackResponse) {
  response.setHeader("Content-Type", "application/json");
  response.end(JSON.stringify(body));
}

it.each([
  { name: "image", mime: "image/png", bytes: Buffer.from([137, 80, 78, 71, 0, 255]) },
  { name: "text", mime: "text/plain", bytes: Buffer.from("synthetic text\n") },
  { name: "binary", mime: undefined, bytes: Buffer.from([0, 1, 255, 128]) },
  { name: "gzip file", mime: "application/gzip", bytes: gzipSync("synthetic opaque gzip file") },
])(
  "downloads exact private $name bytes without returning private URLs",
  async ({ mime, bytes }) => {
    const requests: string[] = [];
    const metadataRequests: string[] = [];

    const provider = await fileProvider(async (request, response, origin) => {
      requests.push(request.url ?? "");
      expect(request.headers.authorization).toBe("Bearer synthetic-private-token");

      if (request.url === "/files.info") {
        let body = "";

        for await (const chunk of request) {
          body += chunk;
        }

        metadataRequests.push(new URLSearchParams(body).get("file") ?? "");
        json(response, {
          ok: true,
          file: {
            id: "F123",
            name: "../../evil\\name.txt",
            mimetype: mime,
            size: bytes.length,
            url_private: `${origin}/private?secret=synthetic`,
          },
        });
      } else {
        response.setHeader("Content-Type", mime ?? "application/octet-stream");
        response.end(bytes);
      }
    });

    try {
      expect(await provider.client.downloadFile("F123")).toEqual({
        fileId: "F123",
        filename: "evil_name.txt",
        mimeType: mime ?? "application/octet-stream",
        bytes,
      });
      expect(requests).toEqual(["/files.info", "/private?secret=synthetic"]);
      expect(metadataRequests).toEqual(["F123"]);
      await expect(provider.client.downloadFile("../invalid")).rejects.toMatchObject({
        code: "invalid_input",
      });
      expect(requests).toHaveLength(2);
    } finally {
      await provider.close();
    }
  },
);

it.each([
  "foreign",
  "credentials",
  "redirect",
  "foreign-id",
  "invalid-size",
  "oversized-header",
  "oversized-metadata",
  "oversized-stream",
  "hang",
  "scope",
  "provider-error",
])(
  "rejects unsafe download %s at the real HTTP boundary",
  async (failure) => {
    let privateRequests = 0;
    let leaked = 0;
    let chunkedOverflow = false;

    const destination = await fileProvider((_request, response) => {
      leaked++;
      response.end("should never arrive");
    });

    const provider = await fileProvider((request, response, origin) => {
      if (request.url === "/files.info") {
        json(
          response,
          failure === "scope" || failure === "provider-error"
            ? {
                ok: false,
                error: failure === "scope" ? "missing_scope" : "raw-secret-provider-body",
              }
            : {
                ok: true,
                file: {
                  id: failure === "foreign-id" ? "F999" : "F123",
                  name: "fixture.bin",
                  size:
                    failure === "invalid-size"
                      ? "not-a-number"
                      : failure === "oversized-metadata"
                        ? 10 * 1024 * 1024 + 1
                        : 1,
                  url_private:
                    failure === "foreign"
                      ? `${destination.origin}/private`
                      : failure === "credentials"
                        ? origin.replace("://", "://user:secret@") + "/private"
                        : `${origin}/private`,
                },
              },
        );
      } else {
        privateRequests++;

        if (failure === "redirect") {
          response.writeHead(302, { Location: `${destination.origin}/leak` });
          response.end();
        } else if (failure === "hang") {
          response.writeHead(200);
          response.write("x");
        } else if (failure === "oversized-header") {
          response.setHeader("Content-Length", 10 * 1024 * 1024 + 1);
          response.write("x");
        } else if (failure === "oversized-stream") {
          response.write(Buffer.alloc(10 * 1024 * 1024));
          chunkedOverflow = response.chunkedEncoding && !response.hasHeader("Content-Length");
          response.end(Buffer.alloc(1));
        } else {
          response.end(Buffer.alloc(10 * 1024 * 1024 + 1));
        }
      }
    });

    try {
      const error = await provider.client
        .downloadFile("F123")
        .catch((cause: unknown) => v.parse(v.instance(SlackFileTransportError), cause));

      expect(error).toBeInstanceOf(SlackFileTransportError);
      expect(error).toMatchObject({
        code:
          failure === "hang"
            ? "timeout"
            : failure.startsWith("oversized")
              ? "too_large"
              : failure === "foreign-id" || failure === "invalid-size"
                ? "invalid_metadata"
                : failure === "scope"
                  ? "missing_scope"
                  : failure === "provider-error"
                    ? "download_failed"
                    : failure === "redirect"
                      ? "download_failed"
                      : "forbidden_url",
      });
      expect(JSON.stringify(error)).not.toMatch(/raw-secret|synthetic-private-token|http/);
      expect(v.parse(v.instance(SlackFileTransportError), error).message).not.toMatch(
        /raw-secret|synthetic-private-token|http/,
      );

      expect(error).toMatchObject({
        requiredScope: failure === "scope" ? "files:read" : undefined,
      });
      expect(leaked).toBe(0);
      expect(chunkedOverflow).toBe(failure === "oversized-stream");
      expect(privateRequests).toBe(
        ["redirect", "hang", "oversized-stream", "oversized-header"].includes(failure) ? 1 : 0,
      );
    } finally {
      await provider.close();
      await destination.close();
    }
  },
  10_000,
);

it.each([
  "success",
  "success-gzip",
  "rejected-url",
  "binary-error",
  "binary-redirect",
  "binary-hang",
  "complete-error",
  "complete-hang",
  "missing-receipt",
  "foreign-receipt",
  "scope",
])(
  "uploads bytes through all three phases with safe %s outcome and no retries",
  async (outcome) => {
    const calls: { path: string; authorization?: string; bytes: Buffer }[] = [];

    const payload =
      outcome === "success-gzip"
        ? gzipSync("synthetic opaque gzip upload")
        : Buffer.from([0, 128, 255, 42]);

    const provider = await fileProvider(async (request, response, origin) => {
      const chunks: Buffer[] = [];

      for await (const chunk of request) {
        chunks.push(v.parse(v.instance(Buffer), chunk));
      }

      calls.push({
        path: request.url ?? "",
        authorization: request.headers.authorization,
        bytes: Buffer.concat(chunks),
      });

      if (request.url === "/files.getUploadURLExternal") {
        json(
          response,
          outcome === "scope"
            ? {
                ok: false,
                error: "missing_scope",
                needed: "files:write",
                secret: "synthetic-private-token",
              }
            : {
                ok: true,
                file_id: "F456",
                upload_url:
                  outcome === "rejected-url" ? "https://evil.example/token" : `${origin}/upload`,
              },
        );
      } else if (request.url === "/upload") {
        if (outcome === "binary-hang") {
          response.writeHead(200);
          response.write("x");
        } else if (outcome === "binary-redirect") {
          response.writeHead(302, { Location: `${origin}/must-not-follow` });
          response.end();
        } else {
          response.statusCode = outcome === "binary-error" ? 503 : 200;
          response.end("raw-secret-provider-body");
        }
      } else {
        if (outcome === "complete-hang") {
          // A supported API format must reach the stalled-body deadline,
          // rather than failing the unsupported-format guard.
          response.setHeader("Content-Type", "application/json");
          response.writeHead(200);
          response.write("x");
        } else if (outcome === "complete-error") {
          response.statusCode = 503;
          response.end("raw-secret-provider-body");
        } else {
          json(response, {
            ok: true,
            files:
              outcome === "missing-receipt"
                ? []
                : [{ id: outcome === "foreign-receipt" ? "F999" : "F456" }],
          });
        }
      }
    });

    try {
      const operation = provider.client.uploadFile({
        channelId: "C123",
        threadTs: "123.456",
        filename: "../../evil\\name.bin",
        title: "Synthetic file",
        bytes: payload,
      });

      // Table cases independently verify success vs safe failure at this boundary.
      /* oxlint-disable vitest/no-conditional-expect */
      if (outcome === "success" || outcome === "success-gzip") {
        expect(await operation).toEqual({
          fileId: "F456",
          filename: "evil_name.bin",
          title: "Synthetic file",
        });
      } else {
        const error = await operation.catch((cause: unknown) =>
          v.parse(v.instance(SlackFileTransportError), cause),
        );

        expect(error).toBeInstanceOf(SlackFileTransportError);
        expect(error).toMatchObject({
          code:
            outcome === "scope"
              ? "missing_scope"
              : outcome === "rejected-url"
                ? "forbidden_url"
                : outcome.startsWith("binary")
                  ? outcome === "binary-hang"
                    ? "timeout"
                    : "upload_failed"
                  : "completion_unknown",
          ...(outcome === "scope" ? { requiredScope: "files:write" } : { fileId: "F456" }),
        });
        expect(JSON.stringify(error)).not.toMatch(
          /raw-secret|synthetic-private-token|evil.example/,
        );
        expect(v.parse(v.instance(SlackFileTransportError), error).message).not.toMatch(
          /raw-secret|synthetic-private-token|evil.example/,
        );
      }

      expect(calls.map((call) => call.path)).toEqual(
        outcome === "scope" || outcome === "rejected-url"
          ? ["/files.getUploadURLExternal"]
          : outcome.startsWith("binary")
            ? ["/files.getUploadURLExternal", "/upload"]
            : ["/files.getUploadURLExternal", "/upload", "/files.completeUploadExternal"],
      );
      expect(Object.fromEntries(new URLSearchParams(calls[0]?.bytes.toString()))).toMatchObject({
        filename: "evil_name.bin",
        length: String(payload.length),
      });

      if (calls[1]) {
        expect(calls[1].bytes).toEqual(payload);
        expect(calls[1].authorization).toBeUndefined();
      }

      if (calls[2]) {
        const fields = new URLSearchParams(calls[2].bytes.toString());
        expect(fields.get("channel_id")).toBe("C123");
        expect(fields.get("thread_ts")).toBe("123.456");
        expect(JSON.parse(fields.get("files") ?? "null")).toEqual([
          { id: "F456", title: "Synthetic file" },
        ]);
      }
      /* oxlint-enable vitest/no-conditional-expect */
    } finally {
      await provider.close();
    }
  },
  10_000,
);

it("rejects oversized outgoing bytes before creating a Slack upload", async () => {
  let calls = 0;

  const provider = await fileProvider((_request, response) => {
    calls++;
    response.end();
  });

  try {
    await expect(
      provider.client.uploadFile({
        channelId: "C123",
        threadTs: "123.456",
        filename: "large.bin",
        bytes: Buffer.alloc(10 * 1024 * 1024 + 1),
      }),
    ).rejects.toMatchObject({ code: "too_large" });
    expect(calls).toBe(0);
  } finally {
    await provider.close();
  }
});

it.each(["sdk-gzip", "sdk-gzip-expanded", "http-gzip-json", "http-gzip-expanded"])(
  "bounds compressed file API metadata before SDK processing: %s",
  async (format) => {
    const bytes = Buffer.from("synthetic private file");
    let privateRequests = 0;
    let compressedSize = 0;

    const provider = await fileProvider((request, response, origin) => {
      if (request.url === "/files.info") {
        // Every case contains valid files.info JSON. Padding is irrelevant
        // metadata, not malformed fields, and compresses far below the byte cap.
        const metadata = JSON.stringify({
          ok: true,
          file: {
            id: "F123",
            name: "fixture.txt",
            size: bytes.length,
            url_private: `${origin}/private`,
          },
          padding: format.endsWith("expanded") ? "x".repeat(11 * 1024 * 1024) : "",
        });

        const compressed = gzipSync(metadata);

        compressedSize = compressed.length;
        response.setHeader(
          "Content-Type",
          format.startsWith("sdk-") ? "application/gzip" : "application/json",
        );

        if (format.startsWith("http-")) {
          response.setHeader("Content-Encoding", "gzip");
        }

        response.end(compressed);
      } else {
        privateRequests++;
        response.end(bytes);
      }
    });

    try {
      const result = await provider.client
        .downloadFile("F123")
        .catch((cause: unknown) => v.parse(v.instance(SlackFileTransportError), cause));

      expect(compressedSize).toBeLessThan(10 * 1024 * 1024);

      // Table outcomes distinguish HTTP-decoded JSON (supported) from the SDK's
      // gzip analytics processing path (not a files.info response format).
      /* oxlint-disable vitest/no-conditional-expect */
      if (format === "http-gzip-json") {
        expect(result).toMatchObject({ fileId: "F123", bytes });
        expect(privateRequests).toBe(1);
      } else {
        expect(result).toMatchObject({
          code: format.startsWith("sdk-") ? "unsupported_api_response" : "download_failed",
        });
        expect(privateRequests).toBe(0);
        expect(JSON.stringify(result)).not.toMatch(/synthetic-private-token|http:/);
      }
      /* oxlint-enable vitest/no-conditional-expect */
    } finally {
      await provider.close();
    }
  },
);

it("rejects gzip API headers and closes the peer before any body is available to decode", async () => {
  let peerClosed = Promise.resolve(false);

  const provider = await fileProvider((_request, response) => {
    response.setHeader("Content-Type", "application/gzip");
    peerClosed = once(response, "close").then(() => !response.writableEnded);
    // No compressed or decoded byte is sent. A body-read/decode path cannot
    // finish; only rejection at the headers boundary can produce this outcome.
    response.flushHeaders();
  });

  try {
    await expect(provider.client.downloadFile("F123")).rejects.toMatchObject({
      code: "unsupported_api_response",
      fileId: "F123",
    });
    expect(await peerClosed).toBe(true);
  } finally {
    await provider.close();
  }
}, 10_000);

it("reads every message of a Slack thread across pages, naming only people as authors", async () => {
  const requests: URLSearchParams[] = [];

  const provider = await fileProvider(async (request, response) => {
    expect(request.url).toBe("/conversations.replies");
    let body = "";

    for await (const chunk of request) {
      body += chunk;
    }

    const parameters = new URLSearchParams(body);
    requests.push(parameters);
    response.setHeader("Content-Type", "application/json");
    response.end(
      JSON.stringify(
        parameters.get("cursor")
          ? {
              ok: true,
              messages: [
                { ts: "1.004", user: "U2", text: "shared", subtype: "thread_broadcast" },
                { ts: "1.005", user: "U3", subtype: "channel_join", text: "joined" },
                { ts: "1.006", user: "UBOT", bot_id: "B1", text: "Factory reply" },
                { ts: "1.007", bot_id: "B2", subtype: "bot_message", text: "alert" },
                { ts: "1.008", user: "U1", files: [{ id: "F3", name: "late.gif" }] },
              ],
            }
          : {
              ok: true,
              messages: [
                { ts: "1.001", user: "U1", text: "root", files: [{ id: "F0", name: "root.png" }] },
                {
                  ts: "1.002",
                  user: "U2",
                  text: "see these",
                  subtype: "file_share",
                  files: [
                    {
                      id: "F1",
                      name: "../screen.png",
                      mimetype: "image/png",
                      size: 12,
                      url_private: "https://files.slack.com/private",
                    },
                    { id: "not-a-file-id", name: "hidden" },
                    { id: "F2", mimetype: "not a type", size: -1 },
                  ],
                },
              ],
              response_metadata: { next_cursor: "next" },
            },
      ),
    );
  });

  try {
    expect(await provider.client.thread("C1", "1.001")).toEqual([
      {
        ts: "1.001",
        userId: "U1",
        text: "root",
        files: [{ fileId: "F0", filename: "root.png", mimeType: null, size: null }],
      },
      {
        ts: "1.002",
        userId: "U2",
        text: "see these",
        files: [
          { fileId: "F1", filename: "screen.png", mimeType: "image/png", size: 12 },
          { fileId: "F2", filename: "F2", mimeType: null, size: null },
        ],
      },
      { ts: "1.004", userId: "U2", text: "shared", files: [] },
      { ts: "1.005", userId: null, text: "joined", files: [] },
      { ts: "1.006", userId: null, text: "Factory reply", files: [] },
      { ts: "1.007", userId: null, text: "alert", files: [] },
      {
        ts: "1.008",
        userId: "U1",
        text: "",
        files: [{ fileId: "F3", filename: "late.gif", mimeType: null, size: null }],
      },
    ]);
    expect(requests.map((parameters) => [parameters.get("channel"), parameters.get("ts")])).toEqual(
      [
        ["C1", "1.001"],
        ["C1", "1.001"],
      ],
    );
    expect(requests[1]?.get("cursor")).toBe("next");
  } finally {
    await provider.close();
  }
});
