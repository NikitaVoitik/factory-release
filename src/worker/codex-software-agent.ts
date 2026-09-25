import type { SoftwareWorkerProcessInput } from "../dispatcher/local-software-process-launcher.ts";
import type { SoftwareAgent } from "./software-worker.ts";
import { SpawnCommandRunner, type CommandRunner } from "./command-runner.ts";
import type { SoftwareWorkspace } from "./product-software-workspace.ts";
import type { PublishedSoftware, SoftwarePublisher } from "./software-publisher.ts";
import {
  appendCodexMcpArguments,
  appendCodexReasoningEffortArgument,
  NO_MCP_OVERRIDES,
  type CodexMcpConfiguration,
  type CodexReasoningEffort,
} from "./codex-mcp.ts";

export class CodexSoftwareAgent implements SoftwareAgent {
  private readonly workspace: SoftwareWorkspace;
  private readonly publisher: SoftwarePublisher;
  private readonly executable: string;
  private readonly model: string | undefined;
  private readonly reasoningEffort: CodexReasoningEffort | undefined;
  private readonly mcpConfiguration: CodexMcpConfiguration;
  private readonly commandRunner: CommandRunner;

  constructor(
    workspace: SoftwareWorkspace,
    publisher: SoftwarePublisher,
    executable = "codex",
    model?: string,
    reasoningEffort?: CodexReasoningEffort,
    mcpConfiguration: CodexMcpConfiguration = NO_MCP_OVERRIDES,
    commandRunner: CommandRunner = new SpawnCommandRunner(),
  ) {
    this.workspace = workspace;
    this.publisher = publisher;
    this.executable = executable;
    this.model = model;
    this.reasoningEffort = reasoningEffort;
    this.mcpConfiguration = mcpConfiguration;
    this.commandRunner = commandRunner;
  }

  async run(input: SoftwareWorkerProcessInput): Promise<PublishedSoftware | null> {
    const prepared = await this.workspace.prepare(input);

    const args = [
      "exec",
      "--cd",
      prepared.path,
      "--skip-git-repo-check",
      "--sandbox",
      "workspace-write",
      "--json",
      "--color",
      "never",
    ];

    if (this.model) {
      args.push("--model", this.model);
    }

    appendCodexReasoningEffortArgument(args, this.reasoningEffort);
    appendCodexMcpArguments(args, this.mcpConfiguration);

    args.push("-");

    if (!(await this.commandRunner.run(this.executable, args, createSoftwarePrompt(input)))) {
      throw new Error("Codex software agent exited without a successful result");
    }

    const changed = await this.workspace.changed(prepared);

    if (changed.length === 0) {
      throw new Error("Codex software agent completed without changing a repository");
    }

    return this.publisher.publish(
      changed.map((name) => ({ name, ...prepared.repositories[name] })),
      input.request.task,
    );
  }
}

export function createSoftwarePrompt(input: SoftwareWorkerProcessInput): string {
  const { task } = input.request;
  const summary = task.summary ?? "Not provided";
  const taskTypes = task.taskTypes.length > 0 ? task.taskTypes.join(", ") : "Not specified";
  const qaReport = input.request.qaReport;

  return [
    "You are the software implementation worker for the factory.",
    "",
    "Implement the task using the provided product repositories.",
    "Change only the repositories necessary to complete the task.",
    "The current task description is authoritative; use linked pull requests as context, never to override an explicit task requirement.",
    "",
    `Task ID: ${task.externalId ?? task.id}`,
    `Factory task ID: ${task.id}`,
    `Title: ${task.title}`,
    `Summary: ${summary}`,
    `Complexity: ${task.complexity}`,
    `Task types: ${taskTypes}`,
    `Existing pull requests: ${
      task.pullRequests.length > 0
        ? task.pullRequests
            .map(
              (pullRequest) =>
                `${pullRequest.repository}: ${pullRequest.url} (${pullRequest.branch})`,
            )
            .join(", ")
        : "None"
    }`,
    "",
    "Task description:",
    "<task-description>",
    task.description,
    "</task-description>",
    ...(qaReport
      ? [
          "",
          "Latest independent QA report:",
          "<qa-report>",
          `Outcome: ${qaReport.outcome}`,
          `Summary: ${qaReport.summary}`,
          `Blocking reason: ${qaReport.blockingReason ?? "None"}`,
          "Checks:",
          ...qaReport.checks.map(
            (check) =>
              `- [${check.status}] ${check.name}\n  Expected: ${check.expected}\n  Observed: ${check.observed}`,
          ),
          "</qa-report>",
        ]
      : []),
    "",
    "Factory-specific boundaries:",
    "- Do not modify infrastructure.",
    "- Do not commit, push, merge branches, open pull requests, or update Notion.",
    "- The factory owns publication.",
    "- Before finishing, make the repository pre-commit hook pass, including any generated metadata the clean workspace requires.",
    "- Leave the completed and validated changes in the working tree.",
  ].join("\n");
}
