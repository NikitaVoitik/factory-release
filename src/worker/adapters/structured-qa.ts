import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import type { QaAgentInput } from "../../dispatcher/local-qa-process-launcher.ts";
import {
  NO_MCP_OVERRIDES,
  type CodexReasoningEffort,
  type CodexMcpConfiguration,
} from "../codex-mcp.ts";
import { CodexRuntime } from "../codex-runtime.ts";
import { qaEvidencePrompt } from "../../notion/qa-evidence-delivery.ts";
import {
  PRODUCT_REPOSITORIES,
  type PreparedQaWorkspaces,
  type QaWorkspaceResolver,
} from "../product-workspace-resolver.ts";
import { SpawnCommandRunner, type OutputCommandRunner } from "../command-runner.ts";
import type { QaAgent } from "../qa-worker.ts";
import { prepareQaArtifactDirectory } from "../qa-artifacts.ts";
import { qaModeForTask } from "../qa-mode.ts";
import {
  assembleQaReport,
  createBlockedQaReport,
  parseQaFinalVerdict,
  QA_CHECK_JOURNAL_FILENAME,
  type QaAgentReport,
  type QaRepositoryRevision,
} from "../qa-report.ts";
import type { ResolvedRuntime, RuntimePolicy } from "../runtime-policy.ts";

type ReadTextFile = (path: string) => Promise<string>;

type PrepareArtifacts = (artifactDirectory: string, baseConfigPath: string) => Promise<string>;

const PLAYWRIGHT_MCP_CONFIG_PATH = fileURLToPath(
  new URL("../../../tools/playwright-mcp.json", import.meta.url),
);

const PLAYWRIGHT_MCP_CLI_PATH = fileURLToPath(
  new URL("../../../node_modules/@playwright/mcp/cli.js", import.meta.url),
);

export class CodexStructuredQaAdapter implements QaAgent {
  private readonly workspaceResolver: QaWorkspaceResolver;
  private readonly runtimePolicy: RuntimePolicy;
  private readonly instructions: string;
  private readonly codex: CodexRuntime;
  private readonly mcpConfiguration: CodexMcpConfiguration;
  private readonly commandRunner: OutputCommandRunner;
  private readonly readTextFile: ReadTextFile;
  private readonly prepareArtifacts: PrepareArtifacts;
  private readonly overrides: readonly string[];

  constructor(
    workspaceResolver: QaWorkspaceResolver,
    runtimePolicy: RuntimePolicy,
    instructions: string,
    executable = "codex",
    model?: string,
    reasoningEffort?: CodexReasoningEffort,
    mcpConfiguration: CodexMcpConfiguration = NO_MCP_OVERRIDES,
    commandRunner: OutputCommandRunner = new SpawnCommandRunner(),
    readTextFile: ReadTextFile = (path) => readFile(path, "utf8"),
    prepareArtifacts: PrepareArtifacts = prepareQaArtifactDirectory,
    overrides: readonly string[] = [],
  ) {
    this.workspaceResolver = workspaceResolver;
    this.runtimePolicy = runtimePolicy;
    this.instructions = instructions;
    this.codex = new CodexRuntime(
      { executable, model, reasoningEffort, mcps: mcpConfiguration },
      commandRunner,
    );
    this.mcpConfiguration = mcpConfiguration;
    this.commandRunner = commandRunner;
    this.readTextFile = readTextFile;
    this.prepareArtifacts = prepareArtifacts;
    this.overrides = overrides;
  }

