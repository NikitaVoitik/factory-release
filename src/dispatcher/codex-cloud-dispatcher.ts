import { randomUUID } from "node:crypto";
import { createAttemptCredential, digestAttemptCredential } from "../attempt-credential.ts";
import type { TaskStore, CodexCloudAttempt } from "../persistence/workflow-store.ts";
import { SOFTWARE_REPOSITORIES } from "../tasks/repositories.ts";
import { qaEvidencePrompt } from "../notion/qa-evidence-delivery.ts";
import type { LaunchRequest, Dispatcher, DispatchResult } from "./local-dispatcher.ts";
import { cloudTaskId, listCloudTasks, readCommand, type CloudTask } from "./codex-cloud-cli.ts";
import { verifiedCloudPublications } from "./codex-cloud-github.ts";

export interface CodexCloudDispatcherOptions {
  readonly environmentId: string;
  readonly baseBranch: string;
  readonly qaDispatcher: Dispatcher;
  readonly codexExecutable?: string;
  readonly githubExecutable?: string;
}

export class CodexCloudDispatcher implements Dispatcher {
  private readonly store: TaskStore;
  private readonly options: CodexCloudDispatcherOptions;

  constructor(store: TaskStore, options: CodexCloudDispatcherOptions) {
    if (
      !/^[A-Za-z0-9_.-]+$/u.test(options.environmentId) ||
      !/^[A-Za-z0-9_./-]+$/u.test(options.baseBranch) ||
      options.baseBranch.startsWith("/") ||
      options.baseBranch.includes("..")
    ) {
      throw new Error("Codex Cloud requires an explicit environment ID and base branch");
    }

    this.store = store;
    this.options = options;
  }

  async dispatchNext(canAdmit: () => boolean = () => true): Promise<DispatchResult> {
    if (!canAdmit()) {
      return { type: "paused" };
    }

    const next = this.store.getQueuedEntries()[0];

    if (!next) {
      return { type: "queue_empty" };
    }

    if (next.workType === "qa") {
      // The QA adapter must call reserveNextQaReusableWorkOrder. A queue peek
      // alone does not protect against another SQLite writer changing the head.
      return this.options.qaDispatcher.dispatchNext(canAdmit);
    }

    const attemptId = randomUUID();
    const credentialDigest = digestAttemptCredential(createAttemptCredential());

    const request = this.store.reserveNextCloudWorkOrder(
      attemptId,
      credentialDigest,
      this.options.environmentId,
    );

    if (!request) {
      return { type: "queue_empty" };
    }

    const cloud = this.store.getCloudAttempt(attemptId);
    const snapshot = this.store.getCloudSnapshot(attemptId);

    if (cloud && snapshot) {
      try {
        const output = await readCommand(
          this.options.codexExecutable ?? "codex",
          ["cloud", "exec", "--env", cloud.environmentId, "--branch", this.options.baseBranch],
          cloudPrompt(snapshot, cloud.branch),
        );

        const taskId = cloudTaskId(output);

        if (taskId) {
          const matches = (await listCloudTasks(this.options.codexExecutable ?? "codex")).filter(
            (task) =>
              task.id === taskId &&
              task.url === output &&
              task.environment_id === cloud.environmentId,
          );

          if (matches.length === 1 && this.store.recordCloudSubmission(attemptId, taskId, output)) {
            return this.started(request);
          }
        }
      } catch {
        // The task might already exist even when the CLI response was lost.
        // Retain the reserved attempt, not a retryable claim.
      }
    }

    this.store.quarantineCloudAttempt(attemptId);

    return this.started(request);
  }

  private started(request: LaunchRequest): DispatchResult {
    const task = this.store.getTask(request.task.id);

    if (!task) {
      throw new Error("Reserved cloud task disappeared");
    }

    return { type: "started", claim: request.claim, attemptId: request.attemptId, task };
  }

  async reconcile(): Promise<void> {
    await this.options.qaDispatcher.reconcile?.();

    for (const cloud of this.store.getPendingCloudAttempts()) {
      if (cloud.status === "submitting") {
        // The submission owner may still be waiting for its receipt. A peek
        // cannot distinguish a live writer from a crash; only that owner may
        // record submission or quarantine an uncertain outcome. A crashed
        // submitting reservation stays fenced for explicit operator recovery.
        continue;
      }

      try {
        const snapshot = this.store.getCloudSnapshot(cloud.attemptId);

        if (!snapshot || snapshot.claim.workType !== "software") {
          this.store.quarantineCloudAttempt(cloud.attemptId);
          continue;
        }

        // eslint-disable-next-line no-await-in-loop -- reconcile each persisted attempt before the next
        const matches = (await listCloudTasks(this.options.codexExecutable ?? "codex")).filter(
          (task) =>
            task.id === cloud.cloudTaskId &&
            task.url === cloud.cloudTaskUrl &&
            task.environment_id === cloud.environmentId,
        );

        if (matches.length !== 1 || cloudTaskId(matches[0].url) !== cloud.cloudTaskId) {
          this.store.quarantineCloudAttempt(cloud.attemptId);
          continue;
        }

        // eslint-disable-next-line no-await-in-loop -- commit this attempt before inspecting another
        await this.reconcileTask(cloud, matches[0]);
      } catch {
        // CLI/GitHub errors or malformed external responses are ambiguous.
        this.store.quarantineCloudAttempt(cloud.attemptId);
      }
    }
  }

  private async reconcileTask(cloud: CodexCloudAttempt, task: CloudTask): Promise<void> {
    if (task.status === "pending") {
      return;
    }

    if (task.status !== "ready") {
      this.store.quarantineCloudAttempt(cloud.attemptId);

      return;
    }

    const publications = await verifiedCloudPublications(
      this.options.githubExecutable ?? "gh",
      cloud.branch,
    );

    if (publications.length === 0) {
      this.store.quarantineCloudAttempt(cloud.attemptId);

      return;
    }

    const result = this.store.finishVerifiedCloudSoftwareAttempt(cloud.attemptId, publications);

    if (!result.accepted) {
      this.store.quarantineCloudAttempt(cloud.attemptId);
    }
  }
}

function cloudPrompt(request: LaunchRequest, branch: string): string {
  return [
    `Implement this pinned SOFTWARE work order. Attempt: ${request.attemptId}.`,
    `Use the exact PR head branch ${branch} in EVERY changed repository; create it if needed.`,
    `Approved repositories (work across whichever are necessary; do not infer just one): ${SOFTWARE_REPOSITORIES.join(", ")}.`,
    "Code, validate, and open one PR per changed repository. Do not publish outside the approved repositories.",
    "The coordinator independently checks open PRs on the exact attempt branch; a message or task status alone does not complete this work.",
    JSON.stringify({
      task: {
        id: request.task.id,
        title: request.task.title,
        description: request.task.description,
        summary: request.task.summary,
        complexity: request.task.complexity,
        taskTypes: request.task.taskTypes,
        pullRequests: request.task.pullRequests,
      },
      qaReport: request.qaReport ?? null,
      qaEvidence: request.qaEvidence ?? null,
    }),
    ...qaEvidencePrompt(request.qaEvidence),
  ].join("\n\n");
}
