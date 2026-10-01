import { expect, it } from "vitest";
import * as v from "valibot";
import { openFactoryDatabase } from "../persistence/database.ts";
import { createDeploymentControlServer, DeploymentDrain } from "../coordinator/deployment-drain.ts";

it("pauses Slack admission before reporting drain readiness and resumes it on cancellation", async () => {
  const database = openFactoryDatabase(":memory:");
  let acceptingSlack = true;
  const drain = new DeploymentDrain(database, undefined);

  const server = createDeploymentControlServer(
    drain,
    () => {
      acceptingSlack = true;
    },
    () => {
      acceptingSlack = false;
    },
  );

  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = v.parse(v.object({ port: v.number() }), server.address());

    const url = `http://127.0.0.1:${address.port}/drain`;
    const started = await fetch(url, { method: "POST" });
    expect(await started.json()).toMatchObject({ draining: true, ready: true });
    expect(acceptingSlack).toBe(false);
    const cancelled = await fetch(url, { method: "DELETE" });
    expect(await cancelled.json()).toMatchObject({ draining: false, ready: false });
    expect(acceptingSlack).toBe(true);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    database.$client.close();
  }
});
