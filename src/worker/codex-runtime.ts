import { isAbsolute } from "node:path";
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
  /** Shell sandbox for a fresh session; resumed sessions keep their own. */
  readonly sandbox?: "read-only" | "workspace-write";
  /** Code-owned Codex --config values, applied after the role's settings. */
  readonly overrides?: readonly string[];
  /** Absolute paths of private image files attached to this turn's prompt. */
  readonly images?: readonly string[];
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

  runResume(threadId: string, request: CodexExecutionRequest): Promise<boolean> {
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(threadId) ||
      request.ephemeral ||
      request.additionalDirectories?.length ||
      request.outputSchema ||
      request.sandbox
    ) {
      throw new Error("Invalid Codex resume request");
    }

    const args = ["exec", "resume", "--skip-git-repo-check"];

    if (request.outputLastMessage) {
      args.push("--output-last-message", request.outputLastMessage);
    }

    if (request.json) {
      args.push("--json");
    }

    this.appendSettings(args, request.overrides);
    appendImages(args, request.images);
    args.push(threadId, "-");

    // `codex exec resume` has no --cd option: the runner must start in
    // request.workspace, which is restored before this call.
    return this.runner.run(this.settings.executable, args, request.prompt);
  }

  private arguments(request: CodexExecutionRequest): string[] {
    const args = [
      "exec",
      "--cd",
      request.workspace,
      "--skip-git-repo-check",
      "--sandbox",
      request.sandbox ?? "workspace-write",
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

    this.appendSettings(args, request.overrides);
    appendImages(args, request.images);

    args.push("-");

    return args;
  }

  private appendSettings(args: string[], overrides: readonly string[] | undefined): void {
    if (this.settings.model) {
      args.push("--model", this.settings.model);
    }

    appendCodexReasoningEffortArgument(args, this.settings.reasoningEffort ?? undefined);
    appendCodexMcpArguments(args, this.settings.mcps);

    for (const override of overrides ?? []) {
      args.push("--config", override);
    }
  }
}

// `--image` accepts several values; the attached `=` form keeps each flag to
// exactly one path so it can never consume the session ID or prompt argument.
function appendImages(args: string[], images: readonly string[] | undefined): void {
  for (const image of images ?? []) {
    if (!isAbsolute(image)) {
      throw new Error("Codex image paths must be absolute");
    }

    args.push(`--image=${image}`);
  }
}
