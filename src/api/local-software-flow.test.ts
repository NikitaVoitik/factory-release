import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { runCli } from "../cli/run-cli.ts";
import {
  LocalDispatcher,
  type LaunchRequest,
  type WorkerAuthorization,
  type WorkerHandle,
  type WorkerLauncher,
} from "../dispatcher/local-dispatcher.ts";
import { CoordinatorRunner } from "../coordinator/coordinator-runner.ts";
import { LocalQaProcessLauncher } from "../dispatcher/local-qa-process-launcher.ts";
import {
  LocalSoftwareProcessLauncher,
  type WorkerExit,
} from "../dispatcher/local-software-process-launcher.ts";
import type { NotionTaskStatus } from "../notion/notion-task-source.ts";
import { openFactoryDatabase } from "../persistence/database.ts";
import { TaskStore } from "../persistence/task-store.ts";
import { createCoordinatorServer } from "./coordinator-server.ts";

describe("local software and QA flow", () => {
  it("moves a task through separate software and QA processes", async () => {
    const directory = mkdtempSync(join(tmpdir(), "product-factory-process-flow-"));
    const database = openFactoryDatabase(join(directory, "factory.sqlite"));

    const store = new TaskStore(
      database,
      createIdSequence(["software-queue-1", "claim-1", "qa-queue-1", "claim-2"]),
      () => "2026-04-20T10:00:00Z",
    );

    const softwareLauncher = new DelegatingLauncher();
    const qaLauncher = new DelegatingLauncher();

    const dispatcher = new LocalDispatcher(
      store,
      softwareLauncher,
      qaLauncher,
      createIdSequence(["software-attempt-1", "qa-attempt-1"]),
    );

    const runnerErrors: Error[] = [];
    const notionPrepped = deferred<void>();
    const notionPageId = "12345678-1234-1234-1234-123456789abc";
    const notionUpdates: NotionTaskStatus[] = [];

    const notion = {
      fetchTask: async () => ({
        source: "notion" as const,
        sourceId: notionPageId,
        title: "Implement through a child process",
        description: "Prove the local process boundary.",
        complexity: "S" as const,
        taskTypes: [],
      }),
      pollTriggers: async () =>
        notionUpdates.flatMap((status, index) =>
          status === "Prepped"
            ? [
                {
                  pageId: notionPageId,
                  status: "Prepped" as const,
                  editedAt: new Date(Date.parse("2026-04-20T10:00:00.000Z") + index).toISOString(),
                  pageUrl: `https://notion.so/${notionPageId}`,
                },
              ]
            : [],
        ),
      updateStatus: async (_pageId: string, status: NotionTaskStatus) => {
        notionUpdates.push(status);

        if (status === "Prepped") {
          notionPrepped.resolve();
        }
      },
    };

    const runner = new CoordinatorRunner(
      store,
      dispatcher,
      notion,
      (error) => runnerErrors.push(error),
      1_000,
      notion,
      1_000,
      undefined,
      undefined,
      { stateOf: async () => "open" as const },
    );

    store.initializeNotionPolling("2026-04-20T09:00:00.000Z");

    const server = createCoordinatorServer(
      store,
      createIdSequence(["task-1"]),
      dispatcher,
      notion,
      () => runner.wake(),
    );

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

    const address = server.address();

    if (address === null || !(address instanceof Object)) {
      throw new Error("Expected coordinator to listen on a TCP address");
    }

    const softwareWorkerExit = deferred<WorkerExit>();
    const qaWorkerExit = deferred<WorkerExit>();
    const apiUrl = addressUrl(address);

    softwareLauncher.delegate = new LocalSoftwareProcessLauncher(
      process.execPath,
      [fileURLToPath(new URL("../worker/software-worker-main.ts", import.meta.url))],
      apiUrl,
      {
        ...process.env,
        FACTORY_SOFTWARE_AGENT_EXECUTABLE: process.execPath,
        FACTORY_SOFTWARE_AGENT_ARGS: JSON.stringify([
          "-e",
          `process.stdin.resume(); process.stdin.on("end", () => console.log(${JSON.stringify(
            JSON.stringify({
              publications: [
                {
                  repository: "client",
                  branch: "factory/task-1",
                  url: "https://github.com/example-org/client/pull/42",
                },
              ],
            }),
          )}))`,
        ]),
      },
      softwareWorkerExit.resolve,
    );
    qaLauncher.delegate = new LocalQaProcessLauncher(
      process.execPath,
      [fileURLToPath(new URL("../worker/qa-worker-main.ts", import.meta.url))],
      apiUrl,
      { client: "local", backend: "staging" },
      {
        ...process.env,
        FACTORY_QA_AGENT_EXECUTABLE: process.execPath,
        FACTORY_QA_ARTIFACT_ROOT: join(directory, "artifacts"),
        FACTORY_QA_AGENT_ARGS: JSON.stringify([
          "-e",
          [
            'const fs = require("node:fs");',
            'const path = require("node:path");',
            "process.stdin.resume();",
            'process.stdin.on("end", () => {',
            '  for (const directory of ["screenshots", "video"]) {',
            "    fs.mkdirSync(path.join(process.env.FACTORY_QA_ARTIFACT_DIR, directory), { recursive: true });",
            "  }",
            '  fs.writeFileSync(path.join(process.env.FACTORY_QA_ARTIFACT_DIR, "screenshots", "process.png"), "image");',
            '  fs.writeFileSync(path.join(process.env.FACTORY_QA_ARTIFACT_DIR, "video", "process.webm"), "video");',
            `  console.log(${JSON.stringify(
              JSON.stringify({
                outcome: "passed",
                summary: "The process boundary worked.",
                blockingReason: null,
                repositories: [],
                checks: [
                  {
                    checkId: "process-boundary",
                    name: "Process boundary",
                    status: "passed",
                    expected: "The QA subprocess reports its result.",
                    observed: "The result reached the coordinator.",
                    evidence: ["screenshots/process.png"],
                    startedAt: "2026-04-20T10:00:00.000Z",
                    completedAt: "2026-04-20T10:01:00.000Z",
                  },
                ],
              }),
            )});`,
            "});",
          ].join("\n"),
        ]),
      },
      qaWorkerExit.resolve,
    );

    try {
      const created = await fetch(`${apiUrl}/tasks/notion`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          url: `https://notion.so/${notionPageId.replaceAll("-", "")}`,
        }),
      });

      expect(created.status).toBe(201);
      await expect(softwareWorkerExit.promise).resolves.toEqual({ code: 0, signal: null });
      await notionPrepped.promise;
      expect(store.getTask("task-1")?.state).toBe("prepped");
      expect(store.getQueuedEntries()).toEqual([]);
      await runner.pollNotion();
      await expect(qaWorkerExit.promise).resolves.toEqual({ code: 0, signal: null });

      const completed = await fetch(`${apiUrl}/tasks/task-1`);

      expect(completed.status).toBe(200);
      await expect(completed.json()).resolves.toMatchObject({
        task: {
          id: "task-1",
          state: "qa_passed",
          queueEntry: null,
          activeAttempt: null,
        },
      });

      const reportResponse = await fetch(`${apiUrl}/tasks/task-1/qa-report`);

      expect(reportResponse.status).toBe(200);
      await expect(reportResponse.json()).resolves.toMatchObject({
        attemptId: "qa-attempt-1",
        taskId: "task-1",
        report: {
          outcome: "passed",
          summary: "The process boundary worked.",
          checks: [{ checkId: "process-boundary", status: "passed" }],
          evidencePackage: {
            status: "complete",
            warnings: [],
            directory: join(directory, "artifacts", "task-task-1", "attempt-qa-attempt-1"),
            report: "report.json",
            manifest: "manifest.json",
          },
        },
      });

      const cliOutput: string[] = [];

      await runCli(["task", "qa-report", "task-1"], {
        apiUrl,
        fetch,
        readFile: () => "",
        write: (value) => cliOutput.push(value),
      });
      expect(cliOutput).toHaveLength(1);
      expect(cliOutput[0]).toContain('"summary":"The process boundary worked."');
      expect(notionUpdates).toEqual(["Prepped", "In review"]);
      expect(runnerErrors).toEqual([]);

      const receiptDirectory = join(process.cwd(), "test-results", "notion-qa-handoff");
      mkdirSync(receiptDirectory, { recursive: true, mode: 0o700 });
      writeFileSync(
        join(receiptDirectory, `${randomUUID()}.json`),
        JSON.stringify({
          softwareAttempt: "software-attempt-1",
          qaAttempt: "qa-attempt-1",
          statuses: notionUpdates,
          outcome: "qa_passed",
        }),
        { mode: 0o600 },
      );
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) {
            reject(error);

            return;
          }

          resolve();
        });
      });
      database.$client.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

class DelegatingLauncher implements WorkerLauncher {
  delegate: WorkerLauncher | null = null;

  async launch(request: LaunchRequest, authorization: WorkerAuthorization): Promise<WorkerHandle> {
    if (!this.delegate) {
      throw new Error("Software launcher is not configured");
    }

    return this.delegate.launch(request, authorization);
  }
}

interface Deferred<Value> {
  readonly promise: Promise<Value>;
  readonly resolve: (value: Value) => void;
}

function deferred<Value>(): Deferred<Value> {
  let resolvePromise: ((value: Value) => void) | undefined;

  const promise = new Promise<Value>((resolve) => {
    resolvePromise = resolve;
  });

  if (!resolvePromise) {
    throw new Error("Deferred promise did not expose its resolver");
  }

  return { promise, resolve: resolvePromise };
}

function addressUrl(address: AddressInfo): string {
  return `http://127.0.0.1:${address.port}`;
}

function createIdSequence(ids: readonly string[]): () => string {
  let index = 0;

  return () => {
    const id = ids[index];

    if (!id) {
      throw new Error("Test requested more IDs than provided");
    }

    index += 1;

    return id;
  };
}
