import { describe, expect, it } from "vitest";
import type { SoftwareWorkerProcessInput } from "../dispatcher/local-software-process-launcher.ts";
import {
  CommandSoftwareAgent,
  parseSoftwareWorkerInput,
  runSoftwareWorker,
  type SoftwareAgent,
} from "./software-worker.ts";
import type { PublishedSoftware } from "./software-publisher.ts";

const PUBLICATION: PublishedSoftware = {
  pullRequestBranch: "factory/task-1",
  pullRequestUrl: "https://github.com/product/client/pull/42",
};

describe("runSoftwareWorker", () => {
  it.each([
    { agent: new ResultAgent(PUBLICATION), expectedUrl: "http://coordinator/prepped" },
    { agent: new ResultAgent(null), expectedUrl: "http://coordinator/failed" },
    { agent: new FailingAgent(), expectedUrl: "http://coordinator/failed" },
  ])("reports the agent result to $expectedUrl", async ({ agent, expectedUrl }) => {
    const requests: Request[] = [];

    await runSoftwareWorker(workerInput(), {
      agent,
      fetch: async (input, init) => {
        requests.push(new Request(input, init));

        return new Response(null, { status: 200 });
      },
    });

    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe(expectedUrl);
    expect(requests[0]?.method).toBe("POST");
    expect(requests[0]?.headers.get("content-type")).toBe("application/json");
    await expect(requests[0]?.json()).resolves.toEqual(
      expectedUrl.endsWith("/prepped") ? PUBLICATION : null,
    );
  });

  it("rejects a result the coordinator did not accept", async () => {
    await expect(
      runSoftwareWorker(workerInput(), {
        agent: new ResultAgent(PUBLICATION),
        fetch: async () => new Response(null, { status: 409 }),
      }),
    ).rejects.toThrow("Coordinator rejected worker result with status 409");
  });

  it.each([
    { exitCode: 0, expected: PUBLICATION },
    { exitCode: 1, expected: null },
  ])("maps agent exit code $exitCode to $expected", async ({ exitCode, expected }) => {
    const agent = new CommandSoftwareAgent(process.execPath, [
      "-e",
      `process.stdin.resume(); process.stdin.on("end", () => {
        console.log(${JSON.stringify(JSON.stringify(PUBLICATION))});
        process.exit(${exitCode});
      })`,
    ]);

    await expect(agent.run(workerInput())).resolves.toEqual(expected);
  });

  it("parses the serialized process contract", () => {
    expect(parseSoftwareWorkerInput(JSON.stringify(workerInput()))).toEqual(workerInput());
  });
});

class ResultAgent implements SoftwareAgent {
  private readonly result: PublishedSoftware | null;

  constructor(result: PublishedSoftware | null) {
    this.result = result;
  }

  async run(): Promise<PublishedSoftware | null> {
    return this.result;
  }
}

class FailingAgent implements SoftwareAgent {
  async run(): Promise<PublishedSoftware | null> {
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
        pullRequestBranch: PUBLICATION.pullRequestBranch,
        pullRequestUrl: PUBLICATION.pullRequestUrl,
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
