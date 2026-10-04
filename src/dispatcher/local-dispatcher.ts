import { randomUUID } from "node:crypto";
import { createAttemptCredential, digestAttemptCredential } from "../attempt-credential.ts";
import { type QueueClaim, type TaskStore } from "../persistence/task-store.ts";
import type { Task, WorkType } from "../task.ts";
import type { QaReport } from "../worker/qa-report.ts";
import type { QaEvidenceLink } from "../notion/qa-evidence-delivery.ts";
import type { SoftwareRepositoryName } from "../tasks/repositories.ts";

export interface LaunchRequest {
  readonly claim: QueueClaim;
  readonly attemptId: string;
  readonly task: Task;
  readonly qaReport?: QaReport | null;
  readonly qaEvidence?: QaEvidenceLink | null;
  readonly softwareBranch?: string;
  readonly softwareBranchHeads?: readonly {
    readonly repository: SoftwareRepositoryName;
    readonly branch: string;
    readonly url: string;
    readonly headSha: string;
    readonly closed?: boolean;
  }[];
  /** Legacy reserved repair snapshots are quarantined, never retargeted. */
  readonly qaRepairHeads?: LaunchRequest["softwareBranchHeads"];
}

export interface WorkerHandle {
  start(): Promise<void>;
  abort(): void;
}

export interface WorkerAuthorization {
  readonly bearerToken: string;
}

export interface WorkerLauncher {
  launch(request: LaunchRequest, authorization: WorkerAuthorization): Promise<WorkerHandle>;
}

export function failActiveAttemptOnWorkerExit(store: TaskStore, request: LaunchRequest): boolean {
  const activeAttempt = store.getTask(request.task.id)?.activeAttempt;

  if (activeAttempt?.id !== request.attemptId) {
    return false;
  }

  return store.failAttempt(request.task.id, request.attemptId, request.claim.workType).accepted;
}

export type DispatchResult =
  | {
      readonly type: "queue_empty";
    }
  | {
      readonly type: "paused";
    }
  | {
      readonly type: "started";
      readonly attemptId: string;
      readonly claim: QueueClaim;
      readonly task: Task;
    };

export interface Dispatcher {
  /** Settle existing work without admitting a new reservation. */
  reconcile?(): Promise<void>;
  /** Admission is checked again after asynchronous preflight, before reservation. */
  dispatchNext(canAdmit?: () => boolean): Promise<DispatchResult>;
}

type CreateId = () => string;

type CreateCredential = () => string;

export class LocalDispatcher {
  private readonly store: TaskStore;
  private readonly softwareLauncher: WorkerLauncher;
  private readonly qaLauncher: WorkerLauncher;
  private readonly createId: CreateId;
  private readonly createCredential: CreateCredential;
  private readonly workType?: WorkType;

  constructor(
    store: TaskStore,
    softwareLauncher: WorkerLauncher,
    qaLauncher: WorkerLauncher,
    createId: CreateId = randomUUID,
    createCredential: CreateCredential = createAttemptCredential,
    workType?: WorkType,
  ) {
    this.store = store;
    this.softwareLauncher = softwareLauncher;
    this.qaLauncher = qaLauncher;
    this.createId = createId;
    this.createCredential = createCredential;
    this.workType = workType;
  }

  async dispatchNext(): Promise<DispatchResult> {
    const claim = this.store.claimNext(this.workType);

    if (!claim) {
      return { type: "queue_empty" };
    }

    const attemptId = this.createId();
    const launcher = claim.workType === "software" ? this.softwareLauncher : this.qaLauncher;
    const task = this.store.getTask(claim.taskId);

    if (!task) {
      const released = this.store.releaseClaim(claim.id, claim.claimId);

      if (!released) {
        throw new Error("Claimed task was missing and its queue claim could not be released");
      }

      throw new Error(`Claimed task ${claim.taskId} was not found`);
    }

    let worker: WorkerHandle;
    const bearerToken = this.createCredential();

    try {
      worker = await launcher.launch(
        {
          claim,
          attemptId,
          task,
          qaReport:
            claim.workType === "software"
              ? (this.store.getLatestQaReport(task.id)?.report ?? null)
              : null,
          qaEvidence: this.store.getLatestQaEvidenceLink(task.id),
        },
        { bearerToken },
      );
    } catch (error) {
      const released = this.store.releaseClaim(claim.id, claim.claimId);

      if (!released) {
        throw new Error("Worker launch failed and its queue claim could not be released", {
          cause: error,
        });
      }

      throw error;
    }

    const started = this.store.startClaim(
      claim.id,
      claim.claimId,
      attemptId,
      claim.taskVersion,
      digestAttemptCredential(bearerToken),
    );

    if (!started.accepted) {
      worker.abort();
      throw new Error(`Started worker could not be recorded: ${started.reason}`);
    }

    try {
      await worker.start();
    } catch (error) {
      worker.abort();
      const failed = this.store.failAttempt(claim.taskId, attemptId, claim.workType);

      if (!failed.accepted) {
        throw new Error(`Worker start failed and could not be recorded: ${failed.reason}`, {
          cause: error,
        });
      }

      throw error;
    }

    return {
      type: "started",
      attemptId,
      claim,
      task: started.task,
    };
  }
}
