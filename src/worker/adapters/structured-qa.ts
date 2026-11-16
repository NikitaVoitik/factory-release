import { mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import type { QaAgentInput } from "../../dispatcher/local-qa-process-launcher.ts";
import {
  NO_MCP_OVERRIDES,
  type CodexReasoningEffort,
  type CodexMcpConfiguration,
} from "../codex-mcp.ts";
import { CodexRuntime, type CodexExecutionRequest } from "../codex-runtime.ts";
import { qaEvidencePrompt } from "../../notion/qa-evidence-delivery.ts";
import {
  PRODUCT_REPOSITORIES,
  type PreparedQaWorkspaces,
  type QaWorkspaceResolver,
} from "../product-workspace-resolver.ts";
import { SpawnCommandRunner, type OutputCommandRunner } from "../command-runner.ts";
import { QaAgentFailure, type QaAgent } from "../qa-worker.ts";
import { prepareQaArtifactDirectory } from "../qa-artifacts.ts";
import { qaModeForTask } from "../qa-mode.ts";
import {
  assembleQaReport,
  createBlockedQaReport,
  parseQaCheckJournal,
  parseQaReply,
  QA_CHECK_JOURNAL_FILENAME,
  type QaAgentReport,
  type QaCheck,
  type QaReply,
  type QaRepositoryRevision,
} from "../qa-report.ts";
import {
  createQaFollowUpPrompt,
  createQaReviewPrompt,
  parseQaReview,
  qaReviewChallenges,
  QA_REVIEW_FILENAME,
  QA_REVIEW_OUTPUT_SCHEMA,
  QA_REVIEW_SCHEMA_FILENAME,
} from "../qa-review.ts";
import type { ResolvedRuntime, RuntimePolicy } from "../runtime-policy.ts";
import { prepareAgentGuidance } from "../agent-guidance.ts";
import { QaAppRuntime } from "../qa-app-runtime.ts";

type ReadTextFile = (path: string) => Promise<string>;

type PrepareArtifacts = (artifactDirectory: string, baseConfigPath: string) => Promise<string>;

/**
 * One Codex turn of a structured QA run: QA's own turn, an independent review
 * of its blocked checks in a fresh read-only session, or QA's follow-up turn in
 * the same session after the review.
 */
export type QaTurn = "qa" | "review" | "follow-up";

type InvokeQaTurn = (request: CodexExecutionRequest, turn: QaTurn) => Promise<string | null>;

const PLAYWRIGHT_MCP_CONFIG_PATH = fileURLToPath(
  new URL("../../../tools/playwright-mcp.json", import.meta.url),
);

// Starts @playwright/mcp so a throw from QA's own browser code cannot exit the server.
const PLAYWRIGHT_MCP_LAUNCHER_PATH = fileURLToPath(
  new URL("../playwright-mcp-launcher.ts", import.meta.url),
);

const QA_ACCOUNTS_MCP_PATH = fileURLToPath(new URL("../qa-accounts-mcp.ts", import.meta.url));

const QA_CHECKS_MCP_PATH = fileURLToPath(new URL("../qa-checks-mcp.ts", import.meta.url));

const DEPLOYMENT_INSTRUCTIONS = [
  "Deployment tools: deployments.get_active_deployment (repository) and deployments.list_recent_deployments (repository, optional limit 1-20) report the commit each staging service runs. Factory does not check deployments for you.",
  "When a check depends on staging running a change, confirm it yourself: read the PR's merge commit with gh, fetch it and the active deployment's commit from that deployment's gitRepository (the client deploys from a mirror), then run git merge-base --is-ancestor.",
  "If staging does not run the change yet but deployments.list_recent_deployments shows a newer deployment in progress (for example Vercel QUEUED or BUILDING, Render build_in_progress or update_in_progress), wait for it: poll every minute or two until it is active or fails, then check again before testing.",
  "Lookups are recorded in diagnostics/deployment-lookups.jsonl; do not edit it. These tools cannot deploy, restart or change staging.",
].join("\n");

// The PostHog ChatGPT app linked to Factory's Codex account. Its single `exec`
// tool reads and writes, so Codex would ask for approval, and QA runs never
// approve. The owner chose to pre-approve it; only the prompt limits it to reads.
const POSTHOG_APP_ID = "asdk_app_699caef2d680819188727b0ddbb349dd";

const POSTHOG_INSTRUCTIONS =
  "PostHog: the PostHog app's exec tool is pre-approved. Use it only to read analytics (events, persons, insights, queries). Never create, change or delete anything in PostHog.";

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
  private readonly invoke: InvokeQaTurn | undefined;
  private readonly environment: NodeJS.ProcessEnv;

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
    invoke?: InvokeQaTurn,
    environment: NodeJS.ProcessEnv = process.env,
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
    this.invoke = invoke;
    this.environment = environment;
  }

  async run(input: QaAgentInput): Promise<QaAgentReport> {
    const prepared = await this.workspaceResolver.prepare(input);
    const runtime = this.runtimePolicy.resolve(input.runtimeSelection);

    const instructions = await prepareAgentGuidance(
      "qa",
      this.instructions,
      this.environment,
      prepared.agentPath,
    );

    const playwrightConfigPath = this.mcpConfiguration.enabled.includes("playwright")
      ? await this.prepareArtifacts(input.artifactDirectory, PLAYWRIGHT_MCP_CONFIG_PATH)
      : undefined;

    // One captured configuration supplies both MCP children and the current
    // turn's capability declaration. Codex's filtered shell is not MCP's env.
    // A local backend has its own throwaway accounts and needs no secrets.
    const local = input.runtimeSelection.backend === "local";

    const secretsFile = local
      ? undefined
      : this.environment.PLAYWRIGHT_MCP_SECRETS_FILE?.trim() || undefined;

    const accountInstructions = local
      ? "Accounts: the local backend has no shared QA account and no accounts tool. Sign up the accounts you need with passwords you choose, and call the API with qa_checks.api_request."
      : secretsFile
        ? [
            "Accounts: the qa_accounts tools (list_plans, create_account, sign_in) are configured. Send the returned token as an Authorization header in qa_checks.api_request.",
            ...(playwrightConfigPath
              ? [
                  "Playwright login bridge: configured. On staging login forms, fill the literal values PRODUCT_STAGING_QA_EMAIL and PRODUCT_STAGING_QA_PASSWORD; Playwright substitutes them. Your shell does not have these values; never look for them.",
                ]
              : []),
          ].join("\n")
        : "Accounts: no staging credentials are configured, so the qa_accounts tools and login bridge are unavailable. Record checks that need a signed-in account as blocked.";

    const appSocket = this.environment.FACTORY_QA_APP_RUNTIME_SOCKET?.trim();
    const deploymentsEnabled = this.environment.FACTORY_QA_DEPLOYMENTS_ENABLED === "1";

    if (deploymentsEnabled && !appSocket) {
      throw new QaAgentFailure("invocation");
    }

    const deploymentSocket = deploymentsEnabled && appSocket ? appSocket : undefined;

    const appRuntime =
      appSocket && input.runtimeSelection.client === "local"
        ? new QaAppRuntime(appSocket, join(input.artifactDirectory, "diagnostics/app-runtime.json"))
        : undefined;

    let report: QaAgentReport;
    let stage: "invocation" | "report" = "invocation";

    try {
      const appInstructions = appRuntime
        ? await appRuntime.prepare(
            prepared.agentPath,
            input.runtimeSelection,
            runtime,
            this.environment.FACTORY_QA_APP_COMMAND_PATH ||
              "/opt/product-factory-qa/service/qa-app-command.ts",
          )
        : "";

      // A resident session supplies execution; workspace, evidence and report
      // preparation remain owned by this adapter.
      const qaRequest: CodexExecutionRequest = {
        workspace: prepared.agentPath,
        additionalDirectories: [input.artifactDirectory],
        prompt: createQaPrompt(
          input,
          runtime,
          [
            instructions,
            appInstructions,
            accountInstructions,
            POSTHOG_INSTRUCTIONS,
            ...(deploymentSocket ? [DEPLOYMENT_INSTRUCTIONS] : []),
            ...(playwrightConfigPath
              ? [
                  'Microphone: the QA browser loops a synthetic spoken fixture, "The factory microphone recording works." Record through the visible UI and check the transcription; never inject a transcript. Call this synthetic-audio coverage, not physical-device coverage.',
                ]
              : []),
          ].join("\n\n"),
          prepared,
        ),
        overrides: [
          ...this.overrides,
          'approval_policy="never"',
          ...factoryPlaywrightMcpOverrides(playwrightConfigPath, secretsFile),
          ...factoryAccountsMcpOverrides(runtime.api.url, secretsFile),
          "mcp_servers.qa_checks.enabled=true",
          `mcp_servers.qa_checks.command=${JSON.stringify(process.execPath)}`,
          `mcp_servers.qa_checks.args=${JSON.stringify([QA_CHECKS_MCP_PATH])}`,
          'mcp_servers.qa_checks.default_tools_approval_mode="approve"',
          `mcp_servers.qa_checks.env.FACTORY_QA_ARTIFACT_DIR=${JSON.stringify(input.artifactDirectory)}`,
          `apps.${POSTHOG_APP_ID}.default_tools_approval_mode="approve"`,
          ...(deploymentSocket
            ? [
                "mcp_servers.deployments.enabled=true",
                `mcp_servers.deployments.command=${JSON.stringify(process.execPath)}`,
                `mcp_servers.deployments.args=${JSON.stringify([fileURLToPath(new URL("../deployments-mcp.ts", import.meta.url))])}`,
                'mcp_servers.deployments.default_tools_approval_mode="approve"',
                `mcp_servers.deployments.env.FACTORY_QA_APP_RUNTIME_SOCKET=${JSON.stringify(deploymentSocket)}`,
                `mcp_servers.deployments.env.FACTORY_QA_ARTIFACT_DIR=${JSON.stringify(input.artifactDirectory)}`,
              ]
            : []),
        ],
      };

      const output = this.invoke
        ? await this.invoke(qaRequest, "qa")
        : await this.codex.read(qaRequest);

      stage = "report";
      let reply = parseQaReply(output);
      let journal = await this.readJournal(input.artifactDirectory);

      // Only a resident session can resume QA's thread for a follow-up turn.
      if (this.invoke && reply) {
        const reviewed = await this.reviewBlockedChecks(
          this.invoke,
          input,
          prepared,
          qaRequest,
          journal,
        );

        if (reviewed) {
          reply = reviewed.reply ?? reply;
          journal = await this.readJournal(input.artifactDirectory);
        }
      }

      report = assembleQaReport(reply, journal, []);
    } catch {
      const failure = new QaAgentFailure(stage);

      if (this.invoke) {
        throw failure;
      }

      report = createBlockedQaReport(failure.message);
    } finally {
      if (appRuntime) {
        await appRuntime.release();
      }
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

  /**
   * Has an independent reviewer judge QA's blocked checks when nothing failed,
   * and gives QA one follow-up turn when the reviewer challenges any of them.
   * A review that cannot run or cannot be read leaves QA's result as it was.
   */
  private async reviewBlockedChecks(
    invoke: InvokeQaTurn,
    input: QaAgentInput,
    prepared: PreparedQaWorkspaces,
    qaRequest: CodexExecutionRequest,
    journal: string | null,
  ): Promise<{ readonly reply: QaReply | null } | null> {
    const { checks, diagnostics } = parseQaCheckJournal(journal);
    const blocked: QaCheck[] = checks.filter((check) => check.status === "blocked");

    if (
      diagnostics.length > 0 ||
      blocked.length === 0 ||
      checks.some((check) => check.status === "failed")
    ) {
      return null;
    }

    const schemaPath = join(input.artifactDirectory, QA_REVIEW_SCHEMA_FILENAME);
    const reviewPath = join(input.artifactDirectory, QA_REVIEW_FILENAME);
    await mkdir(dirname(schemaPath), { recursive: true });
    await writeFile(schemaPath, `${JSON.stringify(QA_REVIEW_OUTPUT_SCHEMA, null, 2)}\n`);

    let output: string | null = null;

    try {
      output = await invoke(
        {
          workspace: prepared.agentPath,
          prompt: createQaReviewPrompt(
            input,
            blocked,
            PRODUCT_REPOSITORIES.map(
              (repository) =>
                `${repository}: ${prepared.repositories[repository]?.path ?? "missing"}`,
            ).join(", "),
          ),
          outputSchema: schemaPath,
          ephemeral: true,
          sandbox: "read-only",
        },
        "review",
      );
    } catch {
      output = null;
    }

    const review = parseQaReview(output, blocked);
    await mkdir(dirname(reviewPath), { recursive: true });
    await writeFile(
      reviewPath,
      `${JSON.stringify(review ?? { error: "The review did not produce a valid reply." }, null, 2)}\n`,
    );

    if (!review || qaReviewChallenges(review).length === 0) {
      return null;
    }

    try {
      const followUp = await invoke(
        { ...qaRequest, prompt: createQaFollowUpPrompt(review, blocked) },
        "follow-up",
      );

      return { reply: parseQaReply(followUp) };
    } catch {
      // Checks recorded during the follow-up still count; the first reply stands.
      return { reply: null };
    }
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

function factoryPlaywrightMcpOverrides(
  playwrightConfigPath: string | undefined,
  secretsFile: string | undefined,
): string[] {
  if (!playwrightConfigPath) {
    return [];
  }

  return [
    `mcp_servers.playwright.command=${JSON.stringify(process.execPath)}`,
    // QA owns this browser server. Preauthorize its tools without permitting
    // shell sandbox escalations or changing other MCP servers' approval modes.
    'mcp_servers.playwright.default_tools_approval_mode="approve"',
    `mcp_servers.playwright.env.PWTEST_SOCKETS_DIR=${JSON.stringify("/tmp")}`,
    ...[
      "PLAYWRIGHT_MCP_BROWSER",
      "PLAYWRIGHT_MCP_HEADLESS",
      "PLAYWRIGHT_MCP_SANDBOX",
      "PLAYWRIGHT_MCP_EXECUTABLE_PATH",
      "PLAYWRIGHT_BROWSERS_PATH",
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
      PLAYWRIGHT_MCP_LAUNCHER_PATH,
      "--config",
      playwrightConfigPath,
    ])}`,
  ];
}

function factoryAccountsMcpOverrides(apiUrl: string, secretsFile: string | undefined): string[] {
  // Codex validates transport even for disabled entries. Always define our
  // transport, including when the base registry has no qa_accounts server.
  const transport = [
    `mcp_servers.qa_accounts.command=${JSON.stringify(process.execPath)}`,
    `mcp_servers.qa_accounts.args=${JSON.stringify([QA_ACCOUNTS_MCP_PATH])}`,
  ];

  if (!secretsFile) {
    return [...transport, "mcp_servers.qa_accounts.enabled=false"];
  }

  return [
    "mcp_servers.qa_accounts.enabled=true",
    ...transport,
    'mcp_servers.qa_accounts.default_tools_approval_mode="approve"',
    `mcp_servers.qa_accounts.env.FACTORY_QA_BACKEND_URL=${JSON.stringify(apiUrl)}`,
    `mcp_servers.qa_accounts.env.FACTORY_QA_BACKEND_SECRETS_FILE=${JSON.stringify(secretsFile)}`,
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
    `QA coverage plan: ${join(input.artifactDirectory, "diagnostics", "qa-plan.md")}`,
    "",
    "This is structured QA. Pick and check out the candidate branches as the playbook describes, then run the checks in this same turn. Evidence comes from the selected runtime; reading the diff alone never passes QA.",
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
    "Testing interface:",
    ...(input.runtimeSelection.client === "local"
      ? [
          `- Start the client locally at ${runtime.web.url} when the checks need it.`,
          ...(input.runtimeSelection.backend === "staging"
            ? [
                `- Start the client with NEXT_PUBLIC_API_URL=/api/proxy, BACKEND_URL=${runtime.api.url}, and NEXT_PUBLIC_BACKEND_URL=${runtime.api.url} so browser authentication remains same-origin.`,
              ]
            : []),
        ]
      : [`- Use the staging web app at ${runtime.web.url}; do not start a local one.`]),
    ...(input.runtimeSelection.backend === "local"
      ? [
          `- Start the server and parser locally for the API at ${runtime.api.url} when the checks need them.`,
        ]
      : [`- Use the staging API at ${runtime.api.url}; do not start a local one.`]),
    ...(qaMode === "frontend" || qaMode === "full"
      ? [
          `- Test the UI at ${runtime.web.url} with the Playwright MCP tools, or your own Playwright scripts when the tools are not enough. Video is recorded automatically; do not pass custom output filenames.`,
          "- Do not use Playwright request contexts or browser-evaluated fetch for API checks; use qa_checks.api_request.",
        ]
      : []),
    ...(qaMode === "backend" || qaMode === "full"
      ? [`- Test affected API contracts at ${runtime.api.url} with qa_checks.api_request.`]
      : []),
    "",
    "Check reporting:",
    '- Record each check with qa_checks.record_check {"name","expected","status":"passed|failed|blocked","observed","files"} as soon as you finish it, before starting the next. Never record several checks at once.',
    "- In files, name the screenshots that show the result (the names browser_take_screenshot returned), the qa_checks.api_request log for each API call the check relies on, and any other logs you saved under the artifact directory.",
    "- Make API calls you want as evidence with qa_checks.api_request: it returns the full response and saves a log record_check can verify. Use curl only to explore; its output cannot be attached. If record_check refuses a file, fix it as the refusal says and record the check again. Its logs are already sanitized; never edit or delete them.",
    "- If a recorded result was wrong because of how you ran the check, repeat it correctly and record it with retryOf set to the earlier check's number. A retry that fails the same way is a failure.",
    "- Repair setup problems yourself as the playbook describes. Record anything you still cannot test as blocked, with the routes you tried.",
    "",
    "Task description:",
    "<task-description>",
    task.description,
    "</task-description>",
    ...qaEvidencePrompt(input.request.qaEvidence),
    "",
    "Outcome: any failed check fails the run, and a run with no passed check is blocked, whatever you reply. Otherwise you decide: reply passed when what you verified covers the task's main change, with any blocked checks listed as not verified; reply blocked when a check that covers the main change is still blocked, and say what remains unverified in blockingReason. An independent reviewer may read your blocked checks and ask you to try more routes before you decide.",
    "",
    "Boundaries:",
    "- Do not update Notion, merge, commit, push, or open pull requests.",
    "- Create any test data the checks need through supported interfaces; you do not need to clean it up. Never modify or delete pre-existing user data.",
    "- Do not rename, move or delete browser captures; Factory packages them after the run. Keep credentials out of anything you save.",
    "",
    "Your final response must be exactly one JSON object with no Markdown or extra text:",
    '{"outcome":"passed|blocked","summary":"Concise result summary: what was verified, what failed and what could not be tested.","blockingReason":"What remains unverified, or null"}',
  ].join("\n");
}
