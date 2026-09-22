import { describe, expect, it } from "vitest";
import type { SoftwareWorkerProcessInput } from "../dispatcher/local-software-process-launcher.ts";
import type { CommandRunner } from "./command-runner.ts";
import { CodexSoftwareAgent, createSoftwarePrompt } from "./codex-software-agent.ts";
import { parseCodexMcpConfiguration, parseCodexReasoningEffort } from "./codex-mcp.ts";
import type { PreparedRepository, SoftwareRepository } from "./git-repository.ts";
import type { PublishedSoftware, SoftwarePublisher } from "./software-publisher.ts";

describe("CodexSoftwareAgent", () => {
  it("runs Codex non-interactively in the configured workspace", async () => {
    const commandRunner = new RecordingCommandRunner(true);
    const repository = new StaticSoftwareRepository("/workspaces/client");

    const agent = new CodexSoftwareAgent(
      repository,
      new StaticSoftwarePublisher(),
      "/usr/local/bin/codex",
      "gpt-5.4",
      "medium",
      {
        enabled: ["context7"],
        disabled: ["chrome-devtools", "sentry"],
      },
      commandRunner,
    );

    await expect(agent.run(workerInput())).resolves.toEqual({
      pullRequestBranch: "factory/task-1",
      pullRequestUrl: "https://github.com/product/client/pull/42",
    });
    expect(commandRunner.calls).toEqual([
      {
        executable: "/usr/local/bin/codex",
        args: [
          "exec",
          "--cd",
          "/workspaces/client",
          "--sandbox",
          "workspace-write",
          "--json",
          "--color",
          "never",
          "--model",
          "gpt-5.4",
          "--config",
          'model_reasoning_effort="medium"',
          "--config",
          "mcp_servers.context7.enabled=true",
          "--config",
          "mcp_servers.chrome-devtools.enabled=false",
          "--config",
          "mcp_servers.sentry.enabled=false",
          "-",
        ],
        input: createSoftwarePrompt(workerInput()),
      },
    ]);
    expect(repository.requests).toEqual([
      { taskId: "task-1", pullRequestBranch: "fix/board-loading" },
    ]);
  });

  it("uses the Codex default model when none is configured", async () => {
    const commandRunner = new RecordingCommandRunner(false);

    const agent = new CodexSoftwareAgent(
      new StaticSoftwareRepository("/workspaces/server"),
      new StaticSoftwarePublisher(),
      "codex",
      undefined,
      undefined,
      undefined,
      commandRunner,
    );

    await expect(agent.run(workerInput())).resolves.toBeNull();
    expect(commandRunner.calls[0]?.args).not.toContain("--model");
  });

  it("parses comma-separated MCP overrides", () => {
    expect(
      parseCodexMcpConfiguration(" context7, product,context7 ", "chrome-devtools, sentry"),
    ).toEqual({
      enabled: ["context7", "product"],
      disabled: ["chrome-devtools", "sentry"],
    });
  });

  it("rejects conflicting or invalid MCP overrides", () => {
    expect(() => parseCodexMcpConfiguration("sentry", "sentry")).toThrow(
      "Codex MCP sentry cannot be both enabled and disabled",
    );
    expect(() => parseCodexMcpConfiguration("context7.enabled=false", undefined)).toThrow(
      "Invalid Codex MCP name",
    );
  });

  it("parses supported Codex reasoning efforts", () => {
    expect(parseCodexReasoningEffort("xhigh")).toBe("xhigh");
    expect(parseCodexReasoningEffort("medium")).toBe("medium");
    expect(parseCodexReasoningEffort(undefined)).toBeUndefined();
    expect(() => parseCodexReasoningEffort("extreme")).toThrow("Invalid type");
  });

  it("builds the implementation prompt from the task snapshot", () => {
    const prompt = createSoftwarePrompt(workerInput());

    expect(prompt).toContain("Task ID: task-1");
    expect(prompt).toContain("Title: Repair board loading");
    expect(prompt).toContain("Summary: Board requests fail");
    expect(prompt).toContain("Complexity: S+");
    expect(prompt).toContain("Side: Front");
    expect(prompt).toContain("Task types: Bug, Improvement");
    expect(prompt).toContain("<task-description>\n## Expected\n\nCards load.\n</task-description>");
    expect(prompt).toContain("Factory-specific boundaries:");
    expect(prompt).toContain("Never modify an infrastructure repository");
    expect(prompt).toContain("Do not update Notion, merge branches, push commits");
    expect(prompt).not.toContain("Read and follow every applicable AGENTS.md");
  });

  it("states when optional task context is absent", () => {
    const input = workerInput();

    const prompt = createSoftwarePrompt({
      ...input,
      request: {
        ...input.request,
        task: {
          ...input.request.task,
          summary: null,
          side: null,
          taskTypes: [],
        },
      },
    });

    expect(prompt).toContain("Summary: Not provided");
    expect(prompt).toContain("Side: Not specified");
    expect(prompt).toContain("Task types: Not specified");
  });
});

interface CommandCall {
  readonly executable: string;
  readonly args: readonly string[];
  readonly input: string;
}

class RecordingCommandRunner implements CommandRunner {
  readonly calls: CommandCall[] = [];
  private readonly result: boolean;

  constructor(result: boolean) {
    this.result = result;
  }

  async run(executable: string, args: readonly string[], input: string): Promise<boolean> {
    this.calls.push({ executable, args, input });

    return this.result;
  }
}

class StaticSoftwareRepository implements SoftwareRepository {
  readonly requests: Array<{
    readonly taskId: string;
    readonly pullRequestBranch: string | null;
  }> = [];
  private readonly path: string;

  constructor(path: string) {
    this.path = path;
  }

  async prepare(taskId: string, pullRequestBranch: string | null): Promise<PreparedRepository> {
    this.requests.push({ taskId, pullRequestBranch });

    return { branch: `factory/${taskId}`, path: this.path };
  }
}

class StaticSoftwarePublisher implements SoftwarePublisher {
  async publish(repository: PreparedRepository): Promise<PublishedSoftware> {
    return {
      pullRequestBranch: repository.branch,
      pullRequestUrl: "https://github.com/product/client/pull/42",
    };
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
        source: "notion",
        sourceId: "notion-page-1",
        title: "Repair board loading",
        summary: "Board requests fail",
        description: "## Expected\n\nCards load.",
        complexity: "S+",
        side: "Front",
        taskTypes: ["Bug", "Improvement"],
        pullRequestBranch: "fix/board-loading",
        pullRequestUrl: "https://github.com/product/client/pull/41",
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
