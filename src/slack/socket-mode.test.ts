import { SocketModeClient } from "@slack/socket-mode";
import { expect, it, vi } from "vitest";
import { SlackSocketMode } from "./socket-mode.ts";
import type { SlackUserMessage } from "./slack-client.ts";

interface SlackEventFixture {
  type: string;
  user?: string;
  channel: string;
  ts: string;
  text: string;
  thread_ts?: string;
  bot_id?: string;
  subtype?: string;
  channel_type?: string;
  files?: unknown[];
}

interface SlackBodyFixture {
  team_id?: string;
  event_id?: string;
}

function fixture(
  onMessage: (message: SlackUserMessage) => Promise<void>,
  admits: (userId: string) => Promise<boolean> = async () => true,
) {
  const client = new SocketModeClient({ appToken: "synthetic", autoReconnectEnabled: false });
  const start = vi.spyOn(client, "start").mockResolvedValue({ ok: true });
  const disconnect = vi.spyOn(client, "disconnect").mockResolvedValue();
  const errors: Error[] = [];

  const configuration = {
    appToken: "synthetic",
    botUserId: "BOT",
    workspaceIds: ["T1"],
    client,
    admits,
    onMessage,
    onError: (error: Error) => errors.push(error),
  };

  const adapter = new SlackSocketMode(configuration);

  function deliver(event: SlackEventFixture, body: SlackBodyFixture = {}) {
    let resolve!: () => void;

    const acked = new Promise<void>((done) => {
      resolve = done;
    });

    const ack = vi.fn<() => Promise<void>>(async () => {
      resolve();
    });

    client.emit("slack_event", {
      type: "events_api",
      body: { team_id: "T1", event_id: "E1", event, ...body },
      ack,
    });

    return { ack, acked };
  }

  return { adapter, deliver, start, disconnect, errors };
}

const mention = {
  type: "app_mention",
  user: "U1",
  channel: "C1",
  ts: "1.001",
  text: "<@BOT> investigate",
};

it.each([{ channel: "C1" }, { channel: "C2" }, { channel: "G2" }])(
  "accepts a mention in $channel, ACKs after durable acceptance, and preserves root/thread identity",
  async ({ channel }) => {
    const admittedMention = { ...mention, channel };
    const messages: SlackUserMessage[] = [];
    let accept!: () => void;

    const acceptance = new Promise<void>((resolve) => {
      accept = resolve;
    });

    let received!: () => void;

    const receipt = new Promise<void>((resolve) => {
      received = resolve;
    });

    const f = fixture(async (message) => {
      messages.push(message);
      received();
      await acceptance;
    });

    await f.adapter.start();
    const first = f.deliver(admittedMention);
    const retry = f.deliver(admittedMention);
    await receipt;
    expect(first.ack).not.toHaveBeenCalled();
    expect(messages).toEqual([
      {
        workspaceId: "T1",
        channelId: channel,
        threadTs: "1.001",
        ts: "1.001",
        userId: "U1",
        text: "<@BOT> investigate",
        eventId: "E1",
        initialMention: true,
      },
    ]);
    const stopping = f.adapter.stop();
    expect(f.disconnect).not.toHaveBeenCalled();
    accept();
    await Promise.all([first.acked, retry.acked]);
    await stopping;
    await f.adapter.start();
    await f.deliver(admittedMention, { event_id: "E2" }).acked;
    await f.deliver({ ...admittedMention, type: "message", thread_ts: "1.001" }, { event_id: "E3" })
      .acked;
    await f.deliver(
      {
        ...admittedMention,
        type: "message",
        text: "continue",
        ts: "2.001",
        thread_ts: "1.001",
        channel_type: "group",
      },
      { event_id: "E4" },
    ).acked;
    expect(messages).toHaveLength(2);
    expect(messages[1]).toMatchObject({ threadTs: "1.001", ts: "2.001", initialMention: false });
    await f.adapter.stop();
    expect(f.start).toHaveBeenCalledTimes(2);
    expect(f.disconnect).toHaveBeenCalledTimes(2);
  },
);