  async run(input: QaAgentInput): Promise<QaAgentReport> {
    const prepared = await this.workspaceResolver.prepare(input);
    const runtime = this.runtimePolicy.resolve(input.runtimeSelection);

    const playwrightConfigPath = this.mcpConfiguration.enabled.includes("playwright")
      ? await this.prepareArtifacts(input.artifactDirectory, PLAYWRIGHT_MCP_CONFIG_PATH)
      : undefined;

    let report: QaAgentReport;

    try {
      const output = await this.codex.read({
        workspace: prepared.agentPath,
        additionalDirectories: [input.artifactDirectory],
        prompt: createQaPrompt(input, runtime, this.instructions, prepared),
        overrides: [...this.overrides, ...factoryPlaywrightMcpOverrides(playwrightConfigPath)],
      });

      const journal = await this.readJournal(input.artifactDirectory);
      report = assembleQaReport(parseQaFinalVerdict(output), journal, []);
    } catch {
      report = createBlockedQaReport("The QA agent failed before producing a valid report.");
    }

    const revisions = await this.readRepositoryRevisions(prepared);
    report = { ...report, repositories: [...revisions.repositories] };

    if (!revisions.complete) {
      report = {
        ...report,
        outcome: "blocked",
        summary: "QA could not record every prepared repository revision.",
        blockingReason: "Repository inspectability is incomplete.",
      };
    }

    return report;
  }

