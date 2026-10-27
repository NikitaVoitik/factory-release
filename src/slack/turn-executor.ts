import { IMAGE_MIME_TYPES, imageMimeType } from "../image-types.ts";
import {
  CLOUD_TURN_IMAGE_BYTES,
  CLOUD_TURN_IMAGE_COUNT,
  CLOUD_TURN_IMAGES_BYTES,
} from "../payload-limits.ts";
import type { AgentTextReply, AgentTextTurn, TurnImage } from "../worker/agent-turn-runner.ts";
import {
  SlackFileTransportError,
  type SlackDownloadedFile,
  type SlackThreadMessage,
} from "./slack-client.ts";

interface TurnMessage {
  readonly ts: string;
  readonly userId: string;
  readonly text: string;
  readonly channelId?: string;
  readonly threadTs?: string;
}

interface TurnExecution {
  readonly agentName: string;
  readonly sessionRef: string | null;
  readonly sourceRef?: string;
  /** The thread boundary the agent's saved session already covers; null before its first turn. */
  readonly seenTs?: string | null;
  readonly messages: readonly TurnMessage[];
}

interface SlackThread {
  thread(channelId: string, threadTs: string): Promise<SlackThreadMessage[]>;
  downloadFile(fileId: string): Promise<SlackDownloadedFile>;
}

interface Entry {
  readonly ts: string;
  readonly userId: string;
  readonly text: string;
  readonly files: SlackThreadMessage["files"];
}

// Slack timestamps are exact decimal strings; compare them without floating point.
function compareTs(left: string, right: string): number {
  const a = BigInt(left.replace(".", ""));
  const b = BigInt(right.replace(".", ""));

  return a < b ? -1 : a > b ? 1 : 0;
}

function render(entries: readonly Entry[], notes: ReadonlyMap<string, string[]>): string {
  return entries
    .toSorted((a, b) => compareTs(a.ts, b.ts))
    .map((entry) =>
      [
        `[${entry.userId} @ ${entry.ts}]`,
        ...(entry.text ? [entry.text] : []),
        ...(notes.get(entry.ts) ?? []),
      ].join("\n"),
    )
    .join("\n\n");
}

/** Slack owns message batching/attribution, not individual agents' execution. */
export class SlackTurnExecutor {
  private readonly options: {
    readonly agents: { executeTurn(turn: AgentTextTurn): Promise<AgentTextReply> };
    readonly slack?: SlackThread;
    /** Whether a thread author may reach the agent; throws when that cannot be decided. */
    readonly admits?: (userId: string) => Promise<boolean>;
    readonly onError?: (error: Error) => void;
  };

  constructor(options: SlackTurnExecutor["options"]) {
    this.options = options;
  }

  async executeTurn(turn: TurnExecution): Promise<AgentTextReply> {
    if (turn.messages.length === 0) {
      throw new Error("Slack turn requires user messages");
    }

    const thread = await this.thread(turn);
    // The turn's own images take the per-turn budget before earlier thread images.
    const attachments = await this.attachments([...thread.turn, ...thread.context]);

    const agentTurn: AgentTextTurn = {
      agentName: turn.agentName,
      sessionRef: turn.sessionRef,
      sourceRef: turn.sourceRef,
      message: render([...thread.context, ...thread.turn], attachments.notes),
      images: attachments.images.length > 0 ? attachments.images : undefined,
    };

    return this.options.agents.executeTurn(agentTurn);
  }

  /** The text the agent would be shown for this turn, without downloading attachments. */
  async transcript(turn: Pick<TurnExecution, "seenTs" | "messages">): Promise<string> {
    const thread = await this.thread(turn);

    return render([...thread.context, ...thread.turn], new Map());
  }

