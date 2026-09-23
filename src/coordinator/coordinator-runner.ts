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
  private readonly dispatchIntervalMs: number;
  private readonly notionPollIntervalMs: number;
  private dispatchInterval: NodeJS.Timeout | undefined;
  private notionPollInterval: NodeJS.Timeout | undefined;
  private running: Promise<void> | undefined;
  private polling: Promise<void> | undefined;
  private requested = false;

  constructor(
    store: TaskStore,
    dispatcher: LocalDispatcher,
    notionStatusSink?: NotionTaskStatusSink,
    reportError: ReportError = console.error,
    dispatchIntervalMs = 1_000,
    notionTriggerSource?: NotionTriggerSource,
    notionPollIntervalMs = 1_000,
  ) {
    this.store = store;
    this.dispatcher = dispatcher;
    this.notionStatusSink = notionStatusSink;
    this.reportError = reportError;
    this.dispatchIntervalMs = dispatchIntervalMs;
    this.notionTriggerSource = notionTriggerSource;
    this.notionPollIntervalMs = notionPollIntervalMs;
  }

  start(): void {
    if (this.dispatchInterval) {
      return;
    }

    this.dispatchInterval = setInterval(() => this.wake(), this.dispatchIntervalMs);
    this.dispatchInterval.unref();

    if (this.notionTriggerSource) {
      this.notionPollInterval = setInterval(
        () => void this.pollNotion(),
        this.notionPollIntervalMs,
      );
      this.notionPollInterval.unref();
      void this.pollNotion();
    }

    this.wake();
  }

  stop(): void {
    if (this.dispatchInterval) {
      clearInterval(this.dispatchInterval);
      this.dispatchInterval = undefined;
    }

    if (this.notionPollInterval) {
      clearInterval(this.notionPollInterval);
      this.notionPollInterval = undefined;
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
    try {
      await this.dispatcher.dispatchNext();
    } catch (error) {
      this.reportError(new Error(String(error)));
    }

    await this.synchronizeNotionStatuses();
  }

  pollNotion(): Promise<void> {
    if (!this.notionTriggerSource) {
      return Promise.resolve();
    }

    if (!this.polling) {
      this.polling = this.performNotionPoll().finally(() => {
        this.polling = undefined;
      });
    }

    return this.polling;
  }

  private async performNotionPoll(): Promise<void> {
    try {
      const triggers = await this.notionTriggerSource?.pollInQa();

      if (!this.store.isNotionPollingInitialized()) {
        this.store.initializeNotionPolling(
          (triggers ?? []).map((trigger) => ({
            pageId: trigger.pageId,
            editedAt: trigger.editedAt,
            valid: "task" in trigger,
          })),
        );

        for (const trigger of triggers ?? []) {
          if ("error" in trigger) {
            this.reportError(trigger.error);
          }
        }

        return;
      }

      let accepted = false;

      for (const trigger of triggers ?? []) {
        if ("error" in trigger) {
          this.store.rejectNotionSnapshot(trigger.pageId, trigger.editedAt);
          this.reportError(trigger.error);
          continue;
        }

        if (
          this.store.acceptNotionInQaTrigger(trigger.task, trigger.editedAt).outcome === "accepted"
        ) {
          accepted = true;
        }
      }

      if (accepted) {
        this.wake();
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
