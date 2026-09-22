import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { QaWorkerProcessInput } from "../dispatcher/local-qa-process-launcher.ts";
import {
  appendCodexMcpArguments,
  NO_MCP_OVERRIDES,
  type CodexMcpConfiguration,
} from "./codex-mcp.ts";
import type { QaWorkspaceResolver } from "./product-workspace-resolver.ts";
import { SpawnCommandRunner, type OutputCommandRunner } from "./command-runner.ts";
import type { QaAgent } from "./qa-worker.ts";
import { qaModeForTask } from "./qa-mode.ts";
import {
  assembleQaReport,
  parseQaFinalVerdict,
  QA_CHECK_JOURNAL_FILENAME,
  type QaReport,
} from "./qa-report.ts";
import type { ResolvedRuntime, RuntimeSupervisor } from "./runtime-supervisor.ts";

type ReadTextFile = (path: string) => Promise<string>;

export class CodexQaAgent implements QaAgent {
  private readonly workspaceResolver: QaWorkspaceResolver;
  private readonly runtimeSupervisor: RuntimeSupervisor;
  private readonly executable: string;
  private readonly model: string | undefined;
  private readonly mcpConfiguration: CodexMcpConfiguration;
  private readonly commandRunner: OutputCommandRunner;
  private readonly readTextFile: ReadTextFile;

  constructor(
    workspaceResolver: QaWorkspaceResolver,
    runtimeSupervisor: RuntimeSupervisor,
    executable = "codex",
    model?: string,
    mcpConfiguration: CodexMcpConfiguration = NO_MCP_OVERRIDES,
    commandRunner: OutputCommandRunner = new SpawnCommandRunner(),
    readTextFile: ReadTextFile = (path) => readFile(path, "utf8"),
  ) {
    this.workspaceResolver = workspaceResolver;
    this.runtimeSupervisor = runtimeSupervisor;
    this.executable = executable;
    this.model = model;
    this.mcpConfiguration = mcpConfiguration;
    this.commandRunner = commandRunner;
    this.readTextFile = readTextFile;
  }

  async run(input: QaWorkerProcessInput): Promise<QaReport> {
    const prepared = await this.workspaceResolver.prepare(input);

    const args = [
      "exec",
      "--cd",
      prepared.agentPath,
      "--sandbox",
      "workspace-write",
      "--add-dir",
      input.artifactDirectory,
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

      const journal = await this.readJournal(input.artifactDirectory);

      return assembleQaReport(parseQaFinalVerdict(output), journal);
    } finally {
      await runtime.stop();
    }
  }

  private async readJournal(artifactDirectory: string): Promise<string | null> {
    try {
      return await this.readTextFile(join(artifactDirectory, QA_CHECK_JOURNAL_FILENAME));
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") {
        return null;
      }

      throw error;
    }
  }
}

export function createQaPrompt(input: QaWorkerProcessInput, runtime: ResolvedRuntime): string {
  const { task } = input.request;
  const summary = task.summary ?? "Not provided";
  const side = task.side ?? "Not specified";
  const taskTypes = task.taskTypes.length > 0 ? task.taskTypes.join(", ") : "Not specified";
  const qaMode = qaModeForTask(task);

  return [
    "You are the independent QA worker for the factory.",
    "",
    "Evaluate the selected runtime combination against the task specification.",
    "Read and follow the repository instructions. For local targets, inspect the checked-out",
    "pull-request diff and run the task-specific runtime checks only.",
    "Do not run tests, test commands, or add regression tests in the QA worker.",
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
    `QA mode: ${qaMode}`,
    `Client runtime: ${input.runtimeSelection.client}`,
    `Backend runtime: ${input.runtimeSelection.backend} (server and parser together)`,
    `Web URL: ${runtime.webUrl}`,
    ...(qaMode === "backend" || qaMode === "full"
      ? [`API URL: ${runtime.apiUrl}`]
      : ["API URL: unavailable to browser-only QA"]),
    `Local artifact directory: ${input.artifactDirectory}`,
    `QA check journal: ${join(input.artifactDirectory, QA_CHECK_JOURNAL_FILENAME)}`,
    `Pull request: ${task.pullRequestUrl ?? "Missing"}`,
    `Branch: ${task.pullRequestBranch ?? "Missing"}`,
    "",
    "Testing interface:",
    ...(qaMode === "frontend" || qaMode === "full"
      ? [
          `- Use Playwright to exercise the web application at ${runtime.webUrl}.`,
          "- Prefer user-visible roles, labels, and accessible names over CSS selectors.",
          "- Browser QA is UI-only: do not issue backend API requests for setup, authentication, actions, or assertions.",
          "- Do not use Playwright APIRequestContext, request.newContext, fetch, axios, curl, or direct API URLs as a substitute for UI interaction.",
          "- Authenticate and create or modify test data through visible UI controls. You may observe browser network requests for diagnostics, but must not issue them yourself.",
          "- For authenticated browser flows, use PRODUCT_STAGING_QA_EMAIL and PRODUCT_STAGING_QA_PASSWORD from the process environment. Never print, commit, or save their values in artifacts.",
          "- Use the configured Playwright MCP tools for all browser interaction and evidence. Do not write or run ad hoc browser automation scripts.",
          "- In full QA mode, keep direct API checks separate from browser checks; never use them to set up or prove browser behavior.",
          "- Capture browser console errors and failed network requests relevant to the task.",
          "- The configured Playwright MCP session recorder collects console, network, snapshot, screenshot, and video evidence automatically; do not recreate those collectors in scripts.",
          `- Save MCP screenshots, page snapshots, console logs, and network logs under ${input.artifactDirectory}.`,
          "- Do not claim video evidence unless the configured MCP surface actually provides a recording.",
          "- FACTORY_QA_ARTIFACT_DIR points to that same attempt-specific directory.",
        ]
      : []),
    ...(qaMode === "backend" || qaMode === "full"
      ? [
          `- Exercise the backend directly through API requests at ${runtime.apiUrl}.`,
          "- Validate response status, schema, and task-specific behavior without a browser.",
          "- The parser is internal; test parser-backed behavior only through the backend API.",
        ]
      : []),
    "",
    "Check reporting:",
    `- Append exactly one JSON object per line to ${join(input.artifactDirectory, QA_CHECK_JOURNAL_FILENAME)} as each check happens.`,
    '- Before a check, append: {"event":"check_started","checkId":"stable-id","recordedAt":"ISO-8601 timestamp","name":"concise name","expected":"expected behavior"}',
    '- Immediately after it, append: {"event":"check_completed","checkId":"same-id","recordedAt":"ISO-8601 timestamp","status":"passed|failed|blocked","observed":"what happened","evidence":["relative/path"]}',
    "- Evidence entries must be paths relative to the attempt artifact directory. Use an empty array when no file supports the check.",
    "- Do not rewrite or delete earlier journal lines. Do not export, move, or recreate Playwright recorder evidence.",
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
    "- Do not delete or clean up boards, profiles, or other test data — the factory handles that.",
    "- Do not save or export evidence files — the configured Playwright MCP session recorder captures everything automatically.",
    "",
    "Your final response must be exactly one JSON object with no Markdown or extra text:",
    '{"outcome":"passed","summary":"Concise result summary.","blockingReason":null}',
    'Use outcome "failed" for a demonstrated defect. Use outcome "blocked" and replace null with a concise blocking reason when no verdict is possible.',
  ].join("\n");
}