  private async readRepositoryRevisions(prepared: PreparedQaWorkspaces): Promise<{
    readonly repositories: readonly QaRepositoryRevision[];
    readonly complete: boolean;
  }> {
    const revisions = await Promise.allSettled(
      PRODUCT_REPOSITORIES.map(async (repository) => {
        const path = prepared.repositories[repository]?.path;

        if (!path) {
          throw new Error(`QA repository was not prepared: ${repository}`);
        }

        const branch = await this.commandRunner.read(
          "git",
          ["-C", path, "branch", "--show-current"],
          "",
        );

        const commit = await this.commandRunner.read("git", ["-C", path, "rev-parse", "HEAD"], "");

        if (!commit) {
          throw new Error(`Could not record QA repository revision: ${repository}`);
        }

        return { repository, branch: branch || null, commit };
      }),
    );

    return {
      repositories: revisions.flatMap((revision) =>
        revision.status === "fulfilled" ? [revision.value] : [],
      ),
      complete: revisions.every((revision) => revision.status === "fulfilled"),
    };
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

function factoryPlaywrightMcpOverrides(playwrightConfigPath: string | undefined): string[] {
  if (!playwrightConfigPath) {
    return [];
  }

  const secretsFile = process.env.PLAYWRIGHT_MCP_SECRETS_FILE?.trim();

  return [
    `mcp_servers.playwright.command=${JSON.stringify(process.execPath)}`,
    `mcp_servers.playwright.env.PWTEST_SOCKETS_DIR=${JSON.stringify("/tmp")}`,
    ...[
      "PLAYWRIGHT_MCP_BROWSER",
      "PLAYWRIGHT_MCP_HEADLESS",
      "PLAYWRIGHT_MCP_SANDBOX",
      "PLAYWRIGHT_MCP_EXECUTABLE_PATH",
    ].flatMap((name) => {
      const value = process.env[name];

      return value === undefined
        ? []
        : [`mcp_servers.playwright.env.${name}=${JSON.stringify(value)}`];
    }),
    ...(secretsFile
      ? [`mcp_servers.playwright.env.PLAYWRIGHT_MCP_SECRETS_FILE=${JSON.stringify(secretsFile)}`]
      : []),
    `mcp_servers.playwright.args=${JSON.stringify([
      PLAYWRIGHT_MCP_CLI_PATH,
      "--config",
      playwrightConfigPath,
    ])}`,
  ];
}

export function createQaPrompt(
  input: QaAgentInput,
  runtime: ResolvedRuntime,
  instructions: string,
  prepared: PreparedQaWorkspaces,
): string {
  const { task } = input.request;
  const summary = task.summary ?? "Not provided";
  const taskTypes = task.taskTypes.length > 0 ? task.taskTypes.join(", ") : "Not specified";
  const qaMode = qaModeForTask();

  return [
    instructions,
    "",
    "Evaluate the selected runtime combination against the task specification.",
    "Every repository starts clean at origin/main.",
    "Choose which branches or commits to inspect or check out. Pull requests are context only.",
    "Install dependencies, run setup commands, and start only the allowed local services you need.",
    "Perform task-specific checks and evidence collection in this same turn.",
    "The selected runtime is the source of behavioral evidence; reading a diff alone cannot justify QA Passed.",
    "When a broad repository check fails, compare the same check against clean origin/main; record identical baseline diagnostics as unrelated warnings, and fail or block only diagnostics introduced by the task branches.",
    "",
    `Task ID: ${task.externalId ?? task.id}`,
    `Factory task ID: ${task.id}`,
    `Title: ${task.title}`,
    `Summary: ${summary}`,
    `Complexity: ${task.complexity}`,
    `Task types: ${taskTypes}`,
    `QA mode: ${qaMode}`,
    `Client runtime: ${input.runtimeSelection.client}`,
    `Backend runtime: ${input.runtimeSelection.backend} (server and parser together)`,
    `Web URL: ${runtime.web.url}`,
    ...(qaMode === "backend" || qaMode === "full"
      ? [`API URL: ${runtime.api.url}`]
      : ["API URL: unavailable to browser-only QA"]),
    `Local artifact directory: ${input.artifactDirectory}`,
    `Runtime log directory: ${join(input.artifactDirectory, "runtime-logs")}`,
    `QA check journal: ${join(input.artifactDirectory, QA_CHECK_JOURNAL_FILENAME)}`,
    `Repository inventory: ${PRODUCT_REPOSITORIES.map(
      (repository) => `${repository}: ${prepared.repositories[repository]?.path ?? "missing"}`,
    ).join(", ")}`,
    `Pull requests: ${
      task.pullRequests.length > 0
        ? task.pullRequests
            .map(
              (pullRequest) =>
                `${pullRequest.repository}: ${pullRequest.url} (${pullRequest.branch})`,
            )
            .join(", ")
        : "Missing"
    }`,
    "",
    "Account and subscription setup:",
    "- Default to the existing test@test.com QA account using PRODUCT_STAGING_QA_EMAIL and PRODUCT_STAGING_QA_PASSWORD when a shared staging account is appropriate. Never print, commit, or save the credentials in artifacts.",
    "- When a check needs an isolated account or must exercise signup, login verification, password reset, or another email-based auth flow, use the configured AgentMail MCP to create unique inboxes and read the resulting messages. Create as many isolated QA accounts as the check requires.",
    "- For subscription checks on local or staging Stripe test mode, use test card 4242 4242 4242 4242 with any future expiration date and any three-digit CVC. Never enter test card data into a production or live-mode checkout.",
    "- The Render CLI is available for read-only service, deploy, and log diagnostics. Use non-interactive structured output when relevant; never deploy, restart, mutate environment variables, or otherwise change Render resources.",
    "",
    "Testing interface:",
    "- Redirect stdout and stderr from every background service into the runtime log directory.",
    "- Keep required local services running while performing their checks.",
    ...(input.runtimeSelection.client === "local"
      ? [
          `- Start and verify the client locally at ${runtime.web.url}.`,
          ...(input.runtimeSelection.backend === "staging"
            ? [
                `- Start the client with NEXT_PUBLIC_API_URL=/api/proxy, BACKEND_URL=${runtime.api.url}, and NEXT_PUBLIC_BACKEND_URL=${runtime.api.url} so browser authentication remains same-origin.`,
              ]
            : []),
        ]
      : [
          `- Use the supplied staging web URL ${runtime.web.url}; do not start a local replacement.`,
        ]),
    ...(input.runtimeSelection.backend === "local"
      ? [`- Start and verify the server and parser needed for the API at ${runtime.api.url}.`]
      : [
          `- Use the supplied staging API URL ${runtime.api.url}; do not start a local replacement.`,
        ]),
    ...(qaMode === "frontend" || qaMode === "full"
      ? [
          `- Use Playwright to exercise the web application at ${runtime.web.url}.`,
          "- Prefer user-visible roles, labels, and accessible names over CSS selectors.",
          "- Browser QA is UI-only: do not issue backend API requests for setup, authentication, actions, or assertions.",
          "- Do not use Playwright APIRequestContext, request.newContext, fetch, axios, curl, or direct API URLs as a substitute for UI interaction.",
          "- Authenticate and create or modify test data through visible UI controls. You may observe browser network requests for diagnostics, but must not issue them yourself.",
          ...(input.runtimeSelection.backend === "staging"
            ? [
                "- For authenticated browser flows that do not require account isolation, use the supplied default staging QA account.",
              ]
            : [
                "- For the isolated local backend, do not use the staging QA account. Create a unique local test account through the visible UI with an AgentMail inbox, or use a repository-documented local seed account, and clean up the data you create.",
              ]),
          "- Before task-specific authenticated checks, complete a fresh UI sign-in and confirm the application bootstrap requests finish; do not rely on an existing browser session that has not loaded its user data.",
          "- Use the configured Playwright MCP tools for all browser interaction and evidence. Do not write or run ad hoc browser automation scripts.",
          "- In full QA mode, keep direct API checks separate from browser checks; never use them to set up or prove browser behavior.",
          "- Capture browser console errors and failed network requests relevant to the task.",
          "- Browser video is recorded automatically. Before completing each check, call browser_take_screenshot without a filename so MCP saves it in the attempt output directory.",
          "- Use browser_snapshot when it helps explain the observed state. Do not provide custom output filenames.",
          "- The factory organizes MCP output and builds the final evidence manifest after the browser closes.",
          "- FACTORY_QA_ARTIFACT_DIR points to that same attempt-specific directory.",
        ]
      : []),
    ...(qaMode === "backend" || qaMode === "full"
      ? [
          `- Exercise the backend directly through API requests at ${runtime.api.url}.`,
          "- Validate response status, schema, and task-specific behavior without a browser.",
          "- The parser is internal; test parser-backed behavior only through the backend API.",
        ]
      : []),
    "",
    "Check reporting:",
    `- Append exactly one JSON object per line to ${join(input.artifactDirectory, QA_CHECK_JOURNAL_FILENAME)} as each check happens.`,
    '- Before a check, append: {"event":"check_started","checkId":"stable-id","recordedAt":"ISO-8601 timestamp","name":"concise name","expected":"expected behavior"}',
    '- Immediately after it, append: {"event":"check_completed","checkId":"same-id","recordedAt":"ISO-8601 timestamp","status":"passed|failed|blocked","observed":"what happened","evidence":["relative/path"]}',
    "- Leave the evidence array empty. The factory associates captured files with checks and assigns stable evidence IDs after the run.",
    "- Keep a logical check open while trying reasonable setup alternatives; record only its final result, not superseded preliminary blockers.",
    "- Do not create failed or blocked checks for diagnostics deterministically confirmed as unrelated on clean origin/main.",
    "- Do not rewrite or delete earlier journal lines. Do not export, move, rename, or recreate Playwright evidence.",
    "",
    "Task description:",
    "<task-description>",
    task.description,
    "</task-description>",
    ...qaEvidencePrompt(input.request.qaEvidence),
    "",
    "Outcome rules:",
    '- Return "passed" only when deterministic checks demonstrate the requested behavior works.',
    '- Return "failed" when a deterministic check demonstrates a product defect.',
    '- Return "blocked" when setup, authentication, runtime, or missing evidence prevents a verdict.',
    "",
    "Factory-specific boundaries:",
    "- Do not update Notion, merge, commit, push, or open pull requests.",
    "- Avoid creating persistent test data unless required; clean up data you create through the same allowed interface, and never modify or delete pre-existing user data.",
    "- Do not manually save or export evidence files. Use the configured MCP capture tools and let the factory package their output.",
    "",
    "Your final response must be exactly one JSON object with no Markdown or extra text:",
    '{"outcome":"passed","summary":"Concise result summary.","blockingReason":null}',
    'Use outcome "failed" for a demonstrated defect. Use outcome "blocked" and replace null with a concise blocking reason when no verdict is possible.',
  ].join("\n");
}
