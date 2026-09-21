import { describe, expect, it, vi } from "vitest";
import type { QaWorkerProcessInput } from "../dispatcher/local-qa-process-launcher.ts";
import type { OutputCommandRunner } from "./command-runner.ts";
import { CommandQaAgent, parseQaWorkerInput, runQaWorker, type QaAgent } from "./qa-worker.ts";

describe("QA worker", () => {
  it.each(["passed", "failed", "blocked"] as const)("posts the %s outcome", async (outcome) => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 200 }));

    await runQaWorker(qaInput(), {
      agent: new StaticQaAgent(outcome),
      fetch: fetchMock,
    });

    expect(fetchMock).toHaveBeenCalledWith(`http://coordinator.test/${outcome}`, {
      method: "POST",
    });
  });

  it("reports an agent exception as blocked", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 200 }));

    await runQaWorker(qaInput(), {
      agent: {
        run: () => {
          throw new Error("browser unavailable");
        },
      },
      fetch: fetchMock,
    });

    expect(fetchMock).toHaveBeenCalledWith("http://coordinator.test/blocked", {
      method: "POST",
    });
  });

  it("rejects a coordinator error", async () => {
    await expect(
      runQaWorker(qaInput(), {
        agent: new StaticQaAgent("passed"),
        fetch: vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 409 })),
      }),
    ).rejects.toThrow("Coordinator rejected QA worker result with status 409");
  });

  it("parses command outcomes and treats invalid output as blocked", async () => {
    const runner = new RecordingOutputCommandRunner([
      JSON.stringify({ outcome: "failed" }),
      "not-json",
    ]);

    const agent = new CommandQaAgent("qa-command", ["--json"], runner);

    await expect(agent.run(qaInput())).resolves.toBe("failed");
    await expect(agent.run(qaInput())).resolves.toBe("blocked");
    expect(runner.calls).toEqual([
      ["qa-command", ["--json"], JSON.stringify(qaInput().request)],
      ["qa-command", ["--json"], JSON.stringify(qaInput().request)],
    ]);
  });

  it("parses process input", () => {
    expect(parseQaWorkerInput(JSON.stringify(qaInput()))).toEqual(qaInput());
  });
});

class StaticQaAgent implements QaAgent {
  private readonly outcome: "passed" | "failed" | "blocked";

  constructor(outcome: "passed" | "failed" | "blocked") {
    this.outcome = outcome;
  }

  async run(): Promise<"passed" | "failed" | "blocked"> {
    return this.outcome;
  }
}

type CommandCall = readonly [string, readonly string[], string];

class RecordingOutputCommandRunner implements OutputCommandRunner {
  readonly calls: CommandCall[] = [];
  private readonly outputs: Array<string | null>;

  constructor(outputs: Array<string | null>) {
    this.outputs = outputs;
  }

  async run(): Promise<boolean> {
    return true;
  }

  async read(executable: string, args: readonly string[], input: string): Promise<string | null> {
    this.calls.push([executable, args, input]);

    return this.outputs.shift() ?? null;
  }
}

function qaInput(): QaWorkerProcessInput {
  return {
    runtimeSelection: {
      client: "local",
      backend: "staging",
    },
    artifactDirectory: "/artifacts/task-task-1/attempt-qa-attempt-1",
    request: {
      attemptId: "qa-attempt-1",
      claim: {
        id: "qa-queue-1",
        taskId: "task-1",
        workType: "qa",
        status: "claimed",
        claimId: "claim-1",
        createdAt: "2026-04-20T10:00:00Z",
        claimedAt: "2026-04-20T10:00:00Z",
        consumedAt: null,
        taskVersion: 5,
      },
      task: {
        id: "task-1",
        source: "notion",
        sourceId: "notion-page-1",
        title: "Repair board loading",
        summary: "Board requests fail",
        description: "Cards must load.",
        complexity: "S",
        side: "Front",
        taskTypes: ["Bug"],
        pullRequestBranch: "factory/task-1",
        pullRequestUrl: "https://github.com/product/client/pull/42",
        state: "qa_queued",
        version: 5,
        queueEntry: { id: "qa-queue-1", workType: "qa" },
        activeAttempt: null,
        createdAt: "2026-04-20T10:00:00Z",
        updatedAt: "2026-04-20T10:00:00Z",
      },
    },
    resultUrls: {
      passed: "http://coordinator.test/passed",
      failed: "http://coordinator.test/failed",
      blocked: "http://coordinator.test/blocked",
    },
  };
}
