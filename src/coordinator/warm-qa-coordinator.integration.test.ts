import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import * as v from "valibot";
import { expect, test, vi } from "vitest";
import { S3SessionStore } from "../conversation/s3-session-store.ts";
import { Ec2WorkerControlPlane } from "../dispatcher/ec2-worker-control-plane.ts";
import { openFactoryDatabase } from "../persistence/database.ts";
import { QaSessionStore } from "../persistence/qa-session-store.ts";
import { TaskStore } from "../persistence/task-store.ts";
import { WorkerBootstrapMailbox } from "../worker/ssm-bootstrap.ts";
import { CoordinatorRunner } from "./coordinator-runner.ts";
import { WarmQaCoordinator } from "./warm-qa-coordinator.ts";

test.each(["publication failure", "blocked HTTP action"])(
  "%s settles callers and fences work without feeding runner wakes on reconciliation",
  async (scenario) => {
    const root = await mkdtemp(join(tmpdir(), "factory-warm-qa-quarantine-"));
    const database = openFactoryDatabase(join(root, "factory.sqlite"));
    const store = new TaskStore(database);
    const sessions = new QaSessionStore(database);
    const instanceId = "i-12345678";
    const control = new Ec2WorkerControlPlane(instanceId, { region: "us-east-1" });
    const mailbox = new WorkerBootstrapMailbox({ region: "us-east-1" });
    const objects = new S3SessionStore("synthetic-bucket", "us-east-1");

    const describe = vi.spyOn(control, "describeInstance").mockResolvedValue({
      instanceId,
      state: "stopped",
    });

    const start = vi
      .spyOn(control, "startInstance")
      .mockRejectedValue(new Error("Unexpected Start"));

    const stop = vi.spyOn(control, "stopInstance").mockRejectedValue(new Error("Unexpected Stop"));
    const clear = vi.spyOn(mailbox, "clear").mockRejectedValue(new Error("Unexpected clear"));

    if (scenario === "blocked HTTP action") {
      start.mockResolvedValue({ instanceId });
    }

    const observe = vi
      .spyOn(mailbox, "observeWarm")
      .mockRejectedValue(new Error("Unexpected observation"));

    const restore = vi.spyOn(objects, "restore").mockRejectedValue(new Error("Unexpected restore"));
    let published: { leaseId: string; bearerToken: string } | undefined;

    const publish = vi
      .spyOn(mailbox, "publishWarm")
      .mockImplementation(async (_workerId, invocation) => {
        published = invocation;

        if (scenario === "blocked HTTP action") {
          return 1;
        }

        throw new Error("Synthetic uncertain mailbox publication");
      });

    const errors: unknown[] = [];
    let notifications = 0;
    let launching = scenario === "blocked HTTP action";
    let launched!: () => void;

    const launchReady = new Promise<void>((resolve) => {
      launched = resolve;
    });

    const coordinator = new WarmQaCoordinator({
      database,
      store,
      objects,
      bucket: "synthetic-bucket",
      region: "us-east-1",
      workerId: "qa",
      instanceId,
      keyArn: "synthetic-key",
      origin: "https://qa.invalid",
      control,
      mailbox,
      agentConfigRoot: fileURLToPath(new URL("../../agents/", import.meta.url)),
      stateChanged: () => {
        if (launching) {
          launched();

          return;
        }

        notifications += 1;

        // Bound the real wake/reconcile feedback loop even on defective code.
        if (notifications >= 5) {
          runner.stop();
        } else {
          runner.wake();
        }
      },
    });

    const reconcile = vi.spyOn(coordinator, "reconcile");

    // Use the production admission gate so cycles have no file/provider I/O:
    // the runner still delegates reconciliation to the real coordinator.
    const runner = new CoordinatorRunner(
      store,
      {
        reconcile: () => coordinator.reconcile(),
        dispatchNext: () => coordinator.dispatchNext(() => false),
      },
      undefined,
      (error) => errors.push(error),
    );

    const server = createServer((request, response) => {
      void coordinator.handle(request, response, request.url ?? "/").catch((error) => {
        errors.push(error);
        response.destroy();
      });
    });

    try {
      const settlement = coordinator.start("qa", "Synthetic conversation").then(
        () => null,
        (error: Error) => error,
      );

      const statuses: number[] = [];

      if (scenario === "blocked HTTP action") {
        await launchReady;
        launching = false;
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const address = v.parse(v.object({ port: v.number() }), server.address());

        if (!published) {
          throw new Error("No published invocation");
        }

        const response = await fetch(
          `http://127.0.0.1:${address.port}/qa-sessions/${published.leaseId}/blocked`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${published.bearerToken}`,
              "content-type": "application/json",
            },
            body: "{}",
          },
        );

        statuses.push(response.status);
      }

      expect(statuses).toEqual(scenario === "blocked HTTP action" ? [204] : []);
      await expect(settlement).resolves.toEqual(
        new Error("QA invocation is blocked and needs operator recovery"),
      );
      // Drain the already-requested microtask-only runner cycles, not a timer
      // or retry. The notification guard guarantees this turn is reachable.
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(notifications, "quarantine must notify once, not regenerate runner wakes").toBe(1);
      expect(reconcile).toHaveBeenCalledTimes(1);
      expect(errors).toEqual([]);

      if (!published) {
        throw new Error("No invocation was reserved and published");
      }

      const lease = sessions.get(published.leaseId);
      expect(lease).toMatchObject({ status: "blocked", workerId: "qa" });
      expect(sessions.slot("qa")).toMatchObject({
        state: "quarantined",
        qaSessionLeaseId: published.leaseId,
        generation: lease?.generation,
        instanceId,
      });
      expect(sessions.authenticate(published.leaseId, published.bearerToken)).toBeNull();
      const heldSlot = sessions.slot("qa");
      const heldLease = sessions.get(published.leaseId);

      await coordinator.reconcile();
      await coordinator.reconcile();
      expect(notifications).toBe(1);
      expect(sessions.slot("qa")).toEqual(heldSlot);
      expect(sessions.get(published.leaseId)).toEqual(heldLease);
      await expect(coordinator.start("qa", "Do not replay")).rejects.toThrow(
        "Warm QA slot is held",
      );
      expect(await coordinator.dispatchNext()).toEqual({ type: "paused" });
      expect(publish).toHaveBeenCalledTimes(1);
      expect(describe).toHaveBeenCalledTimes(1);

      expect(start).toHaveBeenCalledTimes(scenario === "blocked HTTP action" ? 1 : 0);

      for (const call of [stop, clear, observe, restore]) {
        expect(call).not.toHaveBeenCalled();
      }
    } finally {
      runner.stop();

      if (server.listening) {
        await new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        );
      }

      vi.restoreAllMocks();
      control.destroy();
      mailbox.destroy();
      database.$client.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);
