import { createServer, type Server } from "node:http";
import * as v from "valibot";
import { test, expect } from "@playwright/test";
import { openFactoryDatabase } from "../../src/persistence/database.ts";
import { TaskStore } from "../../src/persistence/task-store.ts";
import { DeploymentDrain } from "../../src/coordinator/deployment-drain.ts";
import { createControlPlaneHandler } from "../../src/control-plane/handler.ts";
import { digestAttemptCredential } from "../../src/attempt-credential.ts";

test("management requires its own credential and only returns safe operator data", async ({
  request,
}, testInfo) => {
  const database = openFactoryDatabase(":memory:");
  const store = new TaskStore(database);
  store.createTask("task-control", {
    source: "cli",
    title: "Inspect board resize",
    description: "Synthetic task",
    complexity: "S",
    taskTypes: ["Bug"],
  });
  store.reserveNextWorkOrder(
    "attempt-control",
    digestAttemptCredential("synthetic-private-attempt-credential"),
    "software",
  );
  database.$client
    .prepare(
      "INSERT INTO cloud_conversations(id,source_ref,agent_name,config_snapshot,environment_id,auth_actor,cloud_thread_id,status,version) VALUES(?,?,?,?,?,?,?,?,?)",
    )
    .run(
      "00000000-0000-4000-8000-000000000099",
      "synthetic-source",
      "software",
      '{"private":"do-not-publish"}',
      "synthetic-environment",
      "a".repeat(64),
      "synthetic-owned-thread",
      "running",
      1,
    );
  const drain = new DeploymentDrain(database, undefined);

  const handler = createControlPlaneHandler({
    database,
    store,
    drain,
    token: "management-secret-for-test-only-123456",
    agents: async () => [],
    connections: () => ({ slack: false, notion: false, github: "runtime", evidence: false }),
    changed: () => undefined,
  });

  const server = createServer((incoming, outgoing) => {
    void handler(incoming, outgoing, new URL(incoming.url ?? "/", "http://fixture").pathname).then(
      (handled) => {
        if (!handled) {
          outgoing.writeHead(404).end();
        }

        return null;
      },
    );
  });

  const origin = await listen(server);

  try {
    expect((await request.get(origin + "/control-plane/v1/snapshot")).status()).toBe(401);
    expect(
      (
        await request.get(origin + "/control-plane/v1/snapshot", {
          headers: { authorization: "Bearer wrong" },
        })
      ).status(),
    ).toBe(401);

    const response = await request.get(origin + "/control-plane/v1/snapshot", {
      headers: { authorization: "Bearer management-secret-for-test-only-123456" },
    });

    expect(response.ok()).toBe(true);
    const body = await response.text();
    expect(body).toContain("Inspect board resize");
    expect(body).toContain("00000000-0000-4000-8000-000000000099");
    expect(body).not.toContain("do-not-publish");
    expect(body).not.toMatch(
      /credentialDigest|credential_digest|authActor|auth_actor|snapshot_json|management-secret/,
    );
    expect(
      (
        await request.post(origin + "/control-plane/v1/actions", {
          headers: { authorization: "Bearer management-secret-for-test-only-123456" },
          data: { action: "pause" },
        })
      ).status(),
    ).toBe(401);

    const pause = await request.post(origin + "/control-plane/v1/actions", {
      headers: {
        authorization: "Bearer management-secret-for-test-only-123456",
        "x-factory-actor": "operator@example.com",
      },
      data: { action: "pause" },
    });

    expect(pause.ok()).toBe(true);
    expect(drain.status().draining).toBe(true);
    expect(drain.status().activeAttempts).toBe(1);
    store.finishSoftwareAttempt("task-control", "attempt-control", { outcome: "failed" });
    const blocked = store.getTask("task-control");

    const headers = {
      authorization: "Bearer management-secret-for-test-only-123456",
      "x-factory-actor": "operator@example.com",
    };

    const stale = await request.post(origin + "/control-plane/v1/actions", {
      headers,
      data: { action: "retry-software", taskId: "task-control", expectedVersion: 2 },
    });

    expect(stale.status()).toBe(409);

    const retried = await request.post(origin + "/control-plane/v1/actions", {
      headers,
      data: { action: "retry-software", taskId: "task-control", expectedVersion: blocked?.version },
    });

    expect(retried.ok()).toBe(true);
    expect(store.getTask("task-control")?.state).toBe("software_queued");

    const admission = store.acceptNotionTrigger(
      {
        source: "notion",
        sourceId: "held-qa-source",
        title: "Held QA task",
        description: "Synthetic native lease",
        complexity: "S",
        taskTypes: ["Improvement"],
      },
      "In QA",
      "2026-10-14T01:00:00.000Z",
    );

    if (admission.outcome !== "accepted") {
      throw new Error("Fixture admission failed");
    }

    const heldId = admission.task.id;
    store.reserveNextWorkOrder(
      "attempt-held",
      digestAttemptCredential("synthetic-held-qa-credential"),
      "qa",
    );
    store.finishQaAttempt(heldId, "attempt-held", {
      outcome: "blocked",
      summary: "Native evidence failed",
      blockingReason: "Fixture retains a native lease",
      checks: [],
      repositories: [],
      evidencePackage: { status: "unavailable", warnings: ["Synthetic held lease"] },
    });
    const time = new Date().toISOString();
    database.$client
      .prepare(
        "INSERT INTO reusable_workers(worker_id,instance_id,state,generation,updated_at) VALUES(?,?,?,?,?)",
      )
      .run("slot-1", "i-fixture", "quarantined", 1, time);
    database.$client
      .prepare(
        "INSERT INTO qa_session_bindings(conversation_id,source_ref,config_snapshot,agent_name) VALUES(?,?,?,?)",
      )
      .run("held-conversation", "held-source", "{}", "qa");
    database.$client
      .prepare(
        "INSERT INTO qa_session_leases(id,worker_id,generation,kind,task_attempt_id,conversation_id,source_ref,config_snapshot,expected_version,credential_digest,status,fetched,warm_boot,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      )
      .run(
        "held-lease",
        "slot-1",
        1,
        "structured-qa",
        "attempt-held",
        "held-conversation",
        "held-source",
        "{}",
        0,
        digestAttemptCredential("held"),
        "blocked",
        1,
        0,
        time,
      );

    const held = await request.post(origin + "/control-plane/v1/actions", {
      headers,
      data: {
        action: "retry-software",
        taskId: heldId,
        expectedVersion: store.getTask(heldId)?.version,
      },
    });

    expect(held.status()).toBe(409);
    expect(store.getTask(heldId)?.state).toBe("blocked");

    const heldQa = await request.post(origin + "/control-plane/v1/actions", {
      headers,
      data: {
        action: "retry-qa",
        taskId: heldId,
        expectedVersion: store.getTask(heldId)?.version,
      },
    });

    expect(heldQa.status()).toBe(409);

    const detail = await request.get(origin + `/control-plane/v1/tasks/${heldId}`, { headers });

    expect(detail.ok()).toBe(true);
    const detailBody = await detail.text();
    expect(JSON.parse(detailBody)).toMatchObject({
      task: {
        id: heldId,
        state: "blocked",
        canRetrySoftware: false,
        canRetryQa: false,
        reportOutcome: "blocked",
      },
      attempts: [{ id: "attempt-held", workType: "qa", quarantined: false }],
      reports: [
        {
          attemptId: "attempt-held",
          outcome: "blocked",
          blockingReason: "Fixture retains a native lease",
          packageStatus: "unavailable",
          warnings: ["Synthetic held lease"],
        },
      ],
    });
    expect(detailBody).not.toMatch(/credential|config_snapshot|configSnapshot/);
    expect(
      (await request.get(origin + "/control-plane/v1/tasks/absent-task", { headers })).status(),
    ).toBe(404);
    expect((await request.get(origin + "/not-control-plane", { headers })).status()).toBe(404);
    await testInfo.attach("operator-contract", {
      body: Buffer.from(body),
      contentType: "application/json",
    });
  } finally {
    await close(server);
    database.$client.close();
  }
});

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = v.parse(v.object({ port: v.number() }), server.address());

  return `http://127.0.0.1:${address.port}`;
}

async function close(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) =>
    server.close((error) => {
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    }),
  );
}
