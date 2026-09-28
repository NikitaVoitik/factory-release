import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { digestAttemptCredential } from "../attempt-credential.ts";
import { openFactoryDatabase } from "../persistence/database.ts";
import { TaskStore } from "../persistence/task-store.ts";
import { createCoordinatorServer } from "./coordinator-server.ts";

it("exposes a quarantined work order to the operator after the coordinator store reopens", async () => {
  const root = await mkdtemp(join(tmpdir(), "factory-work-order-management-"));
  const databasePath = join(root, "factory.sqlite");
  const firstDatabase = openFactoryDatabase(databasePath);

  try {
    const firstStore = new TaskStore(firstDatabase);
    firstStore.createTask("recovery-task", {
      source: "cli",
      title: "Synthetic recovery",
      description: "No user data",
      complexity: "S",
      taskTypes: [],
    });
    expect(
      firstStore.reserveNextWorkOrder(
        "uncertain-attempt",
        digestAttemptCredential("synthetic-token"),
      )?.task.id,
    ).toBe("recovery-task");
    expect(firstStore.quarantineWorkOrder("uncertain-attempt")).toBe(true);
  } finally {
    firstDatabase.$client.close();
  }

  const reopened = openFactoryDatabase(databasePath);
  const server = createCoordinatorServer(new TaskStore(reopened));

  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();

    if (!address || !(address instanceof Object)) {
      throw new Error("Coordinator did not bind its management API");
    }

    const api = `http://127.0.0.1:${address.port}`;
    const response = await fetch(`${api}/tasks/recovery-task`);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      task: { activeAttempt: { id: "uncertain-attempt" } },
      workOrder: { attemptId: "uncertain-attempt", status: "quarantined" },
    });
    expect((await fetch(`${api}/work-orders/uncertain-attempt`)).status).toBe(404);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    reopened.$client.close();
    await rm(root, { recursive: true, force: true });
  }
});
