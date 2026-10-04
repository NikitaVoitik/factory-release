import { WebClient } from "@slack/web-api";
import * as v from "valibot";

export interface SlackUserMessage {
  workspaceId: string;
  channelId: string;
  threadTs: string;
  ts: string;
  userId: string;
  text: string;
  eventId: string;
  initialMention: boolean;
}

export interface SlackReply {
  channelId: string;
  threadTs: string;
  text: string;
}

export interface SlackClientOptions {
  botToken: string;
  /** Override for a Slack-compatible endpoint (including local transport tests). */
  apiUrl?: string;
}

export class SlackClient {
  private readonly client: WebClient;

  constructor(options: SlackClientOptions) {
    this.client = new WebClient(options.botToken, {
      slackApiUrl: options.apiUrl,
      // Posting is not idempotent: never retry a reply whose result is unknown.
      retryConfig: { retries: 0 },
      rejectRateLimitedCalls: true,
      // Abort stalled requests, including informational status updates.
      timeout: 5_000,
    });
  }

  async getIdentity(): Promise<{ botUserId: string; workspaceId: string }> {
    const identity = await this.client.auth.test();

    if (!identity.user_id || !identity.team_id) {
      throw new Error("Slack auth.test returned no bot user or workspace identity");
    }

    return { botUserId: identity.user_id, workspaceId: identity.team_id };
  }

  async postReply(reply: SlackReply): Promise<void> {
    // Slack message delivery, not Window.postMessage.
    // oxlint-disable-next-line unicorn/require-post-message-target-origin
    await this.postMessage(reply);
  }

  async postMessage(reply: SlackReply): Promise<string> {
    // Slack's API method, not the browser Window.postMessage API.
    /* oxlint-disable unicorn/require-post-message-target-origin */
    const message = await this.client.chat.postMessage({
      channel: reply.channelId,
      thread_ts: reply.threadTs,
      markdown_text: reply.text,
      unfurl_links: false,
      unfurl_media: false,
    });
    /* oxlint-enable unicorn/require-post-message-target-origin */

    const timestamp = v.safeParse(v.pipe(v.string(), v.regex(/^\d+\.\d+$/)), message.ts);

    if (!timestamp.success) {
      throw new Error("Slack chat.postMessage returned no valid message timestamp");
    }

    return timestamp.output;
  }

  async updateMessage(message: { channelId: string; ts: string; text: string }): Promise<void> {
    await this.client.chat.update({
      channel: message.channelId,
      ts: message.ts,
      markdown_text: message.text,
    });
  }
}
