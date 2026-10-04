import type { AgentTextReply, AgentTextTurn } from "../worker/agent-turn-runner.ts";

interface TurnMessage {
  readonly ts: string;
  readonly userId: string;
  readonly text: string;
}

interface TurnExecution {
  readonly agentName: string;
  readonly sessionRef: string | null;
  readonly sourceRef?: string;
  readonly messages: readonly TurnMessage[];
}

/** Slack owns message batching/attribution, not individual agents' execution. */
export class SlackTurnExecutor {
  private readonly options: {
    readonly agents: { executeTurn(turn: AgentTextTurn): Promise<AgentTextReply> };
  };

  constructor(options: SlackTurnExecutor["options"]) {
    this.options = options;
  }

  executeTurn(turn: TurnExecution): Promise<AgentTextReply> {
    if (turn.messages.length === 0) {
      throw new Error("Slack turn requires user messages");
    }

    return this.options.agents.executeTurn({
      agentName: turn.agentName,
      sessionRef: turn.sessionRef,
      sourceRef: turn.sourceRef,
      message: turn.messages
        .map((message) => `[${message.userId} @ ${message.ts}]\n${message.text}`)
        .join("\n\n"),
    });
  }
}
