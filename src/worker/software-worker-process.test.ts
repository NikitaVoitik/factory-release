import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { LaunchRequest } from "../dispatcher/local-dispatcher.ts";
import {
  LocalSoftwareProcessLauncher,
  type WorkerExit,
} from "../dispatcher/local-software-process-launcher.ts";

describe("local software worker process", () => {
  it("waits for the durable start signal and reports a successful agent", async () => {
    const resultPaths: string[] = [];
    const authorizationHeaders: Array<string | undefined> = [];

    const callbackServer = createServer((request, response) => {
      resultPaths.push(request.url ?? "");
      authorizationHeaders.push(request.headers.authorization);
      response.writeHead(200).end();
    });

    await new Promise<void>((resolve) => callbackServer.listen(0, "127.0.0.1", resolve));

    const address = callbackServer.address();

    if (address === null || !(address instanceof Object)) {
      throw new Error("Expected callback server to listen on a TCP address");
    }

    const exit = deferred<WorkerExit>();
    const logRoot = mkdtempSync(join(tmpdir(), "product-software-logs-"));

    const launcher = new LocalSoftwareProcessLauncher(
      process.execPath,
      [fileURLToPath(new URL("./software-worker-main.ts", import.meta.url))],
      addressUrl(address),
      {
        ...process.env,
        FACTORY_SOFTWARE_AGENT_EXECUTABLE: process.execPath,
        FACTORY_SOFTWARE_AGENT_ARGS: JSON.stringify([
          "-e",
          `process.stdin.resume(); process.stdin.on("end", () => { console.error("durable diagnostic"); console.log(${JSON.stringify(
            JSON.stringify({
              publications: [
                {
                  repository: "client",
                  branch: "factory/task-1",
                  url: "https://github.com/example-org/client/pull/42",
                },
              ],
            }),
          )}); })`,
        ]),
      },
      exit.resolve,
      logRoot,
    );

    try {
      const authorization = { bearerToken: "worker-token" };
      const worker = await launcher.launch(launchRequest(), authorization);

      expect(resultPaths).toEqual([]);
      await expect(launcher.launch(launchRequest(), authorization)).rejects.toThrow(
        "The local software worker is already running",
      );

      await worker.start();
      await expect(exit.promise).resolves.toEqual({ code: 0, signal: null });
      expect(resultPaths).toEqual(["/tasks/task-1/software-attempts/attempt-1/prepped"]);
      expect(
        readFileSync(
          join(logRoot, "task-task-1", "attempt-attempt-1", "software-worker.log"),
          "utf8",
        ),
      ).toContain("durable diagnostic");
      expect(authorizationHeaders).toEqual(["Bearer worker-token"]);
    } finally {
      rmSync(logRoot, { recursive: true, force: true });
      await new Promise<void>((resolve, reject) => {
        callbackServer.close((error) => {
          if (error) {
            reject(error);

            return;
          }

          resolve();
        });
      });
    }
  });
});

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

function launchRequest(): LaunchRequest {
  return {
    attemptId: "attempt-1",
    claim: {
      id: "queue-1",
      taskId: "task-1",
      workType: "software",
      status: "claimed",
      claimId: "claim-1",
      createdAt: "2026-04-20T10:00:00Z",
      claimedAt: "2026-04-20T10:00:00Z",
      consumedAt: null,
      taskVersion: 2,
    },
    task: {
      id: "task-1",
      source: "cli",
      sourceId: null,
      externalId: null,
      title: "Test task",
      summary: null,
      description: "Do the work",
      complexity: "S",
      taskTypes: [],
      pullRequests: [],
      state: "software_queued",
      version: 2,
      queueEntry: { id: "queue-1", workType: "software" },
      activeAttempt: null,
      createdAt: "2026-04-20T10:00:00Z",
      updatedAt: "2026-04-20T10:00:00Z",
    },
  };
}
