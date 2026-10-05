import { describe, expect, it, vi } from "vitest";
import * as v from "valibot";
import type {
  QaAgentInput,
  QaWorkerProcessInput,
} from "../dispatcher/local-qa-process-launcher.ts";
import type { OutputCommandRunner } from "./command-runner.ts";
import type { FinalizedQaArtifacts } from "./qa-artifacts.ts";
import type { QaAgentReport, QaReport } from "./qa-report.ts";
import { CommandQaAgent, parseQaWorkerInput, runQaWorker, type QaAgent } from "./qa-worker.ts";
import { CodexStructuredQaAdapter } from "./adapters/structured-qa.ts";

describe("QA worker", () => {
  // An invocation failure and an invalid reply must remain distinguishable in
  // the delivered report, without publishing private exception/reply contents.
  it.each([
    {
      stage: "invocation",
      invoke: async () => {
        throw new Error("PRIVATE_CREDENTIAL");
      },
      reason:
        "The QA agent invocation failed before producing a reply. Check the Codex configuration and execution environment.",
    },
    {
      stage: "report",
      invoke: async () => '{"outcome":"passed","summary":"Synthetic QA","blockingReason":null}',
      reason: "The QA agent reply or check journal could not be validated.",
    },
  ])("publishes a safe $stage failure reason for saved-thread QA", async ({ invoke, reason }) => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 200 }));

    const agent = new CodexStructuredQaAdapter(
      { prepare: async () => ({ agentPath: "/synthetic/workspace", repositories: {} }) },
      { resolve: () => ({ web: { url: "http://web.test" }, api: { url: "http://api.test" } }) },
      "QA",
      "codex",
      undefined,
      undefined,
      { enabled: [], disabled: [] },
      undefined,
      async () => {
        throw new Error("PRIVATE_CREDENTIAL");
      },
      undefined,
      [],
      invoke,
    );

    await runQaWorker(qaInput(), {
      agent,
      fetch: fetchMock,
      finalizeArtifacts: passthroughFinalizer,
    });
    const body = v.parse(v.string(), fetchMock.mock.calls[0]?.[1]?.body);
    expect(JSON.parse(body)).toMatchObject({ outcome: "blocked", blockingReason: reason });
    expect(body).not.toContain("PRIVATE_CREDENTIAL");
  });

  it.each(["passed", "failed", "blocked"] as const)("posts the %s outcome", async (outcome) => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 200 }));

    await runQaWorker(qaInput(), {
      agent: new StaticQaAgent(outcome),
      fetch: fetchMock,
      finalizeArtifacts: passthroughFinalizer,
    });

    expect(fetchMock).toHaveBeenCalledWith(`http://coordinator.test/${outcome}`, {
      method: "POST",
      headers: {
        authorization: "Bearer worker-token",
        "content-type": "application/json",
      },
      body: JSON.stringify(qaReport(outcome)),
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
      finalizeArtifacts: passthroughFinalizer,
    });

    expect(fetchMock).toHaveBeenCalledWith("http://coordinator.test/blocked", {
      method: "POST",
      headers: {
        authorization: "Bearer worker-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        outcome: "blocked",
        summary: "The QA agent failed before producing a valid report.",
        blockingReason: "The QA agent failed before producing a valid report.",
        checks: [],
        repositories: [],
        evidencePackage: evidencePackage("complete"),
      }),
    });
  });

  it("rejects a coordinator error", async () => {
    await expect(
      runQaWorker(qaInput(), {
        agent: new StaticQaAgent("passed"),
        fetch: vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 409 })),
        finalizeArtifacts: passthroughFinalizer,
      }),
    ).rejects.toThrow("Coordinator rejected QA worker result with status 409");
  });

  it("keeps the result credential out of the agent input", async () => {
    let received: QaAgentInput | null = null;

    await runQaWorker(qaInput(), {
      agent: {
        run: async (input) => {
          received = input;

          return qaAgentReport("passed");
        },
      },
      fetch: vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 200 })),
      finalizeArtifacts: passthroughFinalizer,
    });

    expect(received).not.toHaveProperty("authorization");
  });

  it("parses command outcomes and treats invalid output as blocked", async () => {
    const runner = new RecordingOutputCommandRunner([
      JSON.stringify(qaAgentReport("failed")),
      "not-json",
    ]);

    const agent = new CommandQaAgent("qa-command", ["--json"], runner);

    await expect(agent.run(qaInput())).resolves.toEqual(qaAgentReport("failed"));
    await expect(agent.run(qaInput())).resolves.toMatchObject({
      outcome: "blocked",
      blockingReason: "The QA command did not return a valid report.",
    });
    expect(runner.calls).toEqual([
      ["qa-command", ["--json"], JSON.stringify(qaInput())],
      ["qa-command", ["--json"], JSON.stringify(qaInput())],
    ]);
  });

  it("parses process input", () => {
    expect(parseQaWorkerInput(JSON.stringify(qaInput()))).toEqual(qaInput());
  });

  it("uses the evidence gate result without replacing a failed verdict", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 200 }));
    const blockedForEvidence = qaReport("blocked");

    await runQaWorker(qaInput(), {
      agent: new StaticQaAgent("passed"),
      fetch: fetchMock,
      finalizeArtifacts: async (_input, verdict) => ({
        ...(await passthroughFinalizer(_input, verdict)),
        deliveryReport: blockedForEvidence,
      }),
    });

    expect(fetchMock).toHaveBeenCalledWith("http://coordinator.test/blocked", {
      method: "POST",
      headers: {
        authorization: "Bearer worker-token",
        "content-type": "application/json",
      },
      body: JSON.stringify(blockedForEvidence),
    });
  });

  it("quiesces descendants before artifact finalization and delivery", async () => {
    const order: string[] = [];

    await runQaWorker(qaInput(), {
      agent: new StaticQaAgent("passed"),
      quiesce: async () => {
        order.push("quiesce");
      },
      finalizeArtifacts: async (input, verdict) => {
        order.push("finalize");

        return passthroughFinalizer(input, verdict);
      },
      fetch: vi.fn<typeof fetch>().mockImplementation(async () => {
        order.push("deliver");

        return new Response(null, { status: 200 });
      }),
    });

    expect(order).toEqual(["quiesce", "finalize", "deliver"]);
  });

  it.each(["passed", "failed"] as const)(
    "blocks a %s verdict without artifact pointers when cleanup fails",
    async (outcome) => {
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValue(new Response(null, { status: 200 }));

      const finalizeArtifacts = vi.fn<typeof passthroughFinalizer>(passthroughFinalizer);

      const removeArtifacts = vi.fn<(artifactDirectory: string) => Promise<void>>(
        async () => undefined,
      );

      await expect(
        runQaWorker(qaInput(), {
          agent: new StaticQaAgent(outcome),
          fetch: fetchMock,
          quiesce: async () => {
            throw new Error("sensitive cleanup details");
          },
          finalizeArtifacts,
          removeArtifacts,
        }),
      ).rejects.toThrow("QA process group could not be quiesced");

      expect(removeArtifacts).toHaveBeenCalledWith("/artifacts/task-task-1/attempt-qa-attempt-1");
      expect(finalizeArtifacts).not.toHaveBeenCalled();
      expect(fetchMock).toHaveBeenCalledWith("http://coordinator.test/blocked", {
        method: "POST",
        headers: {
          authorization: "Bearer worker-token",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          outcome: "blocked",
          summary:
            "QA evidence is unavailable because the factory could not establish a stable artifact boundary.",
          blockingReason:
            "QA evidence is unavailable because the factory could not establish a stable artifact boundary.",
          checks: [],
          repositories: [],
          evidencePackage: {
            status: "unavailable",
            warnings: ["The factory could not safely finalize the QA evidence package."],
          },
        }),
      });
      expect(JSON.stringify(fetchMock.mock.calls)).not.toContain("sensitive cleanup details");
    },
  );

  it("delivers the unavailable evidence contract when artifact removal fails", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 200 }));

    await expect(
      runQaWorker(qaInput(), {
        agent: new StaticQaAgent("blocked"),
        fetch: fetchMock,
        quiesce: async () => {
          throw new Error("cleanup failed");
        },
        finalizeArtifacts: vi.fn<typeof passthroughFinalizer>(passthroughFinalizer),
        removeArtifacts: async () => {
          throw new Error("removal failed");
        },
      }),
    ).rejects.toThrow("QA process group could not be quiesced");

    const body = fetchMock.mock.calls[0]?.[1]?.body;

    expect(body).toContain('"status":"unavailable"');
    expect(body).not.toContain("artifactDirectory");
    expect(body).not.toContain("report.json");
    expect(body).not.toContain("manifest.json");
  });

  it.each(["failed", "blocked"] as const)(
    "preserves a %s verdict when evidence finalization crashes",
    async (outcome) => {
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValue(new Response(null, { status: 200 }));

      await runQaWorker(qaInput(), {
        agent: new StaticQaAgent(outcome),
        fetch: fetchMock,
        finalizeArtifacts: async () => {
          throw new Error("disk unavailable");
        },
      });

      expect(fetchMock).toHaveBeenCalledWith(`http://coordinator.test/${outcome}`, {
        method: "POST",
        headers: {
          authorization: "Bearer worker-token",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          ...qaAgentReport(outcome),
          evidencePackage: evidencePackage("incomplete"),
        }),
      });
    },
  );
});

