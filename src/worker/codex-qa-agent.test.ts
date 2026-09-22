import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import * as v from "valibot";
import type { QaWorkerProcessInput } from "../dispatcher/local-qa-process-launcher.ts";
import type { QaWorkspaceResolver } from "./product-workspace-resolver.ts";
import { CodexQaAgent, createQaPrompt } from "./codex-qa-agent.ts";
import type { OutputCommandRunner } from "./command-runner.ts";
import type { RunningRuntime, RuntimeSupervisor } from "./runtime-supervisor.ts";

describe("CodexQaAgent", () => {
  it("checks out the PR branch and invokes Codex with QA MCP overrides", async () => {
    const workspaceResolver = new RecordingWorkspaceResolver();
    const commandRunner = new RecordingOutputCommandRunner(passedVerdict());
    const runtimeSupervisor = new StaticRuntimeSupervisor();

    const agent = new CodexQaAgent(
      workspaceResolver,
      runtimeSupervisor,
      "/usr/local/bin/codex",
      "gpt-5.6-luna",
      "xhigh",
      {
        enabled: ["chrome-devtools", "node_repl"],
        disabled: ["context7"],
      },
      commandRunner,
      async () => PASSED_JOURNAL,
    );

    await expect(agent.run(qaInput())).resolves.toMatchObject({
      outcome: "passed",
      summary: "The board loaded.",
      checks: [{ checkId: "open-board", status: "passed" }],
    });
    expect(workspaceResolver.requests).toEqual([qaInput()]);
    expect(commandRunner.calls).toEqual([
      {
        executable: "/usr/local/bin/codex",
        args: [
          "exec",
          "--cd",
          "/workspaces/qa-client",
          "--sandbox",
          "workspace-write",
          "--add-dir",
          "/artifacts/task-task-1/attempt-qa-attempt-1",
          "--color",
          "never",
          "--model",
          "gpt-5.6-luna",
          "--config",
          'model_reasoning_effort="xhigh"',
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

  it("launches the official Playwright MCP with attempt-scoped output", async () => {
    const commandRunner = new RecordingOutputCommandRunner(passedVerdict());

    const agent = new CodexQaAgent(
      new RecordingWorkspaceResolver(),
      new StaticRuntimeSupervisor(),
      "codex",
      undefined,
      undefined,
      { enabled: ["playwright"], disabled: [] },
      commandRunner,
      async () => PASSED_JOURNAL,
      async () => "/artifacts/task-task-1/attempt-qa-attempt-1/internal/playwright-mcp.json",
    );

    await agent.run(qaInput());

    const call = commandRunner.calls[0];

    const playwrightArgs = call?.args.find((argument) =>
      argument.startsWith("mcp_servers.playwright.args="),
    );

    expect(call?.args).toContain(
      `mcp_servers.playwright.command=${JSON.stringify(process.execPath)}`,
    );
    expect(call?.args).toContain(
      `mcp_servers.playwright.env.PWTEST_SOCKETS_DIR=${JSON.stringify(
        process.platform === "win32" ? tmpdir() : "/tmp",
      )}`,
    );
    expect(playwrightArgs).toBeDefined();

    const args = v.parse(
      v.array(v.string()),
      JSON.parse(playwrightArgs?.split("=", 2)[1] ?? "null"),
    );

    expect(args).toEqual([
      expect.stringMatching(/[/\\]node_modules[/\\]@playwright[/\\]mcp[/\\]cli\.js$/u),
      "--config",
      "/artifacts/task-task-1/attempt-qa-attempt-1/internal/playwright-mcp.json",
    ]);
  });

  it("allows a local run without PR context to use base workspaces", async () => {
    const input = qaInput();
    const workspaceResolver = new RecordingWorkspaceResolver();
    const commandRunner = new RecordingOutputCommandRunner(passedVerdict());
    const runtimeSupervisor = new StaticRuntimeSupervisor();

    const agent = new CodexQaAgent(
      workspaceResolver,
      runtimeSupervisor,
      "codex",
      undefined,
      undefined,
      undefined,
      commandRunner,
      async () => PASSED_JOURNAL,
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
    ).resolves.toMatchObject({ outcome: "passed" });
    expect(workspaceResolver.requests).toHaveLength(1);
    expect(commandRunner.calls).toHaveLength(1);
    expect(runtimeSupervisor.selections).toEqual([{ client: "local", backend: "staging" }]);
  });

  it("allows an all-staging run without PR context", async () => {
    const input = qaInput();
    const workspaceResolver = new RecordingWorkspaceResolver();
    const commandRunner = new RecordingOutputCommandRunner(passedVerdict());
    const runtimeSupervisor = new StaticRuntimeSupervisor();

    const agent = new CodexQaAgent(
      workspaceResolver,
      runtimeSupervisor,
      "codex",
      undefined,
      undefined,
      undefined,
      commandRunner,
      async () => PASSED_JOURNAL,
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
    ).resolves.toMatchObject({ outcome: "passed" });
    expect(workspaceResolver.requests).toHaveLength(1);
    expect(commandRunner.calls).toHaveLength(1);
  });

  it("builds a bounded QA prompt from the task and PR snapshot", () => {
    const prompt = createQaPrompt(qaInput(), resolvedRuntime());

    expect(prompt).toContain("Task ID: task-1");
    expect(prompt).toContain("Client runtime: local");
    expect(prompt).toContain("Backend runtime: staging (server and parser together)");
    expect(prompt).toContain("QA mode: frontend");
    expect(prompt).toContain("Use Playwright to exercise the web application");
    expect(prompt).toContain("Browser QA is UI-only");
    expect(prompt).toContain("Do not use Playwright APIRequestContext");
    expect(prompt).toContain(
      "Authenticate and create or modify test data through visible UI controls",
    );
    expect(prompt).toContain(
      "use PRODUCT_STAGING_QA_EMAIL and PRODUCT_STAGING_QA_PASSWORD from the process environment",
    );
    expect(prompt).toContain("Use the configured Playwright MCP tools for all browser interaction");
    expect(prompt).not.toContain("Exercise the backend directly through API requests");
    expect(prompt).toContain("Web URL: http://client.test");
    expect(prompt).toContain("API URL: unavailable to browser-only QA");
    expect(prompt).not.toContain("API URL: http://api.test");
    expect(prompt).toContain(
      "Local artifact directory: /artifacts/task-task-1/attempt-qa-attempt-1",
    );
    expect(prompt).toContain("Do not run tests, test commands, or add regression tests");
    expect(prompt).toContain("Browser video is recorded automatically");
    expect(prompt).toContain("call browser_take_screenshot without a filename");
    expect(prompt).toContain("factory organizes MCP output");
    expect(prompt).not.toContain("Run the relevant existing tests");
    expect(prompt).toContain("FACTORY_QA_ARTIFACT_DIR");
    expect(prompt).toContain("internal/qa-checks.jsonl");
    expect(prompt).toContain('"event":"check_started"');
    expect(prompt).toContain('"event":"check_completed"');
    expect(prompt).toContain("Leave the evidence array empty");
    expect(prompt).toContain("Do not rewrite or delete earlier journal lines");
    expect(prompt).not.toContain("Parser URL:");
    expect(prompt).toContain("Pull request: https://github.com/product/client/pull/42");
    expect(prompt).toContain("Branch: factory/task-1");
    expect(prompt).toContain("Cards must load.");
    expect(prompt).toContain("deterministic checks");
    expect(prompt).toContain("use its diff as fallback context");
    expect(prompt).toContain("reading the diff alone cannot justify QA Passed");
    expect(prompt).toContain("origin/<branch> remote reference");
    expect(prompt).toContain("Do not update Notion, merge, commit, push");
    expect(prompt).toContain(
      '{"outcome":"passed","summary":"Concise result summary.","blockingReason":null}',
    );
  });

  it("uses direct API testing for backend QA without browser instructions", () => {
    const input = qaInput();

    const prompt = createQaPrompt(
      {
        ...input,
        request: {
          ...input.request,
          task: {
            ...input.request.task,
            side: "Back",
          },
        },
      },
      resolvedRuntime(),
    );

    expect(prompt).toContain("QA mode: backend");
    expect(prompt).toContain("Exercise the backend directly through API requests");
    expect(prompt).toContain("test parser-backed behavior only through the backend API");
    expect(prompt).not.toContain("Use Playwright to exercise the web application");
  });
});

const PASSED_JOURNAL = [
  JSON.stringify({
    event: "check_started",
    checkId: "open-board",
    recordedAt: "2026-04-20T10:00:00.000Z",
    name: "Open board",
    expected: "The board loads.",
  }),
  JSON.stringify({
    event: "check_completed",
    checkId: "open-board",
    recordedAt: "2026-04-20T10:01:00.000Z",
    status: "passed",
    observed: "The board loaded.",
    evidence: [],
  }),
].join("\n");

function passedVerdict(): string {
  return JSON.stringify({
    outcome: "passed",
    summary: "The board loaded.",
    blockingReason: null,
  });
}

class RecordingWorkspaceResolver implements QaWorkspaceResolver {
  readonly requests: QaWorkerProcessInput[] = [];

  async prepare(input: QaWorkerProcessInput) {
    this.requests.push(input);

    return {
      agentPath: "/workspaces/qa-client",
      repositories: {},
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
  };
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
