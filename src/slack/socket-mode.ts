import { SocketModeClient } from "@slack/socket-mode";
import * as v from "valibot";
import type { SlackUserMessage } from "./slack-client.ts";

export interface SlackSocketModeOptions {
  appToken: string;
  botUserId: string;
  workspaceIds: readonly string[];
  /** Whether the sender may drive Factory; throws when that cannot be decided. */
  admits(userId: string): Promise<boolean>;
  /** Resolves after durable acceptance, not after the agent finishes its turn. */
  onMessage(message: SlackUserMessage): Promise<void>;
  onError(error: Error): void;
  /** A coordinator may supply an SDK client with custom networking options. */
  client?: SocketModeClient;
}

interface SlackEnvelope {
  type: string;
  body: unknown;
  ack(): Promise<void>;
}

const DEDUP_LIMIT = 10_000;

const ID_SCHEMA = v.pipe(v.string(), v.nonEmpty());

const BODY_SCHEMA = v.object({
  team_id: ID_SCHEMA,
  event_id: ID_SCHEMA,
  event: v.object({
    type: v.picklist(["app_mention", "message"]),
    channel: ID_SCHEMA,
    ts: ID_SCHEMA,
    user: ID_SCHEMA,
    // A message carrying only files has empty text. The turn reads the files
    // from Slack by this message's timestamp; event file metadata is not trusted.
    text: v.optional(v.string(), ""),
    thread_ts: v.optional(ID_SCHEMA),
    channel_type: v.optional(v.picklist(["channel", "group"])),
    bot_id: v.optional(v.string()),
    subtype: v.optional(v.string()),
    files: v.optional(v.array(v.unknown()), []),
  }),
});

/** Transport dedup is bounded and process-local; the router owns durable idempotency. */
export class SlackSocketMode {
  private readonly options: SlackSocketModeOptions;
  private readonly client: SocketModeClient;
  private readonly accepted = new Set<string>();
  private readonly accepting = new Map<string, Promise<void>>();
  private readonly handlers = new Set<Promise<void>>();
  private running = false;

  constructor(options: SlackSocketModeOptions) {
    this.options = options;
    this.client = options.client ?? new SocketModeClient({ appToken: options.appToken });
  }

  async start(): Promise<void> {
    if (this.running) {
      return;
    }

    this.running = true;
    this.client.on("slack_event", this.onEnvelope);
    this.client.on("error", this.onError);

    try {
      await this.client.start();
    } catch (error) {
      await this.stop();
      throw error;
    }
  }

  async stop(): Promise<void> {
    if (!this.running) {
      return;
    }

    this.running = false;
    this.client.off("slack_event", this.onEnvelope);

    // Keep the error listener during disconnect.
    try {
      await Promise.all(this.handlers);
      await this.client.disconnect();
    } finally {
      this.client.off("error", this.onError);
    }
  }

  private readonly onError = (error: Error): void => {
    this.options.onError(error);
  };

  private readonly onEnvelope = (envelope: SlackEnvelope): void => {
    const handler = this.receive(envelope).catch((error) => {
      this.onError(error instanceof Error ? error : new Error(String(error)));
    });

    this.handlers.add(handler);
    void handler.then(() => this.handlers.delete(handler));
  };

  private async receive(envelope: SlackEnvelope): Promise<void> {
    const message = this.normalize(envelope);

    if (!message) {
      await envelope.ack();

      return;
    }

    const key = JSON.stringify([message.workspaceId, message.channelId, message.ts]);

    if (!this.accepted.has(key)) {
      let pending = this.accepting.get(key);

      if (!pending) {
        pending = this.accept(message);
        this.accepting.set(key, pending);
      }

      try {
        await pending;
        this.accepted.add(key);

        if (this.accepted.size > DEDUP_LIMIT) {
          const oldest = this.accepted.values().next().value;

          if (oldest !== undefined) {
            this.accepted.delete(oldest);
          }
        }
      } finally {
        this.accepting.delete(key);
      }
    }

    // Failures above intentionally leave the envelope unACKed for Slack redelivery.
    await envelope.ack();
  }

  // A failed membership lookup rejects, leaving the envelope unACKed for redelivery.
  private async accept(message: SlackUserMessage): Promise<void> {
    if (await this.options.admits(message.userId)) {
      await this.options.onMessage(message);
    }
  }

  private normalize(envelope: SlackEnvelope): SlackUserMessage | undefined {
    const parsed = v.safeParse(BODY_SCHEMA, envelope.body);

    if (envelope.type !== "events_api" || !parsed.success) {
      return undefined;
    }

    const body = parsed.output;
    const event = body.event;
    const workspaceId = body.team_id;
    const channelId = event.channel;
    const { ts, user: userId, text } = event;

    if (
      !this.options.workspaceIds.includes(workspaceId) ||
      event.bot_id ||
      userId === this.options.botUserId ||
      (event.subtype !== undefined && event.subtype !== "file_share")
    ) {
      return undefined;
    }

    if (!text.trim() && event.files.length === 0) {
      return undefined;
    }

    const initialMention = event.type === "app_mention";

    if (!initialMention) {
      if (!event.thread_ts) {
        return undefined;
      }

      // app_mention owns mentions regardless of subscription delivery order.
      if (text.includes(`<@${this.options.botUserId}>`)) {
        return undefined;
      }
    }

    return {
      workspaceId,
      channelId,
      threadTs: event.thread_ts ?? ts,
      ts,
      userId,
      text,
      eventId: body.event_id,
      initialMention,
    };
  }
}
