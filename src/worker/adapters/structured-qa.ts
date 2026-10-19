import { readFile, mkdtemp, writeFile, rm } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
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
import { QaAgentFailure, type QaAgent } from "../qa-worker.ts";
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
import { prepareAgentGuidance } from "../agent-guidance.ts";
import { QaAppRuntime } from "../qa-app-runtime.ts";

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

const QA_CHECKS_MCP_PATH = fileURLToPath(new URL("../qa-checks-mcp.ts", import.meta.url));

const DEPLOYMENT_INSTRUCTIONS = [
  "Deployment tools: deployments.get_active_deployment (repository) and deployments.list_recent_deployments (repository, optional limit 1-20) report the commit each staging service runs. Factory does not check deployments for you.",
  "When a check depends on staging running a change, confirm it yourself: read the PR's merge commit with gh, fetch it and the active deployment's commit from that deployment's gitRepository (the client deploys from a mirror), then run git merge-base --is-ancestor.",
  "If staging does not run the change yet but deployments.list_recent_deployments shows a newer deployment in progress (for example Vercel QUEUED or BUILDING, Render build_in_progress or update_in_progress), wait for it: poll every minute or two until it is active or fails, then check again before testing.",
  "Lookups are recorded in diagnostics/deployment-lookups.jsonl; do not edit it. These tools cannot deploy, restart or change staging.",
].join("\n");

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
    invoke?: (request: CodexExecutionRequest) => Promise<string | null>,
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

    // One captured configuration supplies both the MCP child and the current
    // turn's capability declaration. Codex's filtered shell is not MCP's env.
    const local = input.runtimeSelection.backend === "local";

    const localSecrets = local
      ? await mkdtemp(join(tmpdir(), "factory-qa-local-secrets-"))
      : undefined;

    const secretsFile = localSecrets
      ? join(localSecrets, "credentials.env")
      : this.environment.PLAYWRIGHT_MCP_SECRETS_FILE?.trim() || undefined;

    if (localSecrets && secretsFile) {
      try {
        await writeFile(
          secretsFile,
          `PRODUCT_LOCAL_QA_PASSWORD=Factory_QA_${randomBytes(32).toString("hex")}!\n`,
          { mode: 0o600 },
        );
      } catch (error) {
        await rm(localSecrets, { recursive: true, force: true });
        throw error;
      }
    }

    const backendRequestsConfigured = Boolean(secretsFile);

    const loginBridgeInstructions =
      playwrightConfigPath && secretsFile
        ? local
          ? "Playwright named-secret local login bridge: configured. For isolated local signup/login forms use a synthetic qa-<unique>@example.com email and the literal PRODUCT_LOCAL_QA_PASSWORD. MCP privately substitutes the per-invocation local password. Never use staging credential names locally or read the secret file."
          : [
              "Playwright named-secret login bridge: configured.",
              "This is the authoritative configuration for this turn, superseding earlier setup reports. The factory supplies the secret file to the Playwright MCP server, not to your shell.",
              "On the authorized staging login form, use browser_fill_form with literal values PRODUCT_STAGING_QA_EMAIL and PRODUCT_STAGING_QA_PASSWORD; MCP substitutes the configured credentials.",
              "An absent PLAYWRIGHT_MCP_SECRETS_FILE in your shell is not evidence that the MCP login bridge is missing. Do not inspect credentials or read secret files. Verify sign-in through the visible UI.",
            ].join("\n")
        : "Playwright named-secret login bridge: not configured. Do not submit secret names as literal credentials; report the handoff limitation if fresh sign-in requires credentials.";

    const backendRequestInstructions = local
      ? [
          "Direct local backend request tool: configured as backend_requests.backend_request for the supplied loopback API URL. It uses an invocation-private local password, never staging credentials.",
          'Supported auth for in-scope HTTP checks: "none" for public routes and supported isolated signup; "jwt" for app endpoints; "api-key" for REST endpoints. Authenticated calls require email:"qa-<unique>@example.com" for an isolated local account.',
          'To create an isolated account via the supported product API, call {auth:"none",method:"POST",path:"auth/signup",email:"qa-<unique>@example.com",body:{email:"qa-<unique>@example.com",password:"PRODUCT_LOCAL_QA_PASSWORD",name:"QA"}}. The helper substitutes the password privately. The helper does not bypass verification or create paid entitlements; follow the isolated-database steps in the app runtime guidance for verification, subscriptions and admin.',
          'JWT calls log in through auth/login/v2 internally. API-key calls privately reuse GET user/api-key or POST only on confirmed key-not-found. Test issuance directly with {auth:"jwt",method:"POST",path:"user/api-key",email:"qa-<unique>@example.com"}. Use the seeded plans from the app runtime steps; never Stripe checkout.',
          "For same-credential REST downgrade checks set reuseCredential:true on BOTH the initial allowed request and subsequent denied request. The helper retains exactly that REST API key in private process memory and does not reacquire/replace it after the plan change. Receipts identify credentialReused and acquisition statuses. Use unique emails to keep scenarios independent.",
          'Query parameters belong in query:{limit:2,...}, not path. Responses support assertions:[{path:["result","field"],equals:expected}]. Only status, schema and assertion matches are returned; passwords, keys, tokens, cookies, session IDs and response values remain private.',
          "The factory records sanitized request receipts in diagnostics/backend-network-requests.jsonl. Reference them for HTTP checks. Account creation/login failures required for in-scope checks are setup blockers; HTTP 403 from the target with a retained credential is an observable product result. Do not invent fixtures or entitlement setters beyond the app runtime's isolated-database steps.",
        ].join("\n")
      : backendRequestsConfigured
        ? [
            "Direct staging backend request tool: configured as backend_requests.backend_request.",
            "Account scripts on the same server: backend_requests.list_plans lists staging plans (id, name, period, type). backend_requests.create_account creates a verified account for a new qa-<unique>@example.com email, grants a plan when planId is given, and drops admin unless admin=true; it returns the final isAdmin, hasSubscription and emailVerified. Use it whenever a check needs a separate account, with or without a plan. Sign in through browser forms with that email and the literal PRODUCT_STAGING_QA_PASSWORD.",
            'Specify auth: "jwt" | "api-key"; it defaults to jwt. For jwt the tool privately logs in through auth/login/v2 and sends the returned JWT as Authorization: Bearer. For api-key it acquires the key privately and sends only x-api-key to the target, not a login JWT. Your shell does not need credentials, a token, or a key handoff.',
            "Use paths relative to the supplied API URL, such as auth/profile. Omit email for the shared QA account, or provide the synthetic qa-<unique>@example.com email of an isolated account created by this attempt. Each call signs in freshly so plan changes are reflected in its JWT.",
            'Specify method, optional JSON body, and optional assertions as {path: ["field", "nestedField"], equals: expectedValue}. The tool returns login/request statuses, response types and assertion matches, not raw response values.',
            "Require authentication and identity proof appropriate to the chosen auth and affected contract. Use login/request statuses and identity assertions when relevant; GET auth/profile is useful for JWT identity checks, not a mandatory check for every task or proof of public API access.",
            "For api-key the tool uses GET user/api-key to reuse an existing key and POST only on confirmed key-not-found for an isolated synthetic account. Shared accounts may only reuse existing keys; missing shared keys or attempted shared key mutations are isolation setup limitations. The tool does not rotate an existing key. Receipts include authScheme (JWT Bearer or API Key) and keyAcquisition with status reused, created, denied, or failed, lookupHttpStatus/createHttpStatus when available, and sanitized response details.",
            'If key creation itself is affected, test it explicitly with {auth:"jwt",method:"POST",path:"user/api-key",email:"qa-<unique>@example.com"} using the isolated account created by this attempt; implicit acquisition is not a substitute for that creation check. Never rotate the shared account key.',
            "Denied key acquisition is an observable product result with no target request, not proof of the target response. Network or malformed acquisition failures are setup limitations.",
            "The factory records sanitized request receipts in diagnostics/backend-network-requests.jsonl. Use these receipts to substantiate direct backend checks; keep browser checks separate.",
            "Never retrieve, print, export, or save passwords, JWTs, API keys, cookies, or login response bodies. A tool authentication error is a setup limitation, not a product entitlement result.",
          ].join("\n")
        : "Direct staging backend request tool: unavailable for this runtime or credential configuration. Never read secret files to replace it.";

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
      const output = await (this.invoke ?? ((request) => this.codex.read(request)))({
        workspace: prepared.agentPath,
        additionalDirectories: [input.artifactDirectory],
        prompt: createQaPrompt(
          input,
          runtime,
          [
            instructions,
            appInstructions,
            loginBridgeInstructions,
            backendRequestInstructions,
            ...(deploymentSocket ? [DEPLOYMENT_INSTRUCTIONS] : []),
            "Apply the QA playbook's scope exclusions before selecting HTTP checks. Unsupported authentication or request paths are limitations, not scope exclusions: investigate supported alternatives and reconcile completed blocked checks under the outcome rules below.",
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
            input.runtimeSelection.backend,
          ),
          "mcp_servers.qa_checks.enabled=true",
          `mcp_servers.qa_checks.command=${JSON.stringify(process.execPath)}`,
          `mcp_servers.qa_checks.args=${JSON.stringify([QA_CHECKS_MCP_PATH])}`,
          'mcp_servers.qa_checks.default_tools_approval_mode="approve"',
          `mcp_servers.qa_checks.env.FACTORY_QA_ARTIFACT_DIR=${JSON.stringify(input.artifactDirectory)}`,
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
      });

      stage = "report";
      const journal = await this.readJournal(input.artifactDirectory);
      report = assembleQaReport(parseQaFinalVerdict(output), journal, []);
    } catch {
      const failure = new QaAgentFailure(stage);

      if (this.invoke) {
        throw failure;
      }

      report = createBlockedQaReport(failure.message);
    } finally {
      try {
        if (appRuntime) {
          await appRuntime.release();
        }
      } finally {
        if (localSecrets) {
          await rm(localSecrets, { recursive: true, force: true });
        }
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
  runtime: "local" | "staging",
): string[] {
  // Codex validates transport even for disabled entries. Always define our
  // transport, including when the base registry has no backend_requests server.
  const transport = [
    `mcp_servers.backend_requests.command=${JSON.stringify(process.execPath)}`,
    `mcp_servers.backend_requests.args=${JSON.stringify([BACKEND_REQUESTS_MCP_PATH])}`,
  ];

  if (!configured || !secretsFile) {
    return [...transport, "mcp_servers.backend_requests.enabled=false"];
  }

  return [
    "mcp_servers.backend_requests.enabled=true",
    ...transport,
    'mcp_servers.backend_requests.default_tools_approval_mode="approve"',
    `mcp_servers.backend_requests.env.FACTORY_QA_BACKEND_RUNTIME=${JSON.stringify(runtime)}`,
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
    `QA coverage plan: ${join(input.artifactDirectory, "diagnostics", "qa-plan.md")}`,
    "The plan is a review artifact, not a new verdict gate or report schema.",
    "",
    "This invocation is structured QA against the selected runtime combination.",
    "Every repository starts clean at origin/main; this is only a starting baseline.",
    "Before task-specific checks, select, fetch and check out the task's candidate branches in the prepared private workspaces.",
    "Use the QA playbook's candidate source selection steps for this invocation, including resumed sessions; these supersede older source-selection instructions.",
    "Perform task-specific checks and evidence collection in this same turn.",
    "The selected runtime is the source of behavioral evidence; reading a diff alone cannot justify QA Passed.",
    "Full QA means both browser and HTTP capabilities are available.",
    "Apply the QA playbook's explicit exclusions and completed-limitations policy without implying full task verification. The outcome rules below apply to this invocation, including resumed sessions.",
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
    "Testing interface:",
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
          "- UI behavior requires UI evidence; supported API setup is permitted, but HTTP responses do not prove UI behavior.",
          "- Do not use Playwright APIRequestContext, request.newContext, or browser-evaluated fetch as a substitute for the configured HTTP helper or UI evidence. Keep HTTP checks outside browser automation.",
          ...(input.runtimeSelection.backend === "staging"
            ? [
                "- Use the supplied default staging QA account for authenticated browser flows unless the check tests behaviour that needs a new account.",
              ]
            : [
                "- The staging QA account and its credentials are not authorized for the isolated local backend.",
              ]),
          "- Use the configured Playwright MCP tools for browser evidence. You may also write and run your own browser automation scripts against the same runtime when the MCP tools are not enough.",
          "- Keep direct API checks separate from browser checks, even when an API is used for supported browser setup.",
          "- Browser video is recorded automatically. Before completing each browser check, call browser_take_screenshot without a filename so MCP saves it in the attempt output directory.",
          "- Use browser_snapshot when it helps explain the observed state. Do not provide custom output filenames.",
          "- The factory organizes MCP output and builds the final evidence manifest after the browser closes.",
          "- FACTORY_QA_ARTIFACT_DIR points to that same attempt-specific directory.",
        ]
      : []),
    ...(qaMode === "backend" || qaMode === "full"
      ? [
          `- Exercise affected HTTP contracts at ${runtime.api.url} using the configured backend_requests.backend_request tool when supported.`,
          "- Apply the QA playbook's explicit scope exclusions first. For remaining in-scope contracts, tool path restrictions are limitations, not exclusions: document the gap and supported alternatives tried; keep an untestable contract blocked rather than replacing it with an unrelated ordinary JWT check. Reconcile the overall verdict under the outcome rules.",
        ]
      : []),
    "",
    "Setup and startup repair:",
    "- Actively diagnose and repair setup or startup failures, then continue QA. Reversible repairs in the attempt's private environment and prepared checkouts do not require another permission request. Follow the QA playbook's setup and startup repair policy.",
    "- You may repair caches, dependency installation, native builds, local configuration and isolated services, and try temporary dependency, lockfile, build or source fixes in prepared checkouts. Preserve the original revision and failure; save sanitized repair commands, logs, diffs and health-check results under the supplied runtime-log or diagnostics directory.",
    "- Verify the repair and re-run affected checks. Do not stop at the first startup failure or treat --ignore-scripts as a completed native build. Do not disable compiler diagnostics, authentication, entitlement enforcement or required assertions to obtain a pass.",
    "- Distinguish original-candidate results from checks after temporary product changes. A demonstrated candidate defect remains failed even if your scratch repair works; the software repair loop publishes fixes. Identify unrelated baseline repairs and coverage limits in the report. Complete unresolved setup checks as blocked after reasonable targeted repairs; reconcile the overall verdict under the outcome rules. Keep the selected runtime and shared staging services unchanged.",
    "",
    "Check reporting:",
    "- Use the configured qa_checks.start_check and qa_checks.complete_check tools for this invocation, including resumed sessions. These tools replace any saved instructions to append journal events manually.",
    "- The factory supplies timestamps and appends the check journal. Do not write or edit the check journal or supply, guess, or backfill timestamps.",
    '- Before a check, call qa_checks.start_check with {"checkId":"stable-id","name":"concise name","method":"browser","expected":"expected behavior"}. Wait for start_check to succeed before performing check actions.',
    '- Require method on every new check: "browser", "http", or "command", matching how the behavior is actually verified. Split checks when different methods require separate evidence.',
    '- After the actions and required captures finish, call qa_checks.complete_check with {"checkId":"same-id","status":"passed|failed|blocked","observed":"what happened","evidence":[]}. Only one check may be open at a time; await completion before starting another.',
    "- Match evidence to the method: browser video and screenshot for browser checks; take the screenshot while the check is open, before complete_check. Await HTTP requests so their full saved diagnostics/backend-network-requests.jsonl receipt intervals fall inside the open check. Earlier or later captures cannot prove a new check. For browser and HTTP checks, leave the evidence array empty; the factory associates runner captures with checks and assigns stable evidence IDs after the run.",
    "- Command checks may capture nonsecret command output under the attempt diagnostics directory. For command checks, list the relative paths of the nonempty captured output in complete_check.evidence, such as diagnostics/command.log; internal files and browser/network captures are not command proof.",
    "- The tools record exactly one check_started and one check_completed per unique checkId. Keep a logical check open while trying reasonable setup alternatives and record only its final result.",
    "- Once completed, a checkId is closed: after resolving setup, use a new checkId and link the earlier setup check in prose in observed. Distinguish setup checks from task acceptance checks in name and expected; successful setup does not establish acceptance. Never append blocked then passed completions for the same ID.",
    "- If a check tool refuses an operation, diagnose the error; never bypass it by editing the journal, inventing times, or replaying an ID. Unfinished checks and missing required evidence remain blocking.",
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
    '- Return "passed" when deterministic checks demonstrate the in-scope requested behavior works.',
    "- A completed blocked check may record a genuine documented untestable environment or external-transition limitation: state what remains unverified, the constraint and its proof, and supported alternatives tried. Keep the check blocked; never call it passed.",
    "- Force states that are too brief, rare or slow to observe naturally instead of blocking: delay, fail or replace browser requests with Playwright routing, simulate offline or a throttled network, or wait out a documented timeout. Record what you forced in observed; the forced condition is setup and the product's own reaction is the observation. Never use interception to supply the result under test.",
    "- Complete a check as blocked only after trying the concrete routes available for its state, including forcing it, and list each route and why it did not work in observed. Scenarios marked unavailable during planning are provisional and must be attempted during execution.",
    "- Before the final report, run a challenge pass over every blocked check: propose untried routes and try them under a new checkId that names the earlier check in observed. Reconcile an obligation a retry verifies as covered; keep a check blocked only when no untried route remains.",
    "- Completed blocked limitations still require the existing method-specific evidence: collect browser screenshot/video proof of the constraint when required. This verdict policy does not waive media or evidence completeness requirements. Missing screenshots remain a separate potential publication blocker even when the limitation permits an overall passed verdict.",
    '- Return "passed" with limitations only when meaningful in-scope checks executed and passed and every remaining blocked check meets that limitation policy, with no failed checks, incomplete execution, integrity failures or evidence failures. The summary must explicitly say "passed with limitations" and name the remaining unverified contracts. No checks or all-blocked checks cannot pass.',
    '- Return "failed" when a deterministic check demonstrates a product defect.',
    '- Return "blocked" when no verdict is possible. Temporary runtime, authentication or tool failures, unfinished checks, invalid journals and missing required executed evidence remain blocking. Actual product failed assertions are not waivable.',
    "- Re-evaluate saved run/task reports; never automatically convert an earlier blocked result under this policy.",
    "",
    "Factory-specific boundaries:",
    "- Do not update Notion, merge, commit, push, or open pull requests.",
    "- Create any test data the checks need through supported interfaces; you do not need to clean it up. Never modify or delete pre-existing user data.",
    "- Do not manually save or export browser or HTTP evidence files. Use configured captures and let the factory package their output; only command checks may save sanitized command output as specified above.",
    "",
    "Your final response must be exactly one JSON object with no Markdown or extra text:",
    '{"outcome":"passed","summary":"Concise result summary.","blockingReason":null}',
    'Use outcome "failed" for a demonstrated defect. Use outcome "blocked" and replace null with a concise blocking reason when no verdict is possible.',
  ].join("\n");
}