async function passthroughFinalizer(
  _input: QaWorkerProcessInput,
  verdict: QaAgentReport,
): Promise<FinalizedQaArtifacts> {
  return {
    deliveryReport: {
      ...verdict,
      evidencePackage: evidencePackage("complete"),
    },
    manifest: {
      schemaVersion: 1,
      taskId: "task-1",
      attemptId: "qa-attempt-1",
      generatedAt: "2026-04-20T10:02:00.000Z",
      artifacts: [],
      reportFiles: {
        "report.json": { bytes: 0, sha256: "0".repeat(64) },
        "report.md": { bytes: 0, sha256: "0".repeat(64) },
      },
    },
    report: {
      schemaVersion: 1,
      generatedAt: "2026-04-20T10:02:00.000Z",
      task: {
        id: "task-1",
        title: "Repair board loading",
        pullRequests: [
          {
            repository: "client",
            branch: "factory/task-1",
            url: "https://github.com/example-org/client/pull/42",
          },
        ],
      },
      attempt: {
        id: "qa-attempt-1",
        mode: "frontend",
        runtime: { client: "local", backend: "staging" },
      },
      verdict,
      repositories: verdict.repositories,
      checks: [],
      evidence: { status: "complete", warnings: [] },
    },
  };
}

class StaticQaAgent implements QaAgent {
  private readonly report: QaAgentReport;

