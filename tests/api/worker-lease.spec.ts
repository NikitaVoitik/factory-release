import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, test } from "@playwright/test";
import * as v from "valibot";

const execute = promisify(execFile);

const databaseModule = new URL("../../src/persistence/database.ts", import.meta.url).href;

const storeModule = new URL("../../src/persistence/task-store.ts", import.meta.url).href;

const credentialModule = new URL("../../src/attempt-credential.ts", import.meta.url).href;

const stageSchema = v.object({
  state: v.string(),
  attemptId: v.string(),
  generation: v.number(),
  nextState: v.string(),
  tokenAccepted: v.boolean(),
});

type LeaseStage = v.InferOutput<typeof stageSchema>;

interface LeaseReceipt {
  initial?: LeaseStage;
  recovered?: LeaseStage;
  quarantined?: LeaseStage;
}

test("one worker's start intent and quarantine survive separate coordinator processes", async ({
  request: _request,
}, testInfo) => {
  const root = await mkdtemp(join(tmpdir(), "factory-worker-lease-process-"));
  const databasePath = join(root, "factory.sqlite");
  const receipt: LeaseReceipt = {};

  try {
    receipt.initial = await runLeaseStep(
      databasePath,
      `
store.registerReusableWorker("worker-1", "i-synthetic-1");
store.createTask("first", {
  source: "cli", title: "Synthetic first", description: "No user data",
  complexity: "S", taskTypes: [],
});
store.reserveNextReusableWorkOrder("worker-1", "attempt-1", digestAttemptCredential("synthetic-token"));
store.createTask("second", {
  source: "cli", title: "Synthetic second", description: "No user data",
  complexity: "S", taskTypes: [],
});
const worker = store.getReusableWorker("worker-1");
console.log(JSON.stringify({
  state: worker.state,
  attemptId: worker.attemptId,
  generation: worker.generation,
  nextState: store.getTask("second").state,
  tokenAccepted: store.authenticateAttempt("first", "attempt-1", "software", "synthetic-token"),
}));
`,
    );
    expect(receipt.initial).toMatchObject({
      state: "starting",
      attemptId: "attempt-1",
      generation: 1,
      nextState: "software_queued",
      tokenAccepted: true,
    });

    receipt.recovered = await runLeaseStep(
      databasePath,
      `
const worker = store.getReusableWorker("worker-1");
const second = store.reserveNextReusableWorkOrder(
  "worker-1", "attempt-2", digestAttemptCredential("other-synthetic-token")
);
if (second !== null) throw new Error("Ambiguous start was reassigned");
console.log(JSON.stringify({
  state: worker.state,
  attemptId: worker.attemptId,
  generation: worker.generation,
  nextState: store.getTask("second").state,
  tokenAccepted: store.authenticateAttempt("first", "attempt-1", "software", "synthetic-token"),
}));
`,
    );
    expect(receipt.recovered).toEqual(receipt.initial);

    receipt.quarantined = await runLeaseStep(
      databasePath,
      `
if (!store.quarantineReusableWorker("worker-1", "attempt-1", 1)) {
  throw new Error("Uncertain start was not quarantined");
}
const worker = store.getReusableWorker("worker-1");
console.log(JSON.stringify({
  state: worker.state,
  attemptId: worker.attemptId,
  generation: worker.generation,
  nextState: store.getTask("second").state,
  tokenAccepted: store.authenticateAttempt("first", "attempt-1", "software", "synthetic-token"),
}));
`,
    );
    expect(receipt.quarantined).toMatchObject({
      state: "quarantined",
      attemptId: "attempt-1",
      generation: 1,
      nextState: "software_queued",
      tokenAccepted: false,
    });
  } finally {
    try {
      await testInfo.attach("reusable-worker-lease-receipt", {
        body: JSON.stringify(receipt),
        contentType: "application/json",
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

async function runLeaseStep(databasePath: string, body: string) {
  const script = `
import { openFactoryDatabase } from ${JSON.stringify(databaseModule)};
import { TaskStore } from ${JSON.stringify(storeModule)};
import { digestAttemptCredential } from ${JSON.stringify(credentialModule)};
const database = openFactoryDatabase(process.env.FACTORY_LEASE_PROOF_DB);
const store = new TaskStore(database);
try {
  ${body}
} finally {
  database.$client.close();
}`;

  const { stdout } = await execute(process.execPath, ["--input-type=module", "-e", script], {
    env: { PATH: process.env.PATH, FACTORY_LEASE_PROOF_DB: databasePath },
  });

  return v.parse(stageSchema, JSON.parse(stdout));
}
