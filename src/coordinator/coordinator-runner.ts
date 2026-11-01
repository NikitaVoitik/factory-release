import type { Dispatcher } from "../dispatcher/local-dispatcher.ts";
import {
  GhPullRequestBranchSource,
  type PullRequestMergeSource,
} from "../github/pull-request-branch-source.ts";
import type { NotionTaskStatusSink, NotionTriggerSource } from "../notion/notion-task-source.ts";
import type { NotionQaEvidenceDelivery } from "../notion/qa-evidence-delivery.ts";
import type { TaskStore } from "../persistence/task-store.ts";
import type { NotionStatusUpdateRecord } from "../persistence/workflow-store.ts";

type ReportError = (error: Error) => void;

const NOTION_POLL_OVERLAP_MS = 60_000;

export class CoordinatorRunner {
  private readonly store: TaskStore;
  private readonly dispatcher: Dispatcher;
  private readonly notionStatusSink: NotionTaskStatusSink | undefined;
  private readonly notionTriggerSource: NotionTriggerSource | undefined;
  private readonly reportError: ReportError;
  private readonly dispatchIntervalMs: number;
  private readonly notionPollIntervalMs: number;
  private dispatchInterval: NodeJS.Timeout | undefined;
  private notionPollInterval: NodeJS.Timeout | undefined;
  private running: { readonly generation: number; readonly promise: Promise<void> } | undefined;
  private polling: { readonly generation: number; readonly promise: Promise<void> } | undefined;
  private requested = false;
  private lifecycle: "idle" | "running" | "stopped" = "idle";
  private generation = 0;
  private readonly readClock: () => string;
  private readonly qaEvidenceDelivery: Pick<NotionQaEvidenceDelivery, "sync"> | undefined;
  private readonly pullRequestMergeSource: PullRequestMergeSource;

  constructor(
    store: TaskStore,
    dispatcher: Dispatcher,
    notionStatusSink?: NotionTaskStatusSink,
    reportError: ReportError = console.error,
    dispatchIntervalMs = 1_000,
    notionTriggerSource?: NotionTriggerSource,
    notionPollIntervalMs = 1_000,
    readClock: () => string = () => new Date().toISOString(),
    qaEvidenceDelivery?: Pick<NotionQaEvidenceDelivery, "sync">,
    pullRequestMergeSource: PullRequestMergeSource = new GhPullRequestBranchSource(),
  ) {
    this.store = store;
    this.dispatcher = dispatcher;
    this.notionStatusSink = notionStatusSink;
    this.reportError = reportError;
    this.dispatchIntervalMs = dispatchIntervalMs;
    this.notionTriggerSource = notionTriggerSource;
    this.notionPollIntervalMs = notionPollIntervalMs;
    this.readClock = readClock;
    this.qaEvidenceDelivery = qaEvidenceDelivery;
    this.pullRequestMergeSource = pullRequestMergeSource;
  }

  start(): void {
    if (this.lifecycle === "running") {
      return;
    }

    this.lifecycle = "running";
    this.generation += 1;
    const generation = this.generation;
    this.dispatchInterval = setInterval(() => this.wake(), this.dispatchIntervalMs);
    this.dispatchInterval.unref();

    if (this.notionTriggerSource) {
      this.notionPollInterval = setInterval(
        () => void this.pollNotion(generation),
        this.notionPollIntervalMs,
      );
      this.notionPollInterval.unref();
      void this.pollNotion(generation);
    }

    this.wake();
  }

  stop(): void {
    this.lifecycle = "stopped";
    this.generation += 1;
    this.requested = false;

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
    if (this.lifecycle === "stopped") {
      return;
    }

    this.requested = true;

    if (!this.running) {
      const generation = this.generation;

      const running = this.runRequestedCycles(generation).finally(() => {
        if (this.running?.promise !== running) {
          return;
        }

        this.running = undefined;

        if (this.requested && this.lifecycle !== "stopped") {
          this.wake();
        }
      });

      this.running = { generation, promise: running };
    }
  }

  async runOnce(): Promise<void> {
    try {
      await this.dispatcher.reconcile?.();
      await this.qaEvidenceDelivery?.sync();
      await this.dispatcher.dispatchNext();
    } catch (error) {
      this.reportError(new Error(String(error)));
    }

    await this.synchronizeNotionStatuses();
  }

  pollNotion(generation = this.generation): Promise<void> {
    if (
      !this.notionTriggerSource ||
      this.lifecycle === "stopped" ||
      generation !== this.generation
    ) {
      return Promise.resolve();
    }

    if (!this.polling || this.polling.generation !== generation) {
      const polling = this.performNotionPoll(generation).finally(() => {
        if (this.polling?.promise !== polling) {
          return;
        }

        this.polling = undefined;
      });

      this.polling = { generation, promise: polling };
    }

    return this.polling.promise;
  }

