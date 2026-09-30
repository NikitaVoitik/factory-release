import { randomUUID } from "node:crypto";
import { createAttemptCredential, digestAttemptCredential } from "../attempt-credential.ts";
import type { TaskStore } from "../persistence/task-store.ts";
import type { WorkerBootstrapMailbox } from "../worker/ssm-bootstrap.ts";
import type { LaunchRequest } from "./local-dispatcher.ts";

// The production control plane must return the identity it actually accepted,
// not just echo its input. Never pass the attempt credential to this boundary.
export interface StartInstanceControlPlane {
  startInstance(instanceId: string): Promise<{ readonly instanceId: string }>;
}

export type ReusableStartResult =
  | { readonly type: "queue_empty" }
  | {
      readonly type: "start_requested";
      readonly attemptId: string;
      readonly instanceId: string;
      readonly generation: number;
      readonly request: LaunchRequest;
    }
  | {
      readonly type: "quarantined";
      readonly attemptId: string;
      readonly instanceId: string;
      readonly generation: number;
      readonly request: LaunchRequest;
    };

/**
 * Starts an already-registered, pinned, stopped reusable worker for one
 * reserved work order. A successful Start request is NOT a boot acknowledgement
 * or completion; those require independent worker and stop observations.
 */
export class ReusableWorkerStartCoordinator {
  private readonly store: TaskStore;
  private readonly mailbox: Pick<WorkerBootstrapMailbox, "publish">;
  private readonly controlPlane: StartInstanceControlPlane;
  private readonly keyArn: string;

  constructor(
    store: TaskStore,
    mailbox: Pick<WorkerBootstrapMailbox, "publish">,
    controlPlane: StartInstanceControlPlane,
    keyArn: string,
  ) {
    this.store = store;
    this.mailbox = mailbox;
    this.controlPlane = controlPlane;
    this.keyArn = keyArn;
  }

  async startNext(workerId: string): Promise<ReusableStartResult> {
    return this.start(workerId, false);
  }

  async startNextQa(workerId: string): Promise<ReusableStartResult> {
    return this.start(workerId, true);
  }

  private async start(workerId: string, qaOnly: boolean): Promise<ReusableStartResult> {
    const attemptId = randomUUID();
    const bearerToken = createAttemptCredential();

    const digest = digestAttemptCredential(bearerToken);

    const reserved = qaOnly
      ? this.store.reserveNextQaReusableWorkOrder(workerId, attemptId, digest)
      : this.store.reserveNextReusableWorkOrder(workerId, attemptId, digest);

    if (!reserved) {
      return { type: "queue_empty" };
    }

    const { instanceId, generation } = reserved.lease;

    // Neither SSM PutParameter nor StartInstances may be retried after losing
    // a response. Reservation persists across restarts; uncertainty fences
    // the attempt instead of releasing it for another assignment.
    const quarantine = (): ReusableStartResult => {
      try {
        if (!this.store.quarantineReusableWorker(workerId, attemptId, generation)) {
          throw new Error("Reusable worker start could not be quarantined");
        }
      } catch {
        // Do not expose provider errors: they may include the bearer token.
        throw new Error("Reusable worker start could not be quarantined");
      }

      return {
        type: "quarantined",
        attemptId,
        instanceId,
        generation,
        request: reserved.workOrder,
      };
    };

    let version: number;

    try {
      version = await this.mailbox.publish(workerId, this.keyArn, attemptId, bearerToken);
    } catch {
      return quarantine();
    }

    try {
      if (
        !this.store.recordReusableWorkerBootstrapVersion(workerId, attemptId, generation, version)
      ) {
        return quarantine();
      }
    } catch {
      return quarantine();
    }

    try {
      const started = await this.controlPlane.startInstance(instanceId);

      if (started?.instanceId !== instanceId) {
        return quarantine();
      }
    } catch {
      return quarantine();
    }

    return {
      type: "start_requested",
      attemptId,
      instanceId,
      generation,
      request: reserved.workOrder,
    };
  }
}
