import { randomUUID } from "node:crypto";
import {
  type QueueClaim,
  type StoredWorkflow,
  type WorkflowStore,
} from "../persistence/workflow-store.ts";

export interface LaunchRequest {
  readonly claim: QueueClaim;
  readonly attemptId: string;
}

export interface WorkerLauncher {
  launch(request: LaunchRequest): Promise<void>;
}

export type DispatchResult =
  | {
      readonly type: "queue_empty";
    }
  | {
      readonly type: "started";
      readonly attemptId: string;
      readonly claim: QueueClaim;
      readonly stored: StoredWorkflow;
    };

type CreateId = () => string;

export class LocalDispatcher {
  private readonly store: WorkflowStore;
  private readonly softwareLauncher: WorkerLauncher;
  private readonly qaLauncher: WorkerLauncher;
  private readonly createId: CreateId;

  constructor(
    store: WorkflowStore,
    softwareLauncher: WorkerLauncher,
    qaLauncher: WorkerLauncher,
    createId: CreateId = randomUUID,
  ) {
    this.store = store;
    this.softwareLauncher = softwareLauncher;
    this.qaLauncher = qaLauncher;
    this.createId = createId;
  }

  async dispatchNext(): Promise<DispatchResult> {
    const claim = this.store.claimNext();

    if (!claim) {
      return { type: "queue_empty" };
    }

    const attemptId = this.createId();
    const launcher = claim.workType === "software" ? this.softwareLauncher : this.qaLauncher;

    try {
      await launcher.launch({ claim, attemptId });
    } catch (error) {
      const released = this.store.releaseClaim(claim.id, claim.claimId);

      if (!released) {
        throw new Error("Worker launch failed and its queue claim could not be released", {
          cause: error,
        });
      }

      throw error;
    }

    const started = this.store.startClaim(claim.id, claim.claimId, attemptId, claim.taskVersion);

    if (!started.accepted) {
      throw new Error(`Started worker could not be recorded: ${started.reason}`);
    }

    return {
      type: "started",
      attemptId,
      claim,
      stored: started.stored,
    };
  }
}
