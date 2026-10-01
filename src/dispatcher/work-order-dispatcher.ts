import { randomUUID } from "node:crypto";
import { createAttemptCredential, digestAttemptCredential } from "../attempt-credential.ts";
import type { TaskStore } from "../persistence/task-store.ts";
import type { WorkType } from "../task.ts";
import {
  type DispatchResult,
  type Dispatcher,
  type LaunchRequest,
  type WorkerLauncher,
} from "./local-dispatcher.ts";

export function quarantineWorkOrderOnWorkerExit(store: TaskStore, request: LaunchRequest): boolean {
  return store.quarantineWorkOrder(request.attemptId);
}

export class WorkOrderDispatcher implements Dispatcher {
  private readonly store: TaskStore;
  private readonly softwareLauncher: WorkerLauncher;
  private readonly qaLauncher: WorkerLauncher;
  private readonly workType?: WorkType;

  constructor(
    store: TaskStore,
    softwareLauncher: WorkerLauncher,
    qaLauncher: WorkerLauncher,
    workType?: WorkType,
  ) {
    this.store = store;
    this.softwareLauncher = softwareLauncher;
    this.qaLauncher = qaLauncher;
    this.workType = workType;
  }

  async dispatchNext(): Promise<DispatchResult> {
    const attemptId = randomUUID();
    const bearerToken = createAttemptCredential();

    const request = this.store.reserveNextWorkOrder(
      attemptId,
      digestAttemptCredential(bearerToken),
      this.workType,
    );

    if (!request) {
      return { type: "queue_empty" };
    }

    const launcher =
      request.claim.workType === "software" ? this.softwareLauncher : this.qaLauncher;

    try {
      const worker = await launcher.launch(request, { bearerToken });

      try {
        await worker.start();
      } catch (error) {
        worker.abort();
        throw error;
      }
    } catch (error) {
      this.store.quarantineWorkOrder(attemptId);
      throw error;
    }

    const task = this.store.getTask(request.task.id);

    if (!task) {
      throw new Error("Reserved work-order task disappeared");
    }

    return {
      type: "started",
      claim: request.claim,
      attemptId,
      task,
    };
  }
}
