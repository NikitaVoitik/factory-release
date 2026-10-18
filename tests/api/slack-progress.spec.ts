import { createServer } from "node:http";
import { text } from "node:stream/consumers";
import { expect, test } from "@playwright/test";
import { openFactoryDatabase } from "../../src/persistence/database.ts";
import { SlackClient } from "../../src/slack/slack-client.ts";
import { SlackThreadRouter } from "../../src/slack/thread-router.ts";
import { SlackThreadStore } from "../../src/slack/thread-store.ts";
import { SlackTurnStatus } from "../../src/slack/turn-status.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;

  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });

  return { promise, resolve };
}

test("Slack shows progress before completion and replaces it with the saved reply", async ({
  request: _request,
}, testInfo) => {
  const database = openFactoryDatabase(":memory:");
  const threads = new SlackThreadStore(database);
  const selection = deferred<string>();
  const firstTurn = deferred<{ sessionRef: string; reply: string }>();
  const secondTurn = deferred<{ sessionRef: string; reply: string }>();
  const firstPosted = deferred<void>();
  const workingUpdated = deferred<void>();
  const followupPosted = deferred<void>();
  const executing = deferred<void>();
  const messages = new Map<string, URLSearchParams>();
  const calls: { method: string; text: string | null; ts: string | null }[] = [];
  const stateAtReply: { state: string; sessionRef: string | null }[] = [];
  const errors: string[] = [];
  let selectionCalls = 0;
  let executionCalls = 0;
  let router: SlackThreadRouter | undefined;

  const initial = {
    workspaceId: "T123",
    channelId: "C123",
    threadTs: "100.000001",
    ts: "100.000001",
    userId: "U123",
    text: "Investigate the synthetic example",
    eventId: "EvProgress1",
    initialMention: true,
  };

  const server = createServer((request, response) => {
    void (async () => {
      const method = new URL(request.url ?? "/", "http://fixture").pathname;
      const params = new URLSearchParams(await text(request));
      calls.push({ method, text: params.get("markdown_text"), ts: params.get("ts") });
      response.setHeader("content-type", "application/json");

      if (method === "/chat.postMessage") {
        const ts = `100.${String(messages.size + 100).padStart(6, "0")}`;
        messages.set(ts, params);
        response.end(JSON.stringify({ ok: true, channel: "C123", ts }));

        if (messages.size === 1) {
          firstPosted.resolve();
        } else {
          followupPosted.resolve();
        }
      } else if (method === "/chat.update") {
        const ts = params.get("ts") ?? "";
        const message = messages.get(ts);

        if (!message) {
          response.end(JSON.stringify({ ok: false, error: "message_not_found" }));

          return;
        }

        message.set("markdown_text", params.get("markdown_text") ?? "");
        response.end(JSON.stringify({ ok: true, channel: "C123", ts }));

        if (params.get("markdown_text")?.includes("is working")) {
          workingUpdated.resolve();
        } else {
          const binding = threads.get(initial);

          if (binding) {
            stateAtReply.push({ state: binding.state, sessionRef: binding.sessionRef });
          }
        }
      } else {
        response.writeHead(404).end();
      }
    })().catch(() => response.writeHead(500).end());
  });

  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();

    if (address === null || !(address instanceof Object)) {
      throw new Error("Expected fixture TCP address");
    }

    const status = new SlackTurnStatus({
      client: new SlackClient({
        botToken: "xoxb-synthetic",
        apiUrl: `http://127.0.0.1:${address.port}/`,
      }),
      onError: (error) => errors.push(error.message),
    });

    router = new SlackThreadRouter({
      store: threads,
      selectAgent: async () => {
        selectionCalls += 1;

        return selection.promise;
      },
      showProgress: (progress) => status.showProgress(progress),
      executeTurn: () => {
        executionCalls += 1;
        executing.resolve();

        return executionCalls === 1 ? firstTurn.promise : secondTurn.promise;
      },
      postReply: (reply) => status.postReply(reply),
    });
    router.start();
    router.accept(initial);
    await firstPosted.promise;
    expect([...messages.values()][0]?.get("markdown_text")).toContain("Choosing an agent");
    expect(executionCalls).toBe(0);
    selection.resolve("software");
    await workingUpdated.promise;
    await executing.promise;
    expect(messages.size).toBe(1);
    expect([...messages.values()][0]?.get("markdown_text")).toContain("software");
    expect(threads.get(initial)?.incorporatedTs).toBeNull();
    firstTurn.resolve({ sessionRef: "saved-session", reply: "First saved answer" });
    await router.drain();
    expect([...messages.values()][0]?.get("markdown_text")).toBe("First saved answer");

    router.accept({
      ...initial,
      ts: "100.000002",
      initialMention: false,
      eventId: "EvProgress2",
      text: "Follow up",
    });
    await followupPosted.promise;
    expect([...messages.values()][1]?.get("markdown_text")).toContain("software");
    expect([...messages.values()][1]?.get("markdown_text")).toContain("is working");
    expect(selectionCalls).toBe(1);
    secondTurn.resolve({ sessionRef: "saved-session", reply: "Second saved answer" });
    await router.drain();
    expect([...messages.values()].map((message) => message.get("markdown_text"))).toEqual([
      "First saved answer",
      "Second saved answer",
    ]);
    expect(
      [...messages.values()].every((message) => message.get("thread_ts") === initial.threadTs),
    ).toBe(true);
    expect(stateAtReply).toEqual([
      { state: "posting", sessionRef: "saved-session" },
      { state: "posting", sessionRef: "saved-session" },
    ]);
    expect(calls.map((call) => call.method)).toEqual([
      "/chat.postMessage",
      "/chat.update",
      "/chat.update",
      "/chat.postMessage",
      "/chat.update",
    ]);
    expect(errors).toEqual([]);

    await testInfo.attach("slack-progress-receipt.json", {
      body: JSON.stringify(
        {
          boundaries: "real router/SQLite/Slack SDK; local HTTP and controlled turn fixtures",
          calls,
          stateAtReply,
          finalMessages: [...messages.values()].map((message) => message.get("markdown_text")),
          selectionCalls,
        },
        null,
        2,
      ),
      contentType: "application/json",
    });
  } finally {
    router?.stop();
    selection.resolve("software");
    firstTurn.resolve({ sessionRef: "saved-session", reply: "Cleanup" });
    secondTurn.resolve({ sessionRef: "saved-session", reply: "Cleanup" });
    await router?.drain().catch(() => undefined);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    database.$client.close();
  }
});

