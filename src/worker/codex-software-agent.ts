import type { SoftwareWorkerProcessInput } from "../dispatcher/local-software-process-launcher.ts";
import type { SoftwareAgent } from "./software-worker.ts";
import { SpawnCommandRunner, type CommandRunner } from "./command-runner.ts";
import type { SoftwareRepository } from "./git-repository.ts";
import type { PublishedSoftware, SoftwarePublisher } from "./software-publisher.ts";

export interface CodexMcpConfiguration {
  readonly enabled: readonly string[];
  readonly disabled: readonly string[];
}

const NO_MCP_OVERRIDES: CodexMcpConfiguration = {
  enabled: [],
  disabled: [],
};

export class CodexSoftwareAgent implements SoftwareAgent {
  private readonly repository: SoftwareRepository;
  private readonly publisher: SoftwarePublisher;
  private readonly executable: string;
  private readonly model: string | undefined;
  private readonly mcpConfiguration: CodexMcpConfiguration;
  private readonly commandRunner: CommandRunner;

  constructor(
    repository: SoftwareRepository,
    publisher: SoftwarePublisher,
    executable = "codex",
    model?: string,
    mcpConfiguration: CodexMcpConfiguration = NO_MCP_OVERRIDES,
    commandRunner: CommandRunner = new SpawnCommandRunner(),
  ) {
    this.repository = repository;
    this.publisher = publisher;
    this.executable = executable;
    this.model = model;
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

    for (const name of this.mcpConfiguration.enabled) {
      args.push("--config", `mcp_servers.${name}.enabled=true`);
    }

    for (const name of this.mcpConfiguration.disabled) {
      args.push("--config", `mcp_servers.${name}.enabled=false`);
    }

    args.push("-");

    if (!(await this.commandRunner.run(this.executable, args, createSoftwarePrompt(input)))) {
      return null;
    }

    return this.publisher.publish(prepared, input.request.task);
  }
}

export function parseCodexMcpConfiguration(
  enabledValue: string | undefined,
  disabledValue: string | undefined,
): CodexMcpConfiguration {
  const enabled = parseMcpNames(enabledValue);
  const disabled = parseMcpNames(disabledValue);
  const conflict = enabled.find((name) => disabled.includes(name));

  if (conflict) {
    throw new Error(`Codex MCP ${conflict} cannot be both enabled and disabled`);
  }

  return { enabled, disabled };
}

function parseMcpNames(value: string | undefined): readonly string[] {
  if (!value) {
    return [];
  }

  const names = value
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name.length > 0);

  for (const name of names) {
    if (!/^[a-zA-Z0-9_-]+$/u.test(name)) {
      throw new Error(`Invalid Codex MCP name: ${name}`);
    }
  }

  return [...new Set(names)];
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
