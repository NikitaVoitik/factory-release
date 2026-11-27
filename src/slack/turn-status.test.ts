import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { once } from "node:events";
import * as v from "valibot";
import { expect, it } from "vitest";
import { SlackClient } from "./slack-client.ts";
import { SlackTurnStatus } from "./turn-status.ts";

interface Request {
  method: string | undefined;
  fields: Record<string, string>;
}

async function withSlack(
  run: (client: SlackClient, requests: Request[]) => Promise<void>,
  fail?: (request: Request) => boolean,
): Promise<void> {
  const requests: Request[] = [];

  async function respond(request: IncomingMessage, response: ServerResponse): Promise<void> {
    let body = "";

    for await (const chunk of request) {
      body += chunk;
    }

    const received = { method: request.url, fields: Object.fromEntries(new URLSearchParams(body)) };
    requests.push(received);
    response.setHeader("Content-Type", "application/json");
    response.end(
      JSON.stringify(
        fail?.(received)
          ? { ok: false, error: "internal_error" }
          : { ok: true, ts: `${requests.length}.001` },
      ),
    );
  }

  const server = createServer((request, response) => {
    void respond(request, response).catch((error: Error) => response.destroy(error));
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");

  try {
    await run(
      new SlackClient({
        botToken: "synthetic-bot-token",
        apiUrl: `http://127.0.0.1:${v.parse(v.object({ port: v.number() }), server.address()).port}/`,
      }),
      requests,
    );
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
}

const thread = { channelId: "C1", threadTs: "10.001" };

it("shares one placeholder when progress calls overlap", async () => {
  await withSlack(async (client, requests) => {
    const status = new SlackTurnStatus({ client });
    await Promise.all([
      status.showProgress({ ...thread, agentName: null }),
      status.showProgress({ ...thread, agentName: "software" }),
    ]);
    await status.postReply({ ...thread, text: "Final answer" });
    expect(requests.map(({ method }) => method)).toEqual([
      "/chat.postMessage",
      "/chat.update",
      "/chat.update",
    ]);
    expect(requests[1]?.fields).toMatchObject({
      ts: "1.001",
      markdown_text: "⏳ **software** is working…",
    });
    expect(requests[2]?.fields).toMatchObject({ ts: "1.001", markdown_text: "Final answer" });
  });
});

it("replaces choosing and named progress with the final answer, then posts fresh continuation progress", async () => {
  await withSlack(async (client, requests) => {
    const status = new SlackTurnStatus({ client });
    await status.showProgress({ ...thread, agentName: null });
    await status.showProgress({ ...thread, agentName: "software" });
    await status.postReply({ ...thread, text: "Final answer" });
    await status.showProgress({ ...thread, agentName: "software" });
    await status.postReply({ ...thread, text: "Continuation answer" });
    expect(requests).toMatchObject([
      {
        method: "/chat.postMessage",
        fields: {
          channel: "C1",
          thread_ts: "10.001",
          markdown_text: "⏳ Choosing an agent…",
        },
      },
      {
        method: "/chat.update",
        fields: {
          channel: "C1",
          ts: "1.001",
          markdown_text: "⏳ **software** is working…",
        },
      },
      {
        method: "/chat.update",
        fields: {
          channel: "C1",
          ts: "1.001",
          markdown_text: "Final answer",
        },
      },
      {
        method: "/chat.postMessage",
        fields: {
          channel: "C1",
          thread_ts: "10.001",
          markdown_text: "⏳ **software** is working…",
        },
      },
      {
        method: "/chat.update",
        fields: {
          channel: "C1",
          ts: "4.001",
          markdown_text: "Continuation answer",
        },
      },
    ]);

    for (const request of requests.filter((entry) => entry.method === "/chat.postMessage")) {
      expect(request.fields).toMatchObject({ unfurl_links: "false", unfurl_media: "false" });
    }
  });
});

it.each([null, "software"])(
  "replaces progress with a failure notice after selection/execution failure (%s)",
  async (agentName) => {
    await withSlack(async (client, requests) => {
      const status = new SlackTurnStatus({ client });
      await status.showProgress({ ...thread, agentName });
      await status.postReply({ ...thread, text: "Turn failed" });
      expect(requests.map(({ method }) => method)).toEqual(["/chat.postMessage", "/chat.update"]);
      expect(requests[1]?.fields).toMatchObject({ ts: "1.001", markdown_text: "Turn failed" });
    });
  },
);

it.each(["post", "update"])(
  "reports informational progress %s failure but still delivers the final reply",
  async (failure) => {
    await withSlack(
      async (client, requests) => {
        const errors: Error[] = [];
        const status = new SlackTurnStatus({ client, onError: (error) => errors.push(error) });
        await status.showProgress({ ...thread, agentName: null });

        // Selecting an agent must not re-post an uncertain initial placeholder.
        await status.showProgress({ ...thread, agentName: "software" });

        await status.postReply({ ...thread, text: "Final answer" });
        expect(errors).toHaveLength(1);
        expect(errors[0]?.message).toContain("internal_error");
        expect(requests.map(({ method }) => method)).toEqual(
          failure === "post"
            ? ["/chat.postMessage", "/chat.postMessage"]
            : ["/chat.postMessage", "/chat.update", "/chat.postMessage"],
        );
        expect(requests.at(-1)?.fields).toMatchObject({ markdown_text: "Final answer" });
      },
      ({ method, fields }) =>
        failure === "post"
          ? method === "/chat.postMessage" && fields.markdown_text === "⏳ Choosing an agent…"
          : method === "/chat.update" && fields.markdown_text === "⏳ **software** is working…",
    );
  },
);

it("rejects an uncertain final update without replay; a later failure notice is a separate message", async () => {
  await withSlack(
    async (client, requests) => {
      const status = new SlackTurnStatus({ client });
      await status.showProgress({ ...thread, agentName: "software" });
      await expect(status.postReply({ ...thread, text: "Final answer" })).rejects.toThrow(
        "internal_error",
      );
      expect(requests.map(({ method }) => method)).toEqual(["/chat.postMessage", "/chat.update"]);
      await status.postReply({ ...thread, text: "Turn failed" });
      expect(requests.map(({ method }) => method)).toEqual([
        "/chat.postMessage",
        "/chat.update",
        "/chat.postMessage",
      ]);
      expect(requests[2]?.fields).toMatchObject({
        thread_ts: "10.001",
        markdown_text: "Turn failed",
      });
    },
    ({ method }) => method === "/chat.update",
  );
});

it("keeps placeholders separate by channel and thread, and delegates replies with no placeholder", async () => {
  await withSlack(async (client, requests) => {
    const status = new SlackTurnStatus({ client });
    const threads = [thread, { ...thread, channelId: "C2" }, { ...thread, threadTs: "20.001" }];

    for (const target of threads) {
      // Order makes the fake Slack's assigned timestamp deterministic.
      // oxlint-disable-next-line eslint/no-await-in-loop
      await status.showProgress({ ...target, agentName: "software" });
    }

    for (const [index, target] of threads.entries()) {
      // Preserve request order for the observable per-thread pairing below.
      // oxlint-disable-next-line eslint/no-await-in-loop
      await status.postReply({ ...target, text: `Answer ${index}` });
    }

    expect(
      requests.slice(3).map(({ fields }) => ({ channel: fields.channel, ts: fields.ts })),
    ).toEqual([
      { channel: "C1", ts: "1.001" },
      { channel: "C2", ts: "2.001" },
      { channel: "C1", ts: "3.001" },
    ]);
    await status.postReply({ ...thread, text: "Untracked reply" });
    expect(requests[6]).toMatchObject({
      method: "/chat.postMessage",
      fields: { thread_ts: "10.001", markdown_text: "Untracked reply" },
    });
  });
});

it("turns the working placeholder into a waiting notice, back to working, then into the reply", async () => {
  await withSlack(async (client, requests) => {
    const status = new SlackTurnStatus({ client });
    await status.showProgress({ ...thread, agentName: "qa" });
    await status.showProgress({ ...thread, agentName: "qa", waiting: true });
    await status.showProgress({ ...thread, agentName: "qa" });
    await status.postReply({ ...thread, text: "Final answer" });
    expect(requests.map(({ method, fields }) => [method, fields.ts, fields.markdown_text])).toEqual(
      [
        ["/chat.postMessage", undefined, "⏳ **qa** is working…"],
        [
          "/chat.update",
          "1.001",
          "⏳ **qa** is waiting for the QA slot: another QA run is in progress. This turn starts when it finishes.",
        ],
        ["/chat.update", "1.001", "⏳ **qa** is working…"],
        ["/chat.update", "1.001", "Final answer"],
      ],
    );
  });
});
