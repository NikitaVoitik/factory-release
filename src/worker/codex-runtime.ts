import {
  appendCodexMcpArguments,
  appendCodexReasoningEffortArgument,
  type CodexMcpConfiguration,
  type CodexReasoningEffort,
} from "./codex-mcp.ts";
import {
  SpawnCommandRunner,
  type CommandRunner,
  type OutputCommandRunner,
} from "./command-runner.ts";

export interface CodexRuntimeSettings {
  readonly executable: string;
  readonly model?: string | null;
  readonly reasoningEffort?: CodexReasoningEffort | null;
  readonly mcps: CodexMcpConfiguration;
}

export interface CodexExecutionRequest {
  readonly workspace: string;
  readonly prompt: string;
  readonly additionalDirectories?: readonly string[];
  readonly outputSchema?: string;
  readonly outputLastMessage?: string;
  readonly json?: boolean;
  readonly ephemeral?: boolean;
  /** Code-owned Codex --config values, applied after the role's settings. */
  readonly overrides?: readonly string[];
}

export class CodexRuntime<Runner extends CommandRunner = OutputCommandRunner> {
  private readonly settings: CodexRuntimeSettings;
  private readonly runner: Runner | OutputCommandRunner;

  constructor(
    settings: CodexRuntimeSettings,
    runner: Runner | OutputCommandRunner = new SpawnCommandRunner(),
  ) {
    this.settings = settings;
    this.runner = runner;
  }

  read(this: CodexRuntime, request: CodexExecutionRequest): Promise<string | null> {
    return this.runner.read(this.settings.executable, this.arguments(request), request.prompt);
  }

  run(request: CodexExecutionRequest): Promise<boolean> {
    return this.runner.run(this.settings.executable, this.arguments(request), request.prompt);
  }

  private arguments(request: CodexExecutionRequest): string[] {
    const args = [
      "exec",
      "--cd",
      request.workspace,
      "--skip-git-repo-check",
      "--sandbox",
      "workspace-write",
    ];

    for (const directory of request.additionalDirectories ?? []) {
      args.push("--add-dir", directory);
    }

    args.push("--color", "never");

    if (request.outputSchema) {
      args.push("--output-schema", request.outputSchema);
    }

    if (request.outputLastMessage) {
      args.push("--output-last-message", request.outputLastMessage);
    }

    if (request.json) {
      args.push("--json");
    }

    if (request.ephemeral) {
      args.push("--ephemeral");
    }

    if (this.settings.model) {
      args.push("--model", this.settings.model);
    }

    appendCodexReasoningEffortArgument(args, this.settings.reasoningEffort ?? undefined);
    appendCodexMcpArguments(args, this.settings.mcps);

    for (const override of request.overrides ?? []) {
      args.push("--config", override);
    }

    args.push("-");

    return args;
  }
}
