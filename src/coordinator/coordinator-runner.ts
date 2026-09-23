import type { LocalDispatcher } from "../dispatcher/local-dispatcher.ts";
import type { NotionTaskStatusSink, NotionTriggerSource } from "../notion/notion-task-source.ts";
import type { TaskStore } from "../persistence/task-store.ts";

type ReportError = (error: Error) => void;

export class CoordinatorRunner {
  private readonly store: TaskStore;
  private readonly dispatcher: LocalDispatcher;
  private readonly notionStatusSink: NotionTaskStatusSink | undefined;
  private readonly notionTriggerSource: NotionTriggerSource | undefined;
  private readonly reportError: ReportError;
  private readonly retryIntervalMs: number;
  private interval: NodeJS.Timeout | undefined;
  private running: Promise<void> | undefined;
  private polling: Promise<void> | undefined;
  private requested = false;

  constructor(
    store: TaskStore,
    dispatcher: LocalDispatcher,
    notionStatusSink?: NotionTaskStatusSink,
    reportError: ReportError = console.error,
    retryIntervalMs = 1_000,
    notionTriggerSource?: NotionTriggerSource,
  ) {
    this.store = store;
    this.dispatcher = dispatcher;
    this.notionStatusSink = notionStatusSink;
    this.reportError = reportError;
    this.retryIntervalMs = retryIntervalMs;
    this.notionTriggerSource = notionTriggerSource;
  }

  start(): void {
    if (this.interval) {
      return;
    }

    this.interval = setInterval(() => this.wake(), this.retryIntervalMs);
    this.interval.unref();
    this.wake();
  }

  stop(): void {
    if (this.interval) {
      clearInterval(this.interval);
      this.interval = undefined;
    }
  }

  wake(): void {
    this.requested = true;

    if (!this.running) {
      this.running = this.runRequestedCycles().finally(() => {
        this.running = undefined;

        if (this.requested) {
          this.wake();
        }
      });
    }
  }

  async runOnce(): Promise<void> {
    await this.pollNotion();

    try {
      await this.dispatcher.dispatchNext();
    } catch (error) {
      this.reportError(new Error(String(error)));
    }

    await this.synchronizeNotionStatuses();
  }

  private async pollNotion(): Promise<void> {
    if (!this.notionTriggerSource) {
      return;
    }

    if (!this.polling) {
      this.polling = this.performNotionPoll().finally(() => {
        this.polling = undefined;
      });
    }

    await this.polling;
  }

  private async performNotionPoll(): Promise<void> {
    try {
      const triggers = await this.notionTriggerSource?.pollInQa();

      for (const trigger of triggers ?? []) {
        this.store.acceptNotionInQaTrigger(trigger.task, trigger.editedAt);
      }
    } catch (error) {
      this.reportError(new Error(String(error)));
    }
  }

  private async runRequestedCycles(): Promise<void> {
    if (!this.requested) {
      return;
    }

    this.requested = false;
    await this.runOnce();
    await this.runRequestedCycles();
  }

  private async synchronizeNotionStatuses(): Promise<void> {
    if (!this.notionStatusSink) {
      return;
    }

    const update = this.store.getNextPendingNotionStatusUpdate();

    if (!update) {
      return;
    }

    try {
      await this.notionStatusSink.updateStatus(update.pageId, update.status);

      if (!this.store.markNotionStatusUpdateDelivered(update.id)) {
        throw new Error(`Notion status update ${update.id} could not be marked delivered`);
      }
    } catch (error) {
      this.reportError(new Error(String(error)));
    }
  }
}
