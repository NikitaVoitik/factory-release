import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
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

const BACKEND_REQUESTS_MCP_PATH = fileURLToPath(
  new URL("../backend-requests-mcp.ts", import.meta.url),
);

const QA_TEST_DESIGN_SKILL_PATH = fileURLToPath(
  new URL("../../../.agents/skills/qa-test-design/SKILL.md", import.meta.url),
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
  private readonly invoke: ((request: CodexExecutionRequest) => Promise<string | null>) | undefined;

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
    invoke?: (request: CodexExecutionRequest) => Promise<string | null>,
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
  }

  async run(input: QaAgentInput): Promise<QaAgentReport> {
    const prepared = await this.workspaceResolver.prepare(input);
    const runtime = this.runtimePolicy.resolve(input.runtimeSelection);

    const playwrightConfigPath = this.mcpConfiguration.enabled.includes("playwright")
      ? await this.prepareArtifacts(input.artifactDirectory, PLAYWRIGHT_MCP_CONFIG_PATH)
      : undefined;

    // One captured configuration supplies both the MCP child and the current
    // turn's capability declaration. Codex's filtered shell is not MCP's env.
    const secretsFile = process.env.PLAYWRIGHT_MCP_SECRETS_FILE?.trim() || undefined;

    const backendRequestsConfigured =
      input.runtimeSelection.backend === "staging" && Boolean(secretsFile);

    const loginBridgeInstructions =
      playwrightConfigPath && secretsFile
        ? [
            "Playwright named-secret login bridge: configured.",
            "This is the authoritative configuration for this turn, superseding earlier setup reports. The factory supplies the secret file to the Playwright MCP server, not to your shell.",
            "On the authorized staging login form, use browser_fill_form with literal values PRODUCT_STAGING_QA_EMAIL and PRODUCT_STAGING_QA_PASSWORD; MCP substitutes the configured credentials.",
            "An absent PLAYWRIGHT_MCP_SECRETS_FILE in your shell is not evidence that the MCP login bridge is missing. Do not inspect credentials or read secret files. Verify sign-in through the visible UI.",
          ].join("\n")
        : "Playwright named-secret login bridge: not configured. Do not submit secret names as literal credentials; report the handoff limitation if fresh sign-in requires credentials.";

    const backendRequestInstructions = backendRequestsConfigured
      ? [
          "Direct staging backend request tool: configured as backend_requests.backend_request.",
          'Specify auth: "jwt" | "api-key"; it defaults to jwt. For jwt the tool privately logs in through auth/login/v2 and sends the returned JWT as Authorization: Bearer. For api-key it acquires the key privately and sends only x-api-key to the target, not a login JWT. Your shell does not need credentials, a token, or a key handoff.',
          "Use paths relative to the supplied API URL, such as auth/profile. Omit email for the shared QA account, or provide the synthetic qa-<unique>@example.com email of an isolated account created by this attempt. Each call signs in freshly so plan changes are reflected in its JWT.",
          'Specify method, optional JSON body, and optional assertions as {path: ["field", "nestedField"], equals: expectedValue}. The tool returns login/request statuses, response types and assertion matches, not raw response values.',
          "Require authentication and identity proof appropriate to the chosen auth and affected contract. Use login/request statuses and identity assertions when relevant; GET auth/profile is useful for JWT identity checks, not a mandatory check for every task or proof of public API access.",
          "For api-key the tool uses GET user/api-key to reuse an existing key and POST only on confirmed key-not-found for an isolated synthetic account. Shared accounts may only reuse existing keys; missing shared keys or attempted shared key mutations are isolation setup limitations. The tool does not rotate an existing key. Receipts include authScheme (JWT Bearer or API Key) and keyAcquisition with status reused, created, denied, or failed, lookupHttpStatus/createHttpStatus when available, and sanitized response details.",
          'If key creation itself is affected, test it explicitly with {auth:"jwt",method:"POST",path:"user/api-key",email:"qa-<unique>@example.com"} using the isolated account created by this attempt; implicit acquisition is not a substitute for that creation check. Never rotate the shared account key.',
          "Denied key acquisition is an observable product result with no target request, not proof of the target response. Network or malformed acquisition failures are setup limitations. The HTTP helper does not implement product MCP OAuth; verify affected MCP/OAuth contracts through a supported method or report required verification as blocked.",
          "The factory records sanitized request receipts in diagnostics/backend-network-requests.jsonl. Use these receipts to substantiate direct backend checks; keep browser checks separate.",
          "Never retrieve, print, export, or save passwords, JWTs, API keys, cookies, or login response bodies. A tool authentication error is a setup limitation, not a product entitlement result.",
        ].join("\n")
      : "Direct staging backend request tool: unavailable for this runtime or credential configuration. Never read secret files to replace it.";

    let report: QaAgentReport;

    try {
      // A resident session supplies execution; workspace, evidence and report
      // preparation remain owned by this adapter.
      const output = await (this.invoke ?? ((request) => this.codex.read(request)))({
        workspace: prepared.agentPath,
        additionalDirectories: [input.artifactDirectory],
        prompt: createQaPrompt(
          input,
          runtime,
          [
            this.instructions,
            loginBridgeInstructions,
            backendRequestInstructions,
            ...(playwrightConfigPath
              ? [
                  'Microphone input is synthetic, not a physical microphone. The configured QA browser loops a spoken fixture: "The factory microphone recording works." Exercise recording through visible UI controls and verify the resulting transcription; do not substitute or inject a transcript. Describe this as synthetic-audio coverage, not physical-device coverage.',
                ]
              : []),
          ].join("\n\n"),
          prepared,
        ),
        overrides: [
          ...this.overrides,
          'approval_policy="never"',
          ...factoryPlaywrightMcpOverrides(playwrightConfigPath, secretsFile),
          ...factoryBackendRequestMcpOverrides(
            backendRequestsConfigured,
            runtime.api.url,
            secretsFile,
            input.artifactDirectory,
          ),
        ],
      });

      const journal = await this.readJournal(input.artifactDirectory);
      report = assembleQaReport(parseQaFinalVerdict(output), journal, []);
    } catch (error) {
      if (this.invoke) {
        throw error;
      }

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
      PLAYWRIGHT_MCP_CLI_PATH,
      "--config",
      playwrightConfigPath,
    ])}`,
  ];
}

function factoryBackendRequestMcpOverrides(
  configured: boolean,
  apiUrl: string,
  secretsFile: string | undefined,
  artifactDirectory: string,
): string[] {
  if (!configured || !secretsFile) {
    return ["mcp_servers.backend_requests.enabled=false"];
  }

  return [
    "mcp_servers.backend_requests.enabled=true",
    `mcp_servers.backend_requests.command=${JSON.stringify(process.execPath)}`,
    `mcp_servers.backend_requests.args=${JSON.stringify([BACKEND_REQUESTS_MCP_PATH])}`,
    'mcp_servers.backend_requests.default_tools_approval_mode="approve"',
    `mcp_servers.backend_requests.env.FACTORY_QA_BACKEND_URL=${JSON.stringify(apiUrl)}`,
    `mcp_servers.backend_requests.env.FACTORY_QA_BACKEND_SECRETS_FILE=${JSON.stringify(secretsFile)}`,
    `mcp_servers.backend_requests.env.FACTORY_QA_BACKEND_EVIDENCE_DIR=${JSON.stringify(artifactDirectory)}`,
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
    `QA test-design skill: ${QA_TEST_DESIGN_SKILL_PATH}`,
    "Read and use this skill before selecting or executing checks. Resolve its conditional references relative to the skill directory, not the product repository working directory.",
    "This invocation still owns role, permissions, tools, and report/evidence protocol; the skill does not grant capabilities or replace those contracts.",
    `QA coverage plan: ${join(input.artifactDirectory, "diagnostics", "qa-plan.md")}`,
    "Save a concise coverage plan there before executing checks; reconcile outcomes and gaps with that plan before the final verdict. The plan is a review artifact, not a new verdict gate or report schema.",
    "",
    "Evaluate the selected runtime combination against the task specification.",
    "Every repository starts clean at origin/main.",
    "Choose which branches or commits to inspect or check out. Pull requests are context only.",
    "Install dependencies, run setup commands, and start only the allowed local services you need.",
    "Perform task-specific checks and evidence collection in this same turn.",
    "The selected runtime is the source of behavioral evidence; reading a diff alone cannot justify QA Passed.",
    "Full QA means both browser and HTTP capabilities are available, not that either or both must be used when irrelevant. An unused method is not missing evidence; there are no browser or API check quotas.",
    "Understand the intended behavior from the task, inspect relevant PR changes, callers, and guards, then select affected contracts and supported verification methods. Report verification gaps rather than narrowing the task to fit the tools.",
    "Required verification that is unavailable blocks the verdict; do not issue a scoped pass for an unverified required contract.",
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
    "Account and subscription setup (current factory invocation policy):",
    "- This policy governs account setup for this structured QA invocation, including resumed threads. It supersedes older saved role instructions restricting named secrets to login-only or requiring AgentMail for every isolated signup; credential secrecy and staging-only safeguards still apply.",
    "- Default to the existing test@test.com QA account using PRODUCT_STAGING_QA_EMAIL and PRODUCT_STAGING_QA_PASSWORD when a shared staging account is appropriate. Never print, commit, or save the credentials in artifacts.",
    "- For ordinary isolated staging signup, use a unique synthetic email per account, such as qa-<uuid>@example.com, and fill the signup password through Playwright browser_fill_form with the literal named secret PRODUCT_STAGING_QA_PASSWORD. The staging application accepts any email and bypasses email verification when this QA password is used. A real mailbox and an additional password handoff are unnecessary when this named secret is configured. Use this bypass only on authorized staging signup/login forms, never production; never read, substitute, print, or save the secret value yourself.",
    "- Use AgentMail only when the check actually exercises email delivery, email verification, or password reset. Exercise the real email flow rather than using the bypass as evidence that verification works.",
    "- Create as many isolated accounts as the check requires and verify signup succeeded. Track and clean up only accounts/data created by this attempt through supported staging flows. Leave the shared QA account unchanged.",
    "- For plan eligibility checks, establish and verify each isolated account's required plan through setup options supported today: staging Stripe test-mode checkout, or a repository-documented supported API setup when available. Do not invent fixtures, entitlement setters, seed endpoints, or new setup tools. The signup verification bypass does not grant a paid plan.",
    "- Checkout behavior requires checkout evidence; entitlement checks may use supported setup but must independently verify the resulting plan and affected access contract. Setup success alone is not entitlement or checkout proof.",
    "- For subscription checks on local or staging Stripe test mode, use test card 4242 4242 4242 4242 with any future expiration date and any three-digit CVC. Never enter test card data into a production or live-mode checkout.",
    "- The Render CLI is available for read-only service, deploy, and log diagnostics. Use non-interactive structured output when relevant; never deploy, restart, mutate environment variables, or otherwise change Render resources.",
    "",
    "Testing interface:",
    "- Redirect stdout and stderr from every background service into the runtime log directory.",
    "- Keep required local services running while performing their checks.",
    ...(input.runtimeSelection.client === "local"
      ? [
          `- If client execution is needed for the selected checks, start and verify it locally at ${runtime.web.url}.`,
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
      ? [
          `- If backend execution is needed for the selected checks, start and verify the server and parser for the API at ${runtime.api.url}.`,
        ]
      : [
          `- Use the supplied staging API URL ${runtime.api.url}; do not start a local replacement.`,
        ]),
    ...(qaMode === "frontend" || qaMode === "full"
      ? [
          `- Use Playwright to exercise the web application at ${runtime.web.url} when affected UI behavior requires verification.`,
          "- Prefer user-visible roles, labels, and accessible names over CSS selectors.",
          "- UI behavior requires UI evidence; supported API setup is permitted, but HTTP responses do not prove UI behavior.",
          "- Do not use Playwright APIRequestContext, request.newContext, or browser-evaluated fetch as a substitute for the configured HTTP helper or UI evidence. Keep HTTP checks outside browser automation.",
          ...(input.runtimeSelection.backend === "staging"
            ? [
                "- For authenticated browser flows that do not require account isolation, use the supplied default staging QA account.",
              ]
            : [
                "- For the isolated local backend, do not use the staging QA account. Create a unique local test account through the visible UI with an AgentMail inbox, or use a repository-documented local seed account, and clean up the data you create.",
              ]),
          "- Before task-specific authenticated browser checks, complete a fresh UI sign-in and confirm the application bootstrap requests finish; do not rely on an existing browser session that has not loaded its user data.",
          "- Use the configured Playwright MCP tools for all browser interaction and evidence. Do not write or run ad hoc browser automation scripts.",
          "- Keep direct API checks separate from browser checks, even when an API is used for supported browser setup.",
          "- Capture browser console errors and failed network requests relevant to the task.",
          "- Browser video is recorded automatically. Before completing each browser check, call browser_take_screenshot without a filename so MCP saves it in the attempt output directory.",
          "- Use browser_snapshot when it helps explain the observed state. Do not provide custom output filenames.",
          "- The factory organizes MCP output and builds the final evidence manifest after the browser closes.",
          "- FACTORY_QA_ARTIFACT_DIR points to that same attempt-specific directory.",
        ]
      : []),
    ...(qaMode === "backend" || qaMode === "full"
      ? [
          `- Exercise affected HTTP contracts at ${runtime.api.url} using the configured backend_requests.backend_request tool when supported.`,
          "- Distinguish internal API ordinary login JWT, public API x-api-key, and affected product MCP/OAuth contracts. Inspect controllers, authentication guards, callers, and route-specific permissions before selecting requests and expected results; verify the auth and plan rules of the affected contract, not a different interface.",
          "- Tool path restrictions are limitations, not task exclusions. If a required contract cannot be exercised through a supported method, report the gap and block rather than replacing it with an unrelated ordinary JWT check.",
          "- Establish accounts and plans through supported setup, then verify the affected contract with appropriate authentication. Public API plan gates do not apply automatically to web-login JWT routes; browser UI or key management alone does not prove direct API access.",
          "- Validate response status, schema, and task-specific behavior without a browser.",
          "- The parser is internal; test parser-backed behavior only through the backend API.",
        ]
      : []),
    "",
    "Check reporting:",
    `- Append exactly one JSON object per line to ${join(input.artifactDirectory, QA_CHECK_JOURNAL_FILENAME)} as each check happens.`,
    '- Before a check, append: {"event":"check_started","checkId":"stable-id","recordedAt":"ISO-8601 timestamp","name":"concise name","method":"browser","expected":"expected behavior"}',
    '- Require method on every new check: "browser", "http", or "command", matching how the behavior is actually verified. Split checks when different methods require separate evidence.',
    '- Immediately after it, append: {"event":"check_completed","checkId":"same-id","recordedAt":"ISO-8601 timestamp","status":"passed|failed|blocked","observed":"what happened","evidence":["relative/path"]}',
    "- Match evidence to the method: browser video and screenshot for browser checks; nonempty sanitized diagnostics/backend-network-requests.jsonl receipts recorded during each HTTP check's open journal interval for HTTP checks. Earlier receipts cannot prove a new check. For browser and HTTP checks, leave the evidence array empty; the factory associates runner captures with checks and assigns stable evidence IDs after the run.",
    "- Command checks may capture nonsecret command output under the attempt diagnostics directory. For command checks, list the relative paths of the nonempty captured output in check_completed.evidence, such as diagnostics/command.log; internal files and browser/network captures are not command proof. Do not use command checks to run ad hoc browser scripts.",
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
    "- Avoid creating persistent test data unless required; clean up data you create through supported interfaces, and never modify or delete pre-existing user data.",
    "- Do not manually save or export browser or HTTP evidence files. Use configured captures and let the factory package their output; only command checks may save sanitized command output as specified above.",
    "",
    "Your final response must be exactly one JSON object with no Markdown or extra text:",
    '{"outcome":"passed","summary":"Concise result summary.","blockingReason":null}',
    'Use outcome "failed" for a demonstrated defect. Use outcome "blocked" and replace null with a concise blocking reason when no verdict is possible.',
  ].join("\n");
}