  constructor(outcome: "passed" | "failed" | "blocked") {
    this.report = qaAgentReport(outcome);
  }

  async run(): Promise<QaAgentReport> {
    return this.report;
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
    authorization: { bearerToken: "worker-token" },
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
        externalId: "ECM-42",
        title: "Repair board loading",
        summary: "Board requests fail",
        description: "Cards must load.",
        complexity: "S",
        taskTypes: ["Bug"],
        pullRequests: [
          {
            repository: "client",
            branch: "factory/task-1",
            url: "https://github.com/example-org/client/pull/42",
          },
        ],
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

function qaReport(outcome: "passed" | "failed" | "blocked"): QaReport {
  return {
    ...qaAgentReport(outcome),
    evidencePackage: evidencePackage("complete"),
  };
}

function qaAgentReport(outcome: "passed" | "failed" | "blocked"): QaAgentReport {
  return {
    outcome,
    summary: `QA ${outcome}.`,
    blockingReason: outcome === "blocked" ? "QA was blocked." : null,
    repositories: [],
    checks: [
      {
        checkId: "task-check",
        name: "Task check",
        status: outcome,
        expected: "Cards load.",
        observed: `QA ${outcome}.`,
        evidence: [],
        startedAt: "2026-04-20T10:00:00.000Z",
        completedAt: "2026-04-20T10:01:00.000Z",
      },
    ],
  };
}

function evidencePackage(status: "complete" | "incomplete"): QaReport["evidencePackage"] {
  return {
    status,
    warnings:
      status === "incomplete" ? ["The factory could not finalize the QA evidence package."] : [],
    directory: "/artifacts/task-task-1/attempt-qa-attempt-1",
    report: "report.json",
    manifest: "manifest.json",
  };
}
