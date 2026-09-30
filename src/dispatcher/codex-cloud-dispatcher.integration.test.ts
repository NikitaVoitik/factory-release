import { randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import * as v from "valibot";
import { CodexCloudDispatcher } from "./codex-cloud-dispatcher.ts";
import type { DispatchResult } from "./local-dispatcher.ts";
import { openFactoryDatabase } from "../persistence/database.ts";
import { TaskStore } from "../persistence/task-store.ts";
import type { CodexCloudAttempt } from "../persistence/workflow-store.ts";

interface CloudReceipt {
  readonly boundary: "fake-cli-and-gh";
  uncorroborated?: "quarantined";
  publications?: readonly ["client", "server"];
}

interface QaReservationReceipt {
  readonly software: "software_queued";
  readonly ec2: "stopped";
}

interface ConcurrentSubmissionReceipt {
  readonly boundary: "fake-cli-with-submission-barrier";
  afterOtherCoordinator?: CodexCloudAttempt["status"];
  afterReceipt?: CodexCloudAttempt["status"];
  execCalls?: number;
}

// Failure matrix at the process/API boundary:
// prompt leaked in argv/stderr; missing/mismatched list ID, URL, environment;
// lost submission response or crash before identity persistence; duplicate restart;
// pending/error/unknown status; absent, closed, foreign, or wrong-branch PR;
// partial multi-repository verification; API errors; modified task after reservation.
test("cloud submission uses stdin, restart never resubmits, and independent PR checks gate prep", async () => {
  const root = await mkdtemp(join(tmpdir(), "factory-cloud-"));
  const dbPath = join(root, "factory.sqlite");
  const listPath = join(root, "list.json");
  const ghPath = join(root, "github.json");
  const cliReceiptPath = join(root, "cli-receipt.json");
  const cli = join(root, "codex");
  const gh = join(root, "gh");
  let database = openFactoryDatabase(dbPath);
  const receipt: CloudReceipt = { boundary: "fake-cli-and-gh" };

  try {
    await writeFile(listPath, JSON.stringify({ tasks: [], cursor: null }));
    await writeFile(ghPath, "{}");
    await writeFile(
      cli,
      `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] !== "cloud") process.exit(2);
if (args[1] === "list") { process.stdout.write(fs.readFileSync(${JSON.stringify(listPath)})); process.exit(0); }
if (args[1] !== "exec") process.exit(2);
let prompt = "";
process.stdin.on("data", chunk => prompt += chunk);
process.stdin.on("end", () => {
  fs.writeFileSync(${JSON.stringify(cliReceiptPath)}, JSON.stringify({args, promptLength: prompt.length, viaStdin: prompt.includes("PRIVATE-SENTINEL")}));
  process.stdout.write("https://chatgpt.com/codex/tasks/cloud-123\\n");
});
`,
    );
    await writeFile(
      gh,
      `#!/usr/bin/env node
const fs = require("node:fs");
const entries = JSON.parse(fs.readFileSync(${JSON.stringify(ghPath)}, "utf8"));
const endpoint = process.argv.at(-1);
if (!endpoint.startsWith("repos/example-org/")) process.exit(2);
process.stdout.write(JSON.stringify([entries[endpoint.split("/")[2]] ?? []]));
`,
    );
    await chmod(cli, 0o700);
    await chmod(gh, 0o700);
    const store = new TaskStore(database);

    const options = {
      environmentId: "env-synthetic",
      baseBranch: "main",
      codexExecutable: cli,
      githubExecutable: gh,
      qaDispatcher: { dispatchNext: async () => ({ type: "queue_empty" as const }) },
    };

    store.createTask("unconfirmed", {
      source: "cli",
      title: "First synthetic task",
      description: "PRIVATE-SENTINEL-one",
      complexity: "S",
      taskTypes: [],
    });
    const started = await new CodexCloudDispatcher(store, options).dispatchNext();
    expect(started.type).toBe("started");

    if (started.type !== "started") {
      throw new Error("No software attempt");
    }

    const cliReceipt = v.parse(
      v.object({
        args: v.array(v.string()),
        promptLength: v.number(),
        viaStdin: v.boolean(),
      }),
      JSON.parse(await readFile(cliReceiptPath, "utf8")),
    );

    expect(cliReceipt.args).toEqual([
      "cloud",
      "exec",
      "--env",
      "env-synthetic",
      "--branch",
      "main",
    ]);
    expect(cliReceipt.args.join(" ")).not.toContain("PRIVATE-SENTINEL");
    expect(cliReceipt.viaStdin).toBe(true);
    expect(store.getCloudAttempt(started.attemptId)?.status).toBe("quarantined");
    database.$client.close();
    database = openFactoryDatabase(dbPath);
    const restarted = new TaskStore(database);
    expect(await new CodexCloudDispatcher(restarted, options).dispatchNext()).toEqual({
      type: "queue_empty",
    });
    expect(restarted.getTask("unconfirmed")?.state).toBe("implementing");
    receipt.uncorroborated = "quarantined";

    restarted.createTask("confirmed", {
      source: "cli",
      title: "Cross-repo synthetic task",
      description: "PRIVATE-SENTINEL-two",
      complexity: "S",
      taskTypes: [],
    });
    await writeFile(
      listPath,
      JSON.stringify({
        tasks: [
          {
            id: "cloud-123",
            url: "https://chatgpt.com/codex/tasks/cloud-123",
            status: "pending",
            environment_id: "env-synthetic",
          },
        ],
        cursor: null,
      }),
    );
    const second = await new CodexCloudDispatcher(restarted, options).dispatchNext();
    expect(second.type).toBe("started");

    if (second.type !== "started") {
      throw new Error("No second attempt");
    }

    expect(restarted.getCloudAttempt(second.attemptId)?.status).toBe("submitted");
    const branch = `factory/codex-${second.attemptId}`;
    await writeFile(
      listPath,
      JSON.stringify({
        tasks: [
          {
            id: "cloud-123",
            url: "https://chatgpt.com/codex/tasks/cloud-123",
            status: "ready",
            environment_id: "env-synthetic",
          },
        ],
        cursor: null,
      }),
    );

    const pr = (repository: string, number: number) => ({
      html_url: `https://github.com/example-org/${repository}/pull/${number}`,
      state: "open",
      head: { ref: branch, repo: { full_name: `example-org/${repository}` } },
      base: { repo: { full_name: `example-org/${repository}` } },
    });

    await writeFile(
      ghPath,
      JSON.stringify({ client: [pr("client", 41)], server: [pr("server", 42)] }),
    );
    database.$client.close();
    database = openFactoryDatabase(dbPath);
    const completed = new TaskStore(database);
    await new CodexCloudDispatcher(completed, options).reconcile();
    expect(completed.getTask("confirmed")?.state).toBe("prepped");
    expect(
      completed
        .getTask("confirmed")
        ?.pullRequests.filter((publication) => publication.published)
        .map((publication) => publication.repository)
        .toSorted(),
    ).toEqual(["client", "server"]);
    receipt.publications = ["client", "server"];
  } finally {
    database.$client.close();

    try {
      await writeReceipt("cloud-dispatch", receipt);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
}, 30_000);

test("another coordinator cannot quarantine or resubmit an in-flight Cloud submission", async () => {
  const root = await mkdtemp(join(tmpdir(), "factory-cloud-concurrent-"));
  const databasePath = join(root, "factory.sqlite");
  const database = openFactoryDatabase(databasePath);
  const observerDatabase = openFactoryDatabase(databasePath);
  const barrier = createServer();
  let releaseResponse: ServerResponse | undefined;
  let submission: Promise<DispatchResult> | undefined;
  const receipt: ConcurrentSubmissionReceipt = { boundary: "fake-cli-with-submission-barrier" };

  const submissionEntered = new Promise<ServerResponse>((resolve) => {
    barrier.on("request", (_request, response) => {
      if (releaseResponse) {
        response.end("release");

        return;
      }

      releaseResponse = response;
      resolve(response);
    });
  });

  try {
    await new Promise<void>((resolve) => barrier.listen(0, "127.0.0.1", resolve));
    const address = v.parse(v.object({ port: v.number() }), barrier.address());

    const cli = join(root, "codex");
    const execLog = join(root, "exec-count");
    await writeFile(
      cli,
      `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] !== "cloud") process.exit(2);
if (args[1] === "list") {
  process.stdout.write(JSON.stringify({tasks: [{id: "cloud-concurrent", url: "https://chatgpt.com/codex/tasks/cloud-concurrent", status: "pending", environment_id: "env-synthetic"}], cursor: null}));
  process.exit(0);
}
if (args[1] !== "exec") process.exit(2);
fs.appendFileSync(${JSON.stringify(execLog)}, "exec\\n");
process.stdin.resume();
require("node:http").get("http://127.0.0.1:${address.port}/submission-barrier", response => {
  response.resume();
  response.on("end", () => process.stdout.write("https://chatgpt.com/codex/tasks/cloud-concurrent\\n"));
}).on("error", () => process.exit(2));
`,
    );
    await chmod(cli, 0o700);
    const store = new TaskStore(database);
    const observer = new TaskStore(observerDatabase);

    const options = {
      environmentId: "env-synthetic",
      baseBranch: "main",
      codexExecutable: cli,
      githubExecutable: join(root, "unused-gh"),
      qaDispatcher: { dispatchNext: async () => ({ type: "queue_empty" as const }) },
    };

    store.createTask("concurrent", {
      source: "cli",
      title: "Concurrent synthetic task",
      description: "Synthetic submission",
      complexity: "S",
      taskTypes: [],
    });

    submission = new CodexCloudDispatcher(store, options).dispatchNext();

    const response = await Promise.race([
      submissionEntered,
      submission.then(() => {
        throw new Error("Cloud submission finished before entering the barrier");
      }),
    ]);

    const pending = observer.getPendingCloudAttempts();
    expect(pending).toHaveLength(1);
    const [reserved] = pending;

    if (!reserved) {
      throw new Error("Cloud exec reached the barrier without a reserved attempt");
    }

    expect(reserved.status).toBe("submitting");
    const observingDispatcher = new CodexCloudDispatcher(observer, options);
    await observingDispatcher.reconcile();
    expect(await observingDispatcher.dispatchNext()).toEqual({
      type: "queue_empty",
    });
    receipt.afterOtherCoordinator = observer.getCloudAttempt(reserved.attemptId)?.status;
    response.end("release");
    const started = await submission;
    receipt.afterReceipt = observer.getCloudAttempt(reserved.attemptId)?.status;
    const execCalls = (await readFile(execLog, "utf8")).trim().split("\n");
    receipt.execCalls = execCalls.length;

    expect(execCalls).toEqual(["exec"]);
    expect(started).toMatchObject({ type: "started", attemptId: reserved.attemptId });
    expect(receipt.afterOtherCoordinator).toBe("submitting");
    expect(observer.getCloudAttempt(reserved.attemptId)).toMatchObject({
      status: "submitted",
      cloudTaskId: "cloud-concurrent",
      cloudTaskUrl: "https://chatgpt.com/codex/tasks/cloud-concurrent",
    });
    expect(observer.getPendingCloudAttempts()).toHaveLength(1);
    expect(observer.getTask("concurrent")).toMatchObject({
      state: "implementing",
      activeAttempt: { id: reserved.attemptId },
    });
  } finally {
    if (releaseResponse && !releaseResponse.writableEnded) {
      releaseResponse.end("release");
    }

    try {
      await submission;
    } finally {
      database.$client.close();
      observerDatabase.$client.close();

      try {
        if (barrier.listening) {
          await new Promise<void>((resolve, reject) => {
            barrier.close((error) => (error ? reject(error) : resolve()));
          });
        }

        await writeReceipt("concurrent-submission", receipt);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  }
}, 30_000);

test("QA-only EC2 reservation cannot consume a queued software task", async () => {
  const root = await mkdtemp(join(tmpdir(), "factory-qa-reservation-"));
  const database = openFactoryDatabase(join(root, "factory.sqlite"));

  try {
    const store = new TaskStore(database);
    store.registerReusableWorker("qa-synthetic", "i-synthetic");
    store.createTask("software-only", {
      source: "cli",
      title: "Software, not EC2 QA",
      description: "Synthetic",
      complexity: "S",
      taskTypes: [],
    });
    expect(
      store.reserveNextQaReusableWorkOrder("qa-synthetic", "qa-attempt", "1".repeat(64)),
    ).toBeNull();
    expect(store.getTask("software-only")?.state).toBe("software_queued");
    expect(store.getReusableWorker("qa-synthetic")?.state).toBe("stopped");
    await writeReceipt("qa-reservation", { software: "software_queued", ec2: "stopped" });
  } finally {
    database.$client.close();
    await rm(root, { recursive: true, force: true });
  }
});

// Retain only synthetic contract outcomes, never prompt text, argv, or database contents.
async function writeReceipt(
  name: string,
  receipt: CloudReceipt | QaReservationReceipt | ConcurrentSubmissionReceipt,
): Promise<void> {
  const directory = join(process.cwd(), "test-results", "codex-cloud-dispatch");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await writeFile(join(directory, `${name}-${randomUUID()}.json`), JSON.stringify(receipt), {
    mode: 0o600,
  });
}
