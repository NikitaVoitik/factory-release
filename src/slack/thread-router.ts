import {
  type SlackThreadStore,
  type SlackThreadBinding,
  type SlackTurnClaim,
  type SlackUserMessage,
} from "./thread-store.ts";

export interface ExecuteTurnInput {
  agentName: string;
  sessionRef: string | null;
  sourceRef: string;
  messages: SlackUserMessage[];
}

export interface SlackThreadIssue {
  binding: SlackThreadBinding;
  message: string;
}

export interface SlackThreadRouterOptions {
  store: SlackThreadStore;
  selectAgent(initialText: string): Promise<string>;
  // Resolve only once the existing conversation/QA owner has saved its result.
  executeTurn(input: ExecuteTurnInput): Promise<{ sessionRef: string; reply: string }>;
  postReply(input: { channelId: string; threadTs: string; text: string }): Promise<void>;
  /** Informational only: the transport handles progress errors without throwing. */
  showProgress?(input: {
    channelId: string;
    threadTs: string;
    agentName: string | null;
  }): Promise<void>;
  onIssue?(issue: SlackThreadIssue): void;
}

export class SlackThreadRouter {
  private running = false;
  private readonly jobs = new Map<string, Promise<void>>();
  private readonly reported = new Set<string>();
  private readonly options: SlackThreadRouterOptions;

  constructor(options: SlackThreadRouterOptions) {
    this.options = options;
  }

  accept(message: SlackUserMessage): "accepted" | "duplicate" | "staged" {
    const result = this.options.store.admit(message);

    if (this.running) {
      this.pump();
    }

    return result;
  }

  start(): void {
    this.running = true;
    this.pump();
  }

  // In-flight work is not cancellable: stop prevents subsequent turns; drain
  // lets the owner await saved completion before closing the database.
  stop(): void {
    this.running = false;
  }

  async drain(): Promise<void> {
    while (this.jobs.size > 0) {
      // Completion can schedule the next pending batch; await each changing job set.
      // oxlint-disable-next-line no-await-in-loop
      await Promise.all(this.jobs.values());
    }

    const issues = this.options.store.list().flatMap((binding) => {
      const message = this.issueMessage(binding);

      return message ? [new Error(message)] : [];
    });

    if (issues.length) {
      throw new AggregateError(issues, issues.map((issue) => issue.message).join("; "));
    }
  }

  private pump(): void {
    for (const binding of this.options.store.list()) {
      if (this.jobs.has(binding.id)) {
        continue;
      }

      if (binding.state !== "idle") {
        this.report(binding);
        continue;
      }

      const claim = this.options.store.claim(binding);

      if (!claim) {
        continue;
      }

      // Install the local job before invoking any injected callback.
      const job = Promise.resolve()
        .then(() => this.run(claim))
        .finally(() => {
          this.jobs.delete(binding.id);

          if (this.running) {
            this.pump();
          }
        });

      this.jobs.set(binding.id, job);
    }
  }

  private async run(claim: SlackTurnClaim): Promise<void> {
    try {
      let agentName = claim.binding.agentName;

      await this.options.showProgress?.({
        channelId: claim.binding.channelId,
        threadTs: claim.binding.threadTs,
        agentName,
      });

      if (agentName === null) {
        agentName = await this.options.selectAgent(claim.binding.initialText);
        this.options.store.selected(claim, agentName);
        await this.options.showProgress?.({
          channelId: claim.binding.channelId,
          threadTs: claim.binding.threadTs,
          agentName,
        });
      }

      const result = await this.options.executeTurn({
        agentName,
        sessionRef: claim.binding.sessionRef,
        sourceRef: claim.binding.id,
        messages: claim.messages,
      });

      this.options.store.saved(claim, result.sessionRef);
      await this.options.postReply({
        channelId: claim.binding.channelId,
        threadTs: claim.binding.threadTs,
        text: result.reply,
      });
      this.options.store.posted(claim);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.options.store.block(claim, message);
      const binding = this.options.store.get(claim.binding);

      if (binding) {
        this.report(binding);
      }
    }
  }

  private issueMessage(binding: SlackThreadBinding): string | undefined {
    if (binding.state === "blocked") {
      return `Slack thread ${binding.id} blocked: ${binding.issue}`;
    }

    if (binding.state !== "idle") {
      return `Slack thread ${binding.id} uncertain ${binding.state} turn; manual reconciliation required`;
    }

    return undefined;
  }

  private report(binding: SlackThreadBinding): void {
    const message = this.issueMessage(binding);

    if (!message || this.reported.has(binding.id)) {
      return;
    }

    this.reported.add(binding.id);
    this.options.onIssue?.({ binding, message });
  }
}