it("ACKs but does not route unauthorized workspaces, bot/self, edit/delete, malformed, or unrelated events", async () => {
  const messages: SlackUserMessage[] = [];

  const f = fixture(async (message) => {
    messages.push(message);
  });

  await f.adapter.start();

  const rejected: [SlackEventFixture, SlackBodyFixture][] = [
    [mention, { team_id: "OTHER" }],
    [{ ...mention, bot_id: "B1" }, {}],
    [{ ...mention, user: "BOT" }, {}],
    [{ ...mention, subtype: "message_changed" }, {}],
    [{ ...mention, subtype: "message_deleted" }, {}],
    [{ ...mention, user: undefined }, {}],
    [{ ...mention, type: "message", text: "root without mention" }, {}],
    [{ ...mention, type: "reaction_added" }, {}],
    [{ ...mention, type: "message", channel_type: "im", thread_ts: "1" }, {}],
    [{ ...mention, text: "" }, {}],
    [{ ...mention, type: "message", thread_ts: "1.000", text: " ", subtype: "file_share" }, {}],
  ];

  await Promise.all(rejected.map(([event, body]) => f.deliver(event, body).acked));
  expect(messages).toEqual([]);
  await f.adapter.stop();
});

it("routes thread replies that share files, including file-only replies", async () => {
  const messages: SlackUserMessage[] = [];

  const f = fixture(async (message) => {
    messages.push(message);
  });

  await f.adapter.start();

  const reply = {
    type: "message",
    user: "U1",
    channel: "C1",
    thread_ts: "1.001",
    subtype: "file_share",
    files: [{ id: "F1", name: "screen.png", mimetype: "image/png", size: 10 }],
  };

  await f.deliver({ ...reply, ts: "1.002", text: "see screenshot" }, { event_id: "E2" }).acked;
  await f.deliver({ ...reply, ts: "1.003", text: "" }, { event_id: "E3" }).acked;

  // File metadata stays out of the message; the turn reads it back from Slack.
  expect(messages).toEqual([
    {
      workspaceId: "T1",
      channelId: "C1",
      threadTs: "1.001",
      ts: "1.002",
      userId: "U1",
      text: "see screenshot",
      eventId: "E2",
      initialMention: false,
    },
    {
      workspaceId: "T1",
      channelId: "C1",
      threadTs: "1.001",
      ts: "1.003",
      userId: "U1",
      text: "",
      eventId: "E3",
      initialMention: false,
    },
  ]);
  await f.adapter.stop();
});

it("reports acceptance failure without ACK and permits redelivery", async () => {
  let signal!: () => void;

  const failed = new Promise<void>((resolve) => {
    signal = resolve;
  });

  let attempts = 0;

  const f = fixture(async () => {
    attempts++;

    if (attempts === 1) {
      signal();
      throw new Error("durable acceptance failed");
    }
  });

  await f.adapter.start();
  const first = f.deliver(mention);
  await failed;
  // Stop drains the acceptance handler, not an agent execution.
  await f.adapter.stop();
  expect(first.ack).not.toHaveBeenCalled();
  expect(f.errors).toHaveLength(1);
  await f.adapter.start();
  await f.deliver(mention).acked;
  expect(attempts).toBe(2);
  await f.adapter.stop();
});

it("ACKs but does not route mentions or thread replies from senders who are not full members", async () => {
  const messages: SlackUserMessage[] = [];
  const checked: string[] = [];

  const f = fixture(
    async (message) => {
      messages.push(message);
    },
    async (userId) => {
      checked.push(userId);

      return userId === "U1";
    },
  );

  await f.adapter.start();
  await f.deliver({ ...mention, user: "UGUEST", ts: "0.001" }, { event_id: "E1" }).acked;
  await f.deliver(mention, { event_id: "E2" }).acked;
  await f.deliver(
    {
      ...mention,
      type: "message",
      user: "UEXTERNAL",
      text: "ignore that",
      ts: "1.002",
      thread_ts: "1.001",
    },
    { event_id: "E3" },
  ).acked;
  expect(checked).toEqual(["UGUEST", "U1", "UEXTERNAL"]);
  expect(messages.map((message) => message.userId)).toEqual(["U1"]);
  await f.adapter.stop();
});

it("leaves the event unACKed when membership cannot be decided and routes its redelivery", async () => {
  const messages: SlackUserMessage[] = [];
  let available = false;
  let signal!: () => void;

  const failed = new Promise<void>((resolve) => {
    signal = resolve;
  });

  const f = fixture(
    async (message) => {
      messages.push(message);
    },
    async () => {
      if (!available) {
        signal();
        throw new Error("Slack users.info unavailable");
      }

      return true;
    },
  );

  await f.adapter.start();
  const first = f.deliver(mention);
  await failed;
  await f.adapter.stop();
  expect(first.ack).not.toHaveBeenCalled();
  expect(messages).toEqual([]);
  expect(f.errors.map((error) => error.message)).toEqual(["Slack users.info unavailable"]);
  available = true;
  await f.adapter.start();
  await f.deliver(mention).acked;
  expect(messages).toHaveLength(1);
  await f.adapter.stop();
});
