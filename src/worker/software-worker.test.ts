import { describe, expect, it } from "vitest";
import type { SoftwareWorkerProcessInput } from "../dispatcher/local-software-process-launcher.ts";
import {
  CommandSoftwareAgent,
  parseSoftwareWorkerInput,
  runSoftwareWorker,
  type SoftwareAgent,
} from "./software-worker.ts";

describe("runSoftwareWorker", () => {
  it.each([
    { agent: new ResultAgent(true), expectedUrl: "http://coordinator/prepped" },
    { agent: new ResultAgent(false), expectedUrl: "http://coordinator/failed" },
    { agent: new FailingAgent(), expectedUrl: "http://coordinator/failed" },
  ])("reports the agent result to $expectedUrl", async ({ agent, expectedUrl }) => {
    const requestedUrls: string[] = [];

    await runSoftwareWorker(workerInput(), {
      agent,
      fetch: async (input) => {
        requestedUrls.push(new Request(input).url);

        return new Response(null, { status: 200 });
      },
    });

    expect(requestedUrls).toEqual([expectedUrl]);
  });

  it("rejects a result the coordinator did not accept", async () => {
    await expect(
      runSoftwareWorker(workerInput(), {
        agent: new ResultAgent(true),
        fetch: async () => new Response(null, { status: 409 }),
      }),
    ).rejects.toThrow("Coordinator rejected worker result with status 409");
  });

  it.each([
    { exitCode: 0, expected: true },
    { exitCode: 1, expected: false },
  ])("maps agent exit code $exitCode to $expected", async ({ exitCode, expected }) => {
    const agent = new CommandSoftwareAgent(process.execPath, [
      "-e",
      `process.stdin.resume(); process.stdin.on("end", () => process.exit(${exitCode}))`,
    ]);

    await expect(agent.run(workerInput())).resolves.toBe(expected);
  });

  it("parses the serialized process contract", () => {
    expect(parseSoftwareWorkerInput(JSON.stringify(workerInput()))).toEqual(workerInput());
  });
});

class ResultAgent implements SoftwareAgent {
  private readonly result: boolean;

  constructor(result: boolean) {
    this.result = result;
  }

  async run(): Promise<boolean> {
    return this.result;
  }
}

class FailingAgent implements SoftwareAgent {
  async run(): Promise<boolean> {
    throw new Error("agent failed");
  }
}

function workerInput(): SoftwareWorkerProcessInput {
  return {
    request: {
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
        title: "Test task",
        summary: null,
        description: "Do the work",
        complexity: "S",
        side: null,
        taskTypes: [],
        pullRequestBranch: null,
        state: "software_queued",
        version: 2,
        queueEntry: { id: "queue-1", workType: "software" },
        activeAttempt: null,
        createdAt: "2026-04-20T10:00:00Z",
        updatedAt: "2026-04-20T10:00:00Z",
      },
    },
    resultUrls: {
      failed: "http://coordinator/failed",
      prepped: "http://coordinator/prepped",
    },
  };
}
