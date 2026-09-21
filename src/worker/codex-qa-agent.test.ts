import { describe, expect, it } from "vitest";
import type { QaWorkerProcessInput } from "../dispatcher/local-qa-process-launcher.ts";
import { CodexQaAgent, createQaPrompt, parseQaOutcome } from "./codex-qa-agent.ts";
import type { OutputCommandRunner } from "./command-runner.ts";
import type { PreparedRepository, SoftwareRepository } from "./git-repository.ts";
import type { RunningRuntime, RuntimeSupervisor } from "./runtime-supervisor.ts";

describe("CodexQaAgent", () => {
  it("checks out the PR branch and invokes Codex with QA MCP overrides", async () => {
    const repository = new RecordingRepository();
    const commandRunner = new RecordingOutputCommandRunner('{"outcome":"passed"}');
    const runtimeSupervisor = new StaticRuntimeSupervisor();

    const agent = new CodexQaAgent(
      repository,
      runtimeSupervisor,
      "/usr/local/bin/codex",
      "gpt-5.6-luna",
      {
        enabled: ["chrome-devtools", "node_repl"],
        disabled: ["context7"],
      },
      commandRunner,
    );

    await expect(agent.run(qaInput())).resolves.toBe("passed");
    expect(repository.requests).toEqual([
      { taskId: "task-1", pullRequestBranch: "factory/task-1" },
    ]);
    expect(commandRunner.calls).toEqual([
      {
        executable: "/usr/local/bin/codex",
        args: [
          "exec",
          "--cd",
          "/workspaces/qa-client",
          "--sandbox",
          "workspace-write",
          "--color",
          "never",
          "--model",
          "gpt-5.6-luna",
          "--config",
          "mcp_servers.chrome-devtools.enabled=true",
          "--config",
          "mcp_servers.node_repl.enabled=true",
          "--config",
          "mcp_servers.context7.enabled=false",
          "-",
        ],
        input: createQaPrompt(qaInput(), resolvedRuntime()),
      },
    ]);
    expect(runtimeSupervisor.selections).toEqual([{ client: "local", backend: "staging" }]);
    expect(runtimeSupervisor.stopCount).toBe(1);
  });

  it("blocks before repository preparation when PR context is missing", async () => {
    const input = qaInput();
    const repository = new RecordingRepository();
    const commandRunner = new RecordingOutputCommandRunner('{"outcome":"passed"}');
    const runtimeSupervisor = new StaticRuntimeSupervisor();

    const agent = new CodexQaAgent(
      repository,
      runtimeSupervisor,
      "codex",
      undefined,
      undefined,
      commandRunner,
    );

    await expect(
      agent.run({
        ...input,
        request: {
          ...input.request,
          task: {
            ...input.request.task,
            pullRequestBranch: null,
            pullRequestUrl: null,
          },
        },
      }),
    ).resolves.toBe("blocked");
    expect(repository.requests).toEqual([]);
    expect(commandRunner.calls).toEqual([]);
    expect(runtimeSupervisor.selections).toEqual([]);
  });

  it("allows an all-staging run without PR context", async () => {
    const input = qaInput();
    const repository = new RecordingRepository();
    const commandRunner = new RecordingOutputCommandRunner('{"outcome":"passed"}');
    const runtimeSupervisor = new StaticRuntimeSupervisor();

    const agent = new CodexQaAgent(
      repository,
      runtimeSupervisor,
      "codex",
      undefined,
      undefined,
      commandRunner,
    );

    await expect(
      agent.run({
        ...input,
        runtimeSelection: { client: "staging", backend: "staging" },
        request: {
          ...input.request,
          task: {
            ...input.request.task,
            pullRequestBranch: null,
            pullRequestUrl: null,
          },
        },
      }),
    ).resolves.toBe("passed");
    expect(repository.requests).toEqual([{ taskId: "task-1", pullRequestBranch: null }]);
    expect(commandRunner.calls).toHaveLength(1);
  });

  it.each([
    { output: '{"outcome":"passed"}', expected: "passed" },
    { output: '{"outcome":"failed"}', expected: "failed" },
    { output: '{"outcome":"blocked"}', expected: "blocked" },
    { output: '{"outcome":"unknown"}', expected: "blocked" },
    { output: "not-json", expected: "blocked" },
    { output: null, expected: "blocked" },
  ] as const)("maps $output to $expected", ({ output, expected }) => {
    expect(parseQaOutcome(output)).toBe(expected);
  });

  it("builds a bounded QA prompt from the task and PR snapshot", () => {
    const prompt = createQaPrompt(qaInput(), resolvedRuntime());

    expect(prompt).toContain("Task ID: task-1");
    expect(prompt).toContain("Client runtime: local");
    expect(prompt).toContain("Backend runtime: staging (server and parser together)");
    expect(prompt).toContain("Web URL: http://client.test");
    expect(prompt).toContain("API URL: http://api.test");
    expect(prompt).toContain("Parser URL: http://parser.test");
    expect(prompt).toContain("Pull request: https://github.com/product/client/pull/42");
    expect(prompt).toContain("Branch: factory/task-1");
    expect(prompt).toContain("Cards must load.");
    expect(prompt).toContain("deterministic checks");
    expect(prompt).toContain("use its diff as fallback context");
    expect(prompt).toContain("reading the diff alone cannot justify QA Passed");
    expect(prompt).toContain("origin/<branch> remote reference");
    expect(prompt).toContain("Do not update Notion, merge, commit, push");
    expect(prompt).toContain('{"outcome":"passed"}');
  });
});

class RecordingRepository implements SoftwareRepository {
  readonly requests: Array<{
    readonly taskId: string;
    readonly pullRequestBranch: string | null;
  }> = [];

  async prepare(taskId: string, pullRequestBranch: string | null): Promise<PreparedRepository> {
    this.requests.push({ taskId, pullRequestBranch });

    return {
      branch: pullRequestBranch ?? "factory/task-1",
      path: "/workspaces/qa-client",
    };
  }
}

interface CommandCall {
  readonly executable: string;
  readonly args: readonly string[];
  readonly input: string;
}

class RecordingOutputCommandRunner implements OutputCommandRunner {
  readonly calls: CommandCall[] = [];
  private readonly output: string | null;

  constructor(output: string | null) {
    this.output = output;
  }

  async run(): Promise<boolean> {
    return true;
  }

  async read(executable: string, args: readonly string[], input: string): Promise<string | null> {
    this.calls.push({ executable, args, input });

    return this.output;
  }
}

class StaticRuntimeSupervisor implements RuntimeSupervisor {
  readonly selections: Array<{ readonly client: string; readonly backend: string }> = [];
  stopCount = 0;

  async start(selection: {
    readonly client: "local" | "staging";
    readonly backend: "local" | "staging";
  }): Promise<RunningRuntime> {
    this.selections.push(selection);

    return {
      ...resolvedRuntime(),
      stop: async () => {
        this.stopCount += 1;
      },
    };
  }
}

function resolvedRuntime() {
  return {
    webUrl: "http://client.test",
    apiUrl: "http://api.test",
    parserUrl: "http://parser.test",
  };
}

function qaInput(): QaWorkerProcessInput {
  return {
    runtimeSelection: {
      client: "local",
      backend: "staging",
    },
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
