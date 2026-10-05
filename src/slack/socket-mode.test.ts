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
}

interface SlackBodyFixture {
  team_id?: string;
  event_id?: string;
}

function fixture(
  onMessage: (message: SlackUserMessage) => Promise<void>,
  channelIds: readonly string[] = ["C1"],
) {
  const client = new SocketModeClient({ appToken: "synthetic", autoReconnectEnabled: false });
  const start = vi.spyOn(client, "start").mockResolvedValue({ ok: true });
  const disconnect = vi.spyOn(client, "disconnect").mockResolvedValue();
  const errors: Error[] = [];

  const adapter = new SlackSocketMode({
    appToken: "synthetic",
    botUserId: "BOT",
    workspaceIds: ["T1"],
    channelIds,
    client,
    onMessage,
    onError: (error) => errors.push(error),
  });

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

it.each([
  { channelIds: ["C1"], channel: "C1" },
  { channelIds: ["*"], channel: "G2" },
  { channelIds: ["C1", "*"], channel: "G2" },
])(
  "accepts a mention once with $channelIds, ACKs after durable acceptance, and preserves root/thread identity",
  async ({ channelIds, channel }) => {
    const admittedMention = { ...mention, channel };
    const messages: SlackUserMessage[] = [];
    let accept!: () => void;

    const acceptance = new Promise<void>((resolve) => {
      accept = resolve;
    });

    const f = fixture(async (message) => {
      messages.push(message);
      await acceptance;
    }, channelIds);

    await f.adapter.start();
    const first = f.deliver(admittedMention);
    const retry = f.deliver(admittedMention);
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

it.each([
  { channelIds: ["C1"] },
  { channelIds: ["*"] },
  { channelIds: ["C1", "*"] },
  { channelIds: [] },
])(
  "ACKs but does not route unauthorized, bot/self, edit/delete, malformed, or unrelated events with $channelIds",
  async ({ channelIds }) => {
    const messages: SlackUserMessage[] = [];

    const f = fixture(async (message) => {
      messages.push(message);
    }, channelIds);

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
    ];

    if (!channelIds.includes("*")) {
      rejected.push([{ ...mention, channel: "OTHER" }, {}]);
    }

    if (channelIds.length === 0) {
      rejected.push([mention, {}]);
    }

    await Promise.all(rejected.map(([event, body]) => f.deliver(event, body).acked));

    expect(messages).toEqual([]);
    await f.adapter.stop();
  },
);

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
