import type { TaskStore } from "../persistence/task-store.ts";
import type { Dispatcher, DispatchResult } from "./local-dispatcher.ts";
import type { ReusableWorkerStartCoordinator } from "./reusable-worker-start-coordinator.ts";
import type {
  InstanceControlPlane,
  ReusableWorkerStopCoordinator,
  WorkerStopLease,
} from "./reusable-worker-stop-coordinator.ts";

/** One pinned QA slot; lifecycle reconciliation also runs when no QA is queued. */
export class QaReusableWorkerDispatcher implements Dispatcher {
  private readonly store: TaskStore;
  private readonly workerId: string;
  private readonly instanceId: string;
  private readonly start: ReusableWorkerStartCoordinator;
  private readonly stop: ReusableWorkerStopCoordinator;
  private readonly control: InstanceControlPlane;
  private stoppingLease: WorkerStopLease | undefined;

  constructor(
    store: TaskStore,
    workerId: string,
    instanceId: string,
    start: ReusableWorkerStartCoordinator,
    stop: ReusableWorkerStopCoordinator,
    control: InstanceControlPlane,
  ) {
    this.store = store;
    this.workerId = workerId;
    this.instanceId = instanceId;
    this.start = start;
    this.stop = stop;
    this.control = control;

    store.registerReusableWorker(workerId, instanceId);
    const worker = store.getReusableWorker(workerId);

    if (!worker || worker.instanceId !== instanceId) {
      throw new Error("Configured QA instance does not match the durable worker slot");
    }

    // Neither bootstrap publication nor Stop/clear has a durable sent intent.
    // Restart cannot infer which side effect committed. Never replay writes.
    if ((worker.state === "starting" || worker.state === "stopping") && worker.attemptId) {
      store.quarantineReusableWorker(workerId, worker.attemptId, worker.generation);
    }
  }

  activeWorkerCount(): number {
    return this.store.getReusableWorker(this.workerId)?.state === "stopped" ? 0 : 1;
  }

  async reconcile(): Promise<void> {
    // Only the coordinator that accepted the fresh cleanup owns subsequent
    // observations/clear. Another live coordinator may see the same SQLite
    // lease, but must not race that owner's non-idempotent mailbox write.
    if (this.stoppingLease) {
      await this.stop.observeStopped(this.stoppingLease);
    }
  }

  async onCleanupAcknowledged(lease: WorkerStopLease): Promise<void> {
    if (lease.workerId !== this.workerId) {
      return;
    }

    const outcome = await this.stop.onCleanupAcknowledged(lease);

    if (outcome === "held") {
      this.stoppingLease = lease;
    }
  }

  async dispatchNext(canAdmit: () => boolean = () => true): Promise<DispatchResult> {
    if (!canAdmit() || this.store.getReusableWorker(this.workerId)?.state !== "stopped") {
      return { type: "paused" };
    }

    // Registration alone does not establish that the physical host is stopped.
    // A failed read is not evidence and may not trigger bootstrap or Start.
    try {
      const observation = await this.control.describeInstance(this.instanceId);

      if (observation?.instanceId !== this.instanceId || observation.state !== "stopped") {
        return { type: "paused" };
      }
    } catch {
      return { type: "paused" };
    }

    // Describe is asynchronous. Draining may have closed admission while it
    // was in flight; the reservation below is the synchronous admission point.
    if (!canAdmit()) {
      return { type: "paused" };
    }

    const result = await this.start.startNextQa(this.workerId);

    if (result.type === "queue_empty") {
      return result;
    }

    const snapshot = result.request;
    const task = this.store.getTask(snapshot.task.id);

    if (!task) {
      throw new Error("Reserved QA task disappeared");
    }

    return { type: "started", attemptId: result.attemptId, claim: snapshot.claim, task };
  }
}