test("a stalled progress request is aborted and does not prevent selection or execution", async ({
  request: _request,
}, testInfo) => {
  const database = openFactoryDatabase(":memory:");
  const threads = new SlackThreadStore(database);
  const calls: URLSearchParams[] = [];
  const errors: string[] = [];
  let selected = false;
  let executed = false;
  let router: SlackThreadRouter | undefined;

  const server = createServer((request, response) => {
    void text(request).then((body) => {
      calls.push(new URLSearchParams(body));

      if (calls.length === 1) {
        // No Slack response. This server-side safety deadline exceeds the client's
        // deadline; old unbounded clients fail with a socket error instead.
        request.socket.setTimeout(6_500, () => response.destroy());

        return response;
      }

      response.setHeader("content-type", "application/json");

      return response.end(JSON.stringify({ ok: true, ts: "100.000100", channel: "C123" }));
    });
  });

  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();

    if (address === null || !(address instanceof Object)) {
      throw new Error("Expected fixture TCP address");
    }

    const status = new SlackTurnStatus({
      client: new SlackClient({
        botToken: "xoxb-synthetic",
        apiUrl: `http://127.0.0.1:${address.port}/`,
      }),
      onError: (error) => errors.push(error.message),
    });

    router = new SlackThreadRouter({
      store: threads,
      showProgress: (progress) => status.showProgress(progress),
      selectAgent: async () => {
        selected = true;

        return "software";
      },
      executeTurn: async () => {
        executed = true;

        return { sessionRef: "saved-session", reply: "Saved answer after progress abort" };
      },
      postReply: (reply) => status.postReply(reply),
    });
    router.start();
    router.accept({
      workspaceId: "T123",
      channelId: "C123",
      threadTs: "100.000001",
      ts: "100.000001",
      userId: "U123",
      text: "Synthetic question",
      eventId: "EvStalledProgress",
      initialMention: true,
    });
    await router.drain();
    expect(selected).toBe(true);
    expect(executed).toBe(true);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("timeout");
    expect(calls.map((call) => call.get("markdown_text"))).toEqual([
      "⏳ Choosing an agent…",
      "Saved answer after progress abort",
    ]);
    expect(threads.list()[0]?.state).toBe("idle");

    await testInfo.attach("slack-progress-abort-receipt.json", {
      body: JSON.stringify({ selected, executed, errors, requests: calls.length }),
      contentType: "application/json",
    });
  } finally {
    router?.stop();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    database.$client.close();
  }
});
