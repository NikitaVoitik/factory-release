import { TurnDeferredError } from "../worker/agent-turn-runner.ts";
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
  /** The thread boundary the agent's saved session already covers; null before its first turn. */
  seenTs: string | null;
  messages: SlackUserMessage[];
}

export interface SelectAgentInput {
  /** The first turn's messages, oldest first: the mention and any staged replies. */
  messages: SlackUserMessage[];
}

export interface SlackThreadIssue {
  binding: SlackThreadBinding;
  message: string;
}

export interface SlackThreadRouterOptions {
  store: SlackThreadStore;
  selectAgent(input: SelectAgentInput): Promise<string>;
  // Resolve only once the existing conversation/QA owner has saved its result.
  executeTurn(input: ExecuteTurnInput): Promise<{ sessionRef: string; reply: string }>;
  postReply(input: { channelId: string; threadTs: string; text: string }): Promise<void>;
  /** Informational only: the transport handles progress errors without throwing. */
  showProgress?(input: {
    channelId: string;
    threadTs: string;
    agentName: string | null;
    /** The agent's backend deferred the turn; it resumes when the backend admits it. */
    waiting?: boolean;
  }): Promise<void>;
  /**
   * Whether a waiting turn may resume now. Its owner (the QA slot) decides, so a
   * refused turn stays parked without rereading Slack or touching its status.
   */
  resumable?(binding: SlackThreadBinding): boolean;
  /** Operational observations, including unresolved state rediscovered at startup. */
  onIssue?(issue: SlackThreadIssue): void;
  /** A newly blocked owned turn, not an unchanged failure found during a scan. */
  onBlocked?(issue: SlackThreadIssue): void;
}

export class SlackThreadRouter {
  private running = false;
  private readonly jobs = new Map<string, Promise<void>>();
  private readonly reported = new Map<string, string>();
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

  /** Something a waiting turn depends on changed, such as the QA slot freeing. */
  wake(): void {
    if (this.running) {
      this.pump();
    }
  }

  /**
   * This router's turns in the QA slot's line, oldest first: waiting turns while
   * it runs, and turns it resumed until QA admits them. A stopped router holds no
   * place, and a turn left executing by an earlier process is not resumed here.
   */
  qaLine(): { sourceRef: string; since: string }[] {
    return this.options.store
      .line()
      .filter(({ sourceRef, state }) =>
        state === "waiting" ? this.running : this.jobs.has(sourceRef),
      )
      .map(({ sourceRef, since }) => ({ sourceRef, since }));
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

      if (binding.state === "waiting") {
        if (!(this.options.resumable?.(binding) ?? true)) {
          continue;
        }
      } else if (binding.state !== "idle") {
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
    let agentName = claim.binding.agentName;

    try {
      await this.options.showProgress?.({
        channelId: claim.binding.channelId,
        threadTs: claim.binding.threadTs,
        agentName,
      });

      if (agentName === null) {
        agentName = await this.options.selectAgent({ messages: claim.messages });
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
        seenTs: claim.binding.incorporatedTs,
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
      // Nothing ran: keep the input and wait for the backend instead of blocking.
      if (error instanceof TurnDeferredError && agentName !== null) {
        this.options.store.wait(claim, new Date().toISOString());
        await this.options.showProgress?.({
          channelId: claim.binding.channelId,
          threadTs: claim.binding.threadTs,
          agentName,
          waiting: true,
        });

        return;
      }

      const message = error instanceof Error ? error.message : String(error);
      this.options.store.block(claim, message);
      const binding = this.options.store.get(claim.binding);

      if (binding) {
        const issue = this.report(binding);

        if (issue) {
          this.options.onBlocked?.(issue);
        }
      }
    }
  }

  private issueMessage(binding: SlackThreadBinding): string | undefined {
    if (binding.state === "blocked") {
      return `Slack thread ${binding.id} blocked: ${binding.issue}`;
    }

    if (binding.state !== "idle" && binding.state !== "waiting") {
      return `Slack thread ${binding.id} uncertain ${binding.state} turn; manual reconciliation required`;
    }

    return undefined;
  }

  private report(binding: SlackThreadBinding): SlackThreadIssue | undefined {
    const message = this.issueMessage(binding);
    const identity = JSON.stringify([binding.claimId, binding.state, binding.issue]);

    if (!message || this.reported.get(binding.id) === identity) {
      return undefined;
    }

    this.reported.set(binding.id, identity);
    const issue = { binding, message };
    this.options.onIssue?.(issue);

    return issue;
  }
}
