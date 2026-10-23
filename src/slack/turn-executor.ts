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
  type SlackFileRef,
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
  readonly messages: readonly TurnMessage[];
}

interface SlackFiles {
  threadFiles(
    channelId: string,
    threadTs: string,
    timestamps: readonly string[],
  ): Promise<Map<string, SlackFileRef[]>>;
  downloadFile(fileId: string): Promise<SlackDownloadedFile>;
}

/** Slack owns message batching/attribution, not individual agents' execution. */
export class SlackTurnExecutor {
  private readonly options: {
    readonly agents: { executeTurn(turn: AgentTextTurn): Promise<AgentTextReply> };
    readonly files?: SlackFiles;
    readonly onError?: (error: Error) => void;
  };

  constructor(options: SlackTurnExecutor["options"]) {
    this.options = options;
  }

  async executeTurn(turn: TurnExecution): Promise<AgentTextReply> {
    if (turn.messages.length === 0) {
      throw new Error("Slack turn requires user messages");
    }

    const attachments = await this.attachments(turn.messages);

    const agentTurn: AgentTextTurn = {
      agentName: turn.agentName,
      sessionRef: turn.sessionRef,
      sourceRef: turn.sourceRef,
      message: turn.messages
        .map((message) =>
          [
            `[${message.userId} @ ${message.ts}]`,
            ...(message.text ? [message.text] : []),
            ...(attachments.notes.get(message.ts) ?? []),
          ].join("\n"),
        )
        .join("\n\n"),
      images: attachments.images.length > 0 ? attachments.images : undefined,
    };

    return this.options.agents.executeTurn(agentTurn);
  }

  /**
   * Images within the per-turn bounds are downloaded and checked by their bytes.
   * Every other attachment is named in the text so the agent can tell the user.
   */
  private async attachments(messages: readonly TurnMessage[]) {
    const notes = new Map<string, string[]>();
    const images: TurnImage[] = [];
    const first = messages[0];

    if (!this.options.files || !first?.channelId || !first.threadTs) {
      return { notes, images };
    }

    let files: Map<string, SlackFileRef[]>;

    try {
      files = await this.options.files.threadFiles(
        first.channelId,
        first.threadTs,
        messages.map((message) => message.ts),
      );
    } catch (error) {
      // The thread may have no files at all; never block the turn on this read.
      this.options.onError?.(
        new Error(
          `Slack thread files could not be read: ${error instanceof Error ? error.message : String(error)}`,
        ),
      );

      return { notes, images };
    }

    let total = 0;

    for (const message of messages) {
      const lines: string[] = [];

      for (const file of files.get(message.ts) ?? []) {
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
          bytes = (await this.options.files.downloadFile(file.fileId)).bytes;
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
        notes.set(message.ts, lines);
      }
    }

    return { notes, images };
  }
}
