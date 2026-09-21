import * as v from "valibot";
import type { QaWorkerProcessInput } from "../dispatcher/local-qa-process-launcher.ts";
import {
  appendCodexMcpArguments,
  NO_MCP_OVERRIDES,
  type CodexMcpConfiguration,
} from "./codex-mcp.ts";
import { SpawnCommandRunner, type OutputCommandRunner } from "./command-runner.ts";
import type { SoftwareRepository } from "./git-repository.ts";
import type { QaAgent, QaOutcome } from "./qa-worker.ts";
import type { ResolvedRuntime, RuntimeSupervisor } from "./runtime-supervisor.ts";

const QA_RESULT_SCHEMA = v.object({
  outcome: v.picklist(["passed", "failed", "blocked"]),
});

export class CodexQaAgent implements QaAgent {
  private readonly repository: SoftwareRepository;
  private readonly runtimeSupervisor: RuntimeSupervisor;
  private readonly executable: string;
  private readonly model: string | undefined;
  private readonly mcpConfiguration: CodexMcpConfiguration;
  private readonly commandRunner: OutputCommandRunner;

  constructor(
    repository: SoftwareRepository,
    runtimeSupervisor: RuntimeSupervisor,
    executable = "codex",
    model?: string,
    mcpConfiguration: CodexMcpConfiguration = NO_MCP_OVERRIDES,
    commandRunner: OutputCommandRunner = new SpawnCommandRunner(),
  ) {
    this.repository = repository;
    this.runtimeSupervisor = runtimeSupervisor;
    this.executable = executable;
    this.model = model;
    this.mcpConfiguration = mcpConfiguration;
    this.commandRunner = commandRunner;
  }

  async run(input: QaWorkerProcessInput): Promise<QaOutcome> {
    const { task } = input.request;

    const usesLocalSource =
      input.runtimeSelection.client === "local" || input.runtimeSelection.backend === "local";

    if (usesLocalSource && (!task.pullRequestBranch || !task.pullRequestUrl)) {
      return "blocked";
    }

    const prepared = await this.repository.prepare(
      task.id,
      usesLocalSource ? task.pullRequestBranch : null,
    );

    const args = [
      "exec",
      "--cd",
      prepared.path,
      "--sandbox",
      "workspace-write",
      "--color",
      "never",
    ];

    if (this.model) {
      args.push("--model", this.model);
    }

    appendCodexMcpArguments(args, this.mcpConfiguration);
    args.push("-");

    const runtime = await this.runtimeSupervisor.start(input.runtimeSelection);

    try {
      const output = await this.commandRunner.read(
        this.executable,
        args,
        createQaPrompt(input, runtime),
      );

      return parseQaOutcome(output);
    } finally {
      await runtime.stop();
    }
  }
}

export function parseQaOutcome(output: string | null): QaOutcome {
  if (output === null) {
    return "blocked";
  }

  try {
    const decoded = v.safeParse(QA_RESULT_SCHEMA, JSON.parse(output));

    return decoded.success ? decoded.output.outcome : "blocked";
  } catch {
    return "blocked";
  }
}

export function createQaPrompt(input: QaWorkerProcessInput, runtime: ResolvedRuntime): string {
  const { task } = input.request;
  const summary = task.summary ?? "Not provided";
  const side = task.side ?? "Not specified";
  const taskTypes = task.taskTypes.length > 0 ? task.taskTypes.join(", ") : "Not specified";

  return [
    "You are the independent QA worker for the factory.",
    "",
    "Evaluate the selected runtime combination against the task specification.",
    "Read and follow the repository instructions. For local targets, inspect the checked-out",
    "pull-request diff. Run the relevant existing tests, add a focused deterministic regression",
    "test when needed, and run a minimal smoke check against the selected runtimes.",
    "When a connected PR branch is available, use its diff as fallback context to identify the",
    "intended behavior and relevant checks even when testing staging. The selected runtime is the",
    "source of behavioral evidence; reading the diff alone cannot justify QA Passed.",
    "When that branch is not checked out, inspect its fetched origin/<branch> remote reference.",
    "",
    `Task ID: ${task.id}`,
    `Title: ${task.title}`,
    `Summary: ${summary}`,
    `Complexity: ${task.complexity}`,
    `Side: ${side}`,
    `Task types: ${taskTypes}`,
    `Client runtime: ${input.runtimeSelection.client}`,
    `Backend runtime: ${input.runtimeSelection.backend} (server and parser together)`,
    `Web URL: ${runtime.webUrl}`,
    `API URL: ${runtime.apiUrl}`,
    `Parser URL: ${runtime.parserUrl}`,
    `Pull request: ${task.pullRequestUrl ?? "Missing"}`,
    `Branch: ${task.pullRequestBranch ?? "Missing"}`,
    "",
    "Task description:",
    "<task-description>",
    task.description,
    "</task-description>",
    "",
    "Outcome rules:",
    '- Return "passed" only when deterministic checks demonstrate the requested behavior works.',
    '- Return "failed" when a deterministic check demonstrates a product defect.',
    '- Return "blocked" when setup, authentication, runtime, or missing evidence prevents a verdict.',
    "",
    "Factory-specific boundaries:",
    "- Never modify infrastructure code or configuration.",
    "- Do not update Notion, merge, commit, push, or open pull requests.",
    "- Temporary QA-only workspace changes are allowed, but the factory will discard them.",
    "",
    "Your final response must be exactly one JSON object with no Markdown or extra text:",
    '{"outcome":"passed"}',
    'Replace "passed" with "failed" or "blocked" when required by the rules above.',
  ].join("\n");
}