  /**
   * The turn's messages, plus every thread message the agent has not seen up to
   * the latest of them: the root and replies that never arrived as events, such
   * as messages written before Factory was mentioned. Later messages belong to
   * the next turn. Only full members' messages reach the agent.
   */
  private async thread(
    turn: Pick<TurnExecution, "seenTs" | "messages">,
  ): Promise<{ turn: Entry[]; context: Entry[] }> {
    const first = turn.messages[0];

    const delivered = (files: ReadonlyMap<string, Entry["files"]>) =>
      turn.messages.map(({ ts, userId, text }) => ({
        ts,
        userId,
        text,
        files: files.get(ts) ?? [],
      }));

    if (!this.options.slack || !first?.channelId || !first.threadTs) {
      return { turn: delivered(new Map()), context: [] };
    }

    let messages: SlackThreadMessage[];

    try {
      messages = await this.options.slack.thread(first.channelId, first.threadTs);
    } catch (error) {
      // Never block the turn on this read; the agent still gets the delivered messages.
      this.options.onError?.(
        new Error(
          `Slack thread could not be read: ${error instanceof Error ? error.message : String(error)}`,
        ),
      );

      return { turn: delivered(new Map()), context: [] };
    }

    const own = new Set(turn.messages.map(({ ts }) => ts));
    const latest = [...own].toSorted(compareTs).at(-1) ?? first.ts;
    const context: Entry[] = [];

    for (const { ts, userId, text, files } of messages) {
      if (
        userId === null ||
        own.has(ts) ||
        compareTs(ts, latest) > 0 ||
        (turn.seenTs && compareTs(ts, turn.seenTs) <= 0)
      ) {
        continue;
      }

      let admitted = false;

      try {
        // eslint-disable-next-line no-await-in-loop -- membership decisions are cached per user
        admitted = (await this.options.admits?.(userId)) ?? false;
      } catch (error) {
        this.options.onError?.(
          new Error(
            `Slack thread message ${ts} left out: ${error instanceof Error ? error.message : String(error)}`,
          ),
        );
      }

      if (admitted) {
        context.push({ ts, userId, text, files });
      }
    }

    return {
      turn: delivered(new Map(messages.map(({ ts, files }) => [ts, files]))),
      context,
    };
  }

  /**
   * Images within the per-turn bounds are downloaded and checked by their bytes.
   * Every other attachment is named in the text so the agent can tell the user.
   */
  private async attachments(entries: readonly Entry[]) {
    const notes = new Map<string, string[]>();
    const images: TurnImage[] = [];
    const slack = this.options.slack;

    if (!slack) {
      return { notes, images };
    }

    let total = 0;

    for (const entry of entries) {
      const lines: string[] = [];

      for (const file of entry.files) {
        const name = JSON.stringify(file.filename);

        if (!file.mimeType || !IMAGE_MIME_TYPES.includes(file.mimeType)) {
          lines.push(`[attached file ${name} not delivered: only images are supported]`);
          continue;
        }

        if (
          images.length >= CLOUD_TURN_IMAGE_COUNT ||
          (file.size !== null &&
            (file.size > CLOUD_TURN_IMAGE_BYTES || total + file.size > CLOUD_TURN_IMAGES_BYTES))
        ) {
          lines.push(`[attached image ${name} not delivered: over the per-turn image limit]`);
          continue;
        }

        let bytes: Buffer;

        try {
          // eslint-disable-next-line no-await-in-loop -- bounded, sequential downloads
          bytes = (await slack.downloadFile(file.fileId)).bytes;
        } catch (error) {
          lines.push(
            error instanceof SlackFileTransportError && error.requiredScope
              ? `[attached image ${name} not delivered: the Slack app lacks ${error.requiredScope}]`
              : `[attached image ${name} not delivered: download failed]`,
          );
          continue;
        }

        if (
          !imageMimeType(bytes) ||
          bytes.length > CLOUD_TURN_IMAGE_BYTES ||
          total + bytes.length > CLOUD_TURN_IMAGES_BYTES
        ) {
          lines.push(`[attached image ${name} not delivered: not a supported image within limits]`);
          continue;
        }

        total += bytes.length;
        images.push({ name: file.filename, bytes });
        lines.push(`[attached image ${images.length}: ${name}]`);
      }

      if (lines.length > 0) {
        notes.set(entry.ts, lines);
      }
    }

    return { notes, images };
  }
}
