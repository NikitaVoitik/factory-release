import type { TaskStore } from "../persistence/task-store.ts";
import type { WorkerBootstrapMailbox } from "../worker/ssm-bootstrap.ts";

export interface WorkerStopLease {
  readonly workerId: string;
  readonly attemptId: string;
  readonly generation: number;
  readonly bootId: string;
}

export interface InstanceObservation {
  readonly instanceId: string;
  readonly state: string;
}

export interface InstanceControlPlane {
  // An absent, unrecognized, or mismatched Stop response is not an accepted
  // request. The adapter must return the instance ID reported by the provider.
  stopInstance(instanceId: string): Promise<InstanceObservation | null>;
  describeInstance(instanceId: string): Promise<InstanceObservation | null>;
}

export type WorkerStopOutcome = "held" | "released" | "quarantined";

type StopDependencies = InstanceControlPlane & {
  readonly mailbox: Pick<WorkerBootstrapMailbox, "clear">;
  readonly keyArn: string;
};

/**
 * Stop the pinned host only on the *fresh* successful cleanup-ACK path. HTTPS
 * already owns acknowledgeReusableWorkerCleanup; invoke onCleanupAcknowledged
 * only when that method just returned true. Restart recovery must use
 * observeStopped, never replay onCleanupAcknowledged: the current durable
 * lease records "stopping" but has no durable "Stop sent" intent.
 */
export class ReusableWorkerStopCoordinator {
  private readonly requestedStops = new Map<string, string>();
  private readonly activeObservations = new Set<string>();
  private readonly store: TaskStore;
  private readonly dependencies: StopDependencies;

  constructor(store: TaskStore, dependencies: StopDependencies) {
    this.store = store;
    this.dependencies = dependencies;
  }

  async onCleanupAcknowledged(lease: WorkerStopLease): Promise<WorkerStopOutcome> {
    const worker = this.currentStoppingLease(lease);
    const key = this.leaseKey(lease);

    if (!worker || this.requestedStops.get(lease.workerId) === key) {
      return "held";
    }

    // Set before the await: a duplicate ACK delivery in this process cannot
    // issue a second non-idempotent control-plane request.
    this.requestedStops.set(lease.workerId, key);
    let result: InstanceObservation | null;

    try {
      result = await this.dependencies.stopInstance(worker.instanceId);
    } catch {
      return this.quarantine(lease);
    }

    if (
      result?.instanceId !== worker.instanceId ||
      (result.state !== "stopping" && result.state !== "stopped")
    ) {
      return this.quarantine(lease);
    }

    return this.observeStopped(lease);
  }

  /** Read-only control-plane recovery. Never issues Stop on a reopened lease. */
  async observeStopped(lease: WorkerStopLease): Promise<WorkerStopOutcome> {
    const worker = this.currentStoppingLease(lease);
    const key = this.leaseKey(lease);

    if (!worker || this.activeObservations.has(key)) {
      return "held";
    }

    this.activeObservations.add(key);

    try {
      let observation: InstanceObservation | null;

      try {
        observation = await this.dependencies.describeInstance(worker.instanceId);
      } catch {
        // A failed read is not proof of stop; leave the durable lease held for
        // a later explicit read-only observation.
        return "held";
      }

      if (observation && observation.instanceId !== worker.instanceId) {
        return this.quarantine(lease);
      }

      if (observation?.state !== "stopped") {
        return "held";
      }

      // Another callback may have quarantined or replaced this generation
      // while the control-plane observation was in flight.
      if (!this.currentStoppingLease(lease)) {
        return "held";
      }

      let clearedVersion: number;

      try {
        clearedVersion = await this.dependencies.mailbox.clear(
          lease.workerId,
          this.dependencies.keyArn,
        );
      } catch {
        // A lost response might mean the inactive marker was written. Do not
        // retry this non-idempotent write or release on an unknown version.
        return this.quarantine(lease);
      }

      if (
        !Number.isSafeInteger(clearedVersion) ||
        worker.bootstrapVersion === null ||
        clearedVersion <= worker.bootstrapVersion
      ) {
        return this.quarantine(lease);
      }

      return this.store.confirmReusableWorkerStopped(
        lease.workerId,
        lease.attemptId,
        lease.generation,
        worker.instanceId,
        clearedVersion,
      )
        ? "released"
        : "held";
    } finally {
      this.activeObservations.delete(key);
    }
  }

  private currentStoppingLease(lease: WorkerStopLease) {
    const worker = this.store.getReusableWorker(lease.workerId);

    return worker?.state === "stopping" &&
      worker.attemptId === lease.attemptId &&
      worker.generation === lease.generation &&
      worker.bootId === lease.bootId &&
      worker.bootstrapVersion !== null
      ? worker
      : null;
  }

  private leaseKey(lease: WorkerStopLease): string {
    return `${lease.workerId}:${lease.generation}:${lease.attemptId}`;
  }

  private quarantine(lease: WorkerStopLease): WorkerStopOutcome {
    return this.store.quarantineReusableWorker(lease.workerId, lease.attemptId, lease.generation)
      ? "quarantined"
      : "held";
  }
}