  private async performNotionPoll(generation: number): Promise<void> {
    const watermark = this.store.getNotionPollWatermark();
    const pollStartedAt = this.readClock();

    if (!watermark) {
      if (this.isCurrent(generation)) {
        this.store.initializeNotionPolling(pollStartedAt);
      }

      return;
    }

    try {
      const triggers = await this.notionTriggerSource?.pollTriggers(
        notionPollStart(watermark),
        pollStartedAt,
      );

      if (!this.isCurrent(generation)) {
        return;
      }

      let accepted = false;
      const source = this.notionTriggerSource;

      if (!source) {
        return;
      }

      for (const trigger of triggers ?? []) {
        if (this.store.hasNotionObservation(trigger.pageId, trigger.status, trigger.editedAt)) {
          continue;
        }

        try {
          // Snapshot reads stay sequential so a burst of new pages does not recreate the rate-limit defect.
          // oxlint-disable-next-line eslint/no-await-in-loop
          const task = await source.fetchTask(trigger.pageUrl);

          if (!this.isCurrent(generation)) {
            return;
          }

          if (
            this.store.acceptNotionTrigger(task, trigger.status, trigger.editedAt).outcome ===
            "accepted"
          ) {
            accepted = true;
          }
        } catch (error) {
          this.store.rejectNotionSnapshot(trigger.pageId, trigger.status, trigger.editedAt);
          this.reportError(
            new Error(`Could not read Notion page snapshot ${trigger.pageId}: ${String(error)}`),
          );
        }
      }

      if (accepted) {
        this.wake();
      }

      if (this.isCurrent(generation)) {
        this.store.advanceNotionPollWatermark(watermark, pollStartedAt);
      }
    } catch (error) {
      if (this.isCurrent(generation)) {
        this.reportError(new Error(String(error)));
      }
    }
  }

  private async runRequestedCycles(generation: number): Promise<void> {
    if (!this.requested || !this.isCurrent(generation)) {
      return;
    }

    this.requested = false;
    await this.runOnce();

    if (this.isCurrent(generation)) {
      await this.runRequestedCycles(generation);
    }
  }

  private isCurrent(generation: number): boolean {
    return this.lifecycle !== "stopped" && this.generation === generation;
  }

  private async synchronizeNotionStatuses(): Promise<void> {
    if (!this.notionStatusSink) {
      return;
    }

    const attempted = new Set<string>();

    for (const update of this.store.getEligibleNotionStatusUpdates()) {
      // Keep each task's intent ordered, but let independent tasks progress
      // when one provider read or delivery fails.
      if (attempted.has(update.taskId)) {
        continue;
      }

      attempted.add(update.taskId);
      // oxlint-disable-next-line eslint/no-await-in-loop
      await this.deliverNotionStatus(update);
    }
  }

  private async deliverNotionStatus(update: NotionStatusUpdateRecord): Promise<void> {
    if (!this.notionStatusSink) {
      return;
    }

    try {
      let status = update.status;

      if (status === "QA Passed" || status === "In review") {
        const task = this.store.getTask(update.taskId);

        if (
          task?.state !== "qa_passed" ||
          !this.store.getEligibleNotionStatusUpdates().some((row) => row.id === update.id)
        ) {
          throw new Error(`Notion successful QA handoff task ${update.taskId} no longer settled`);
        }

        // The complete ordered list retains linked history followed by factory
        // publications. Do not use softwareTarget's original-reference preference.
        // Each repository's URLs, newest first.
        const byRepository = new Map<string, string[]>();

        for (const pr of task.pullRequests) {
          const urls = (byRepository.get(pr.repository) ?? []).filter((url) => url !== pr.url);
          byRepository.set(pr.repository, [pr.url, ...urls]);
        }

        // No PR is not evidence of a merge: preserve the existing trigger-based intent.
        if (byRepository.size > 0) {
          let allMerged = true;
          let live = 0;

          for (const urls of byRepository.values()) {
            for (const url of urls) {
              // Resolve every repository, even after an unmerged PR: uncertainty
              // must leave delivery pending rather than guess a handoff status.
              // oxlint-disable-next-line eslint/no-await-in-loop
              const state = await this.pullRequestMergeSource.stateOf(url);

              // A PR closed without merging was discarded, as QA treats it: the
              // repository's next older PR decides, and a repository whose PRs
              // were all discarded does not hold the task in review.
              if (state !== "closed") {
                live += 1;
                allMerged = allMerged && state === "merged";
                break;
              }
            }
          }

          const current = this.store.getTask(update.taskId);

          if (
            current?.version !== task.version ||
            JSON.stringify(current.pullRequests) !== JSON.stringify(task.pullRequests)
          ) {
            throw new Error(`Notion handoff context changed for task ${update.taskId}`);
          }

          // Only discarded PRs: keep the trigger-based intent, as with no PR.
          if (live > 0) {
            status = allMerged ? "QA Passed" : "In review";
          }
        }
      }

      await this.notionStatusSink.updateStatus(update.pageId, status);

      if (!this.store.markNotionStatusUpdateDelivered(update.id)) {
        throw new Error(`Notion status update ${update.id} could not be marked delivered`);
      }
    } catch (error) {
      this.reportError(new Error(String(error)));
    }
  }
}

function notionPollStart(watermark: string): string {
  return new Date(Date.parse(watermark) - NOTION_POLL_OVERLAP_MS).toISOString();
}
