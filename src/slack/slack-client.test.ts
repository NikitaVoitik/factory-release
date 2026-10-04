import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { once } from "node:events";
import * as v from "valibot";
import { expect, it } from "vitest";
import { SlackClient } from "./slack-client.ts";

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
