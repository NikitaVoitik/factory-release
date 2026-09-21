import type { SoftwareWorkerProcessInput } from "../dispatcher/local-software-process-launcher.ts";
import type { SoftwareAgent } from "./software-worker.ts";
import { SpawnCommandRunner, type CommandRunner } from "./command-runner.ts";

export class CodexSoftwareAgent implements SoftwareAgent {
  private readonly workspace: string;
  private readonly executable: string;
  private readonly model: string | undefined;
  private readonly commandRunner: CommandRunner;

  constructor(
    workspace: string,
    executable = "codex",
    model?: string,
    commandRunner: CommandRunner = new SpawnCommandRunner(),
  ) {
    this.workspace = workspace;
    this.executable = executable;
    this.model = model;
    this.commandRunner = commandRunner;
  }

  async run(input: SoftwareWorkerProcessInput): Promise<boolean> {
    const args = [
      "exec",
      "--cd",
      this.workspace,
      "--sandbox",
      "workspace-write",
      "--json",
      "--color",
      "never",
    ];

    if (this.model) {
      args.push("--model", this.model);
    }

    args.push("-");

    return this.commandRunner.run(this.executable, args, createSoftwarePrompt(input));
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
