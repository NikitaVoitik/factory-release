import type { SlackClient, SlackReply } from "./slack-client.ts";

export class SlackTurnStatus {
  private readonly client: SlackClient;
  private readonly onError?: (error: Error) => void;
  // Null fences a failed/uncertain post until this turn finishes. Remember
  // in-flight posts too, so overlapping progress calls cannot post twice.
  private readonly pending = new Map<string, Promise<string | null>>();

  constructor(options: { client: SlackClient; onError?: (error: Error) => void }) {
    this.client = options.client;
    this.onError = options.onError;
  }

  async showProgress(progress: {
    channelId: string;
    threadTs: string;
    agentName: string | null;
    waiting?: boolean;
  }): Promise<void> {
    const key = JSON.stringify([progress.channelId, progress.threadTs]);

    const text =
      progress.agentName === null
        ? "⏳ Choosing an agent…"
        : progress.waiting
          ? `⏳ **${progress.agentName}** is waiting for the QA slot: another QA run is in progress. This turn starts when it finishes.`
          : `⏳ **${progress.agentName}** is working…`;

    const existing = this.pending.get(key);

    try {
      if (existing) {
        const ts = await existing;

        if (ts === null) {
          return;
        }

        try {
          await this.client.updateMessage({
            channelId: progress.channelId,
            ts,
            text,
          });
        } catch (error) {
          // A late/uncertain progress update must not target the final answer.
          // Use a separate message for final delivery after an update failure.
          if (this.pending.get(key) === existing) {
            this.pending.set(key, Promise.resolve(null));
          }

          throw error;
        }
      } else {
        // Slack delivery, not Window.postMessage.
        // oxlint-disable-next-line unicorn/require-post-message-target-origin
        const posted = this.client.postMessage({ ...progress, text });
        this.pending.set(
          key,
          posted.catch(() => null),
        );
        await posted;
      }
    } catch (error) {
      // Progress and its reporting are informational, never a turn failure.
      try {
        this.onError?.(error instanceof Error ? error : new Error(String(error)));
      } catch {
        // A failing observer must not prevent the actual reply.
      }
    }
  }

  async postReply(reply: SlackReply): Promise<void> {
    const key = JSON.stringify([reply.channelId, reply.threadTs]);
    const placeholder = this.pending.get(key);
    // Consume before attempting delivery: a failure notice must not replay an
    // uncertain final update or overwrite an answer Slack may have accepted.
    this.pending.delete(key);

    if (!placeholder) {
      await this.client.postReply(reply);

      return;
    }

    const ts = await placeholder;

    if (ts === null) {
      // The informational POST failed before we knew a placeholder's identity.
      await this.client.postReply(reply);

      return;
    }

    await this.client.updateMessage({ channelId: reply.channelId, ts, text: reply.text });
  }
}
