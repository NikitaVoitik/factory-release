import type { SoftwareWorkerProcessInput } from "../dispatcher/local-software-process-launcher.ts";
import type { SoftwareAgent } from "./software-worker.ts";
import { SpawnCommandRunner, type CommandRunner } from "./command-runner.ts";
import type { SoftwareRepository } from "./git-repository.ts";
import type { PublishedSoftware, SoftwarePublisher } from "./software-publisher.ts";
import {
  appendCodexMcpArguments,
  appendCodexReasoningEffortArgument,
  NO_MCP_OVERRIDES,
  type CodexMcpConfiguration,
  type CodexReasoningEffort,
} from "./codex-mcp.ts";

export class CodexSoftwareAgent implements SoftwareAgent {
  private readonly repository: SoftwareRepository;
  private readonly publisher: SoftwarePublisher;
  private readonly executable: string;
  private readonly model: string | undefined;
  private readonly reasoningEffort: CodexReasoningEffort | undefined;
  private readonly mcpConfiguration: CodexMcpConfiguration;
  private readonly commandRunner: CommandRunner;

  constructor(
    repository: SoftwareRepository,
    publisher: SoftwarePublisher,
    executable = "codex",
    model?: string,
    reasoningEffort?: CodexReasoningEffort,
    mcpConfiguration: CodexMcpConfiguration = NO_MCP_OVERRIDES,
    commandRunner: CommandRunner = new SpawnCommandRunner(),
  ) {
    this.repository = repository;
    this.publisher = publisher;
    this.executable = executable;
    this.model = model;
    this.reasoningEffort = reasoningEffort;
    this.mcpConfiguration = mcpConfiguration;
    this.commandRunner = commandRunner;
  }

  async run(input: SoftwareWorkerProcessInput): Promise<PublishedSoftware | null> {
    const prepared = await this.repository.prepare(
      input.request.task.id,
      input.request.task.pullRequestBranch,
    );

    const args = [
      "exec",
      "--cd",
      prepared.path,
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
      return null;
    }

    return this.publisher.publish(prepared, input.request.task);
  }
}

export function createSoftwarePrompt(input: SoftwareWorkerProcessInput): string {
  const { task } = input.request;
  const summary = task.summary ?? "Not provided";
  const side = task.side ?? "Not specified";
  const taskTypes = task.taskTypes.length > 0 ? task.taskTypes.join(", ") : "Not specified";

  return [
    "You are the software implementation worker for the factory.",
    "",
    "Implement the task in the current repository.",
    "",
    `Task ID: ${task.id}`,
    `Title: ${task.title}`,
    `Summary: ${summary}`,
    `Complexity: ${task.complexity}`,
    `Side: ${side}`,
    `Task types: ${taskTypes}`,
    "",
    "Task description:",
    "<task-description>",
    task.description,
    "</task-description>",
    "",
    "Factory-specific boundaries:",
    "- Never modify an infrastructure repository or infrastructure configuration.",
    "- Do not update Notion, merge branches, push commits, or open pull requests in this step.",
    "- Leave the completed and validated changes in the working tree.",
  ].join("\n");
}
