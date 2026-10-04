import { access, readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as v from "valibot";
import type { QaWorkerProcessInput } from "../../dispatcher/local-qa-process-launcher.ts";
import type { QaWorkspaceResolver } from "../product-workspace-resolver.ts";
import { CodexStructuredQaAdapter, createQaPrompt } from "./structured-qa.ts";
import type { OutputCommandRunner } from "../command-runner.ts";
import type { ResolvedRuntime, RuntimePolicy } from "../runtime-policy.ts";

describe("CodexStructuredQaAdapter", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("prepares repositories and invokes Codex with QA MCP overrides", async () => {
    vi.stubEnv("PLAYWRIGHT_MCP_SECRETS_FILE", undefined);
    const workspaceResolver = new RecordingWorkspaceResolver();
    const commandRunner = new RecordingOutputCommandRunner(passedVerdict());
    const runtimePolicy = new StaticRuntimePolicy();

    const agent = new CodexStructuredQaAdapter(
      workspaceResolver,
      runtimePolicy,
      "QA identity supplied by the profile.",
      "/usr/local/bin/codex",
      "gpt-5.6-luna",
      "xhigh",
      {
        enabled: ["chrome-devtools", "node_repl"],
        disabled: ["context7"],
      },
      commandRunner,
      async () => PASSED_JOURNAL,
    );

    await expect(agent.run(qaInput())).resolves.toMatchObject({
      outcome: "passed",
      summary: "The board loaded.",
      checks: [{ checkId: "open-board", status: "passed" }],
    });
    expect(workspaceResolver.requests).toEqual([qaInput()]);
    expect(commandRunner.calls.filter((call) => call.executable !== "git")).toEqual([
      expect.objectContaining({
        executable: "/usr/local/bin/codex",
        args: [
          "exec",
          "--cd",
          "/workspaces/qa-client",
          "--skip-git-repo-check",
          "--sandbox",
          "workspace-write",
          "--add-dir",
          "/artifacts/task-task-1/attempt-qa-attempt-1",
          "--color",
          "never",
          "--model",
          "gpt-5.6-luna",
          "--config",
          'model_reasoning_effort="xhigh"',
          "--config",
          "mcp_servers.chrome-devtools.enabled=true",
          "--config",
          "mcp_servers.node_repl.enabled=true",
          "--config",
          "mcp_servers.context7.enabled=false",
          "--config",
          'approval_policy="never"',
          "--config",
          "mcp_servers.backend_requests.enabled=false",
          "-",
        ],
      }),
    ]);
    const prompt = commandRunner.calls.find((call) => call.executable !== "git")?.input;
    const skillPath = prompt?.match(/^QA test-design skill: (.+)$/mu)?.[1] ?? "";
    expect(isAbsolute(skillPath)).toBe(true);
    expect(skillPath).toBe(
      fileURLToPath(new URL("../../../.agents/skills/qa-test-design/SKILL.md", import.meta.url)),
    );
    await expect(readFile(skillPath, "utf8")).resolves.toMatch(/^# QA test design/mu);
    expect(prompt).toContain("Read and use this skill before selecting or executing checks");
    expect(prompt).toContain("Resolve its conditional references relative to the skill directory");
    expect(prompt).toContain(
      "QA coverage plan: /artifacts/task-task-1/attempt-qa-attempt-1/diagnostics/qa-plan.md",
    );
    expect(prompt).toContain("Save a concise coverage plan there before executing checks");
    expect(prompt).toContain("reconcile outcomes and gaps with that plan before the final verdict");
    expect(prompt).toContain(
      "The plan is a review artifact, not a new verdict gate or report schema",
    );
    expect(prompt).toContain(
      "This invocation still owns role, permissions, tools, and report/evidence protocol",
    );
    expect(runtimePolicy.selections).toEqual([{ client: "local", backend: "staging" }]);
    expect((await agent.run(qaInput())).repositories).toHaveLength(9);
  });

  it.each([undefined, "/private/qa-secrets.env"])(
    "launches the official Playwright MCP with attempt-scoped output and secrets file %s",
    async (secretsFile) => {
      vi.stubEnv("PLAYWRIGHT_MCP_SECRETS_FILE", secretsFile);
      vi.stubEnv("PLAYWRIGHT_BROWSERS_PATH", "/managed/playwright-cache");
      const commandRunner = new RecordingOutputCommandRunner(passedVerdict());

      const agent = new CodexStructuredQaAdapter(
        new RecordingWorkspaceResolver(),
        new StaticRuntimePolicy(),
        "QA identity supplied by the profile.",
        "codex",
        undefined,
        undefined,
        { enabled: ["playwright"], disabled: [] },
        commandRunner,
        async () => PASSED_JOURNAL,
        async () => "/artifacts/task-task-1/attempt-qa-attempt-1/internal/playwright-mcp.json",
        [
          "plugins.example.enabled=true",
          'mcp_servers.playwright.command="profile-command"',
          'approval_policy="on-request"',
          'mcp_servers.playwright.default_tools_approval_mode="prompt"',
        ],
      );

      await agent.run(qaInput());

      const call = commandRunner.calls[0];

      const playwrightArgs = call?.args.find((argument) =>
        argument.startsWith("mcp_servers.playwright.args="),
      );

      expect(call?.args).toContain(
        `mcp_servers.playwright.command=${JSON.stringify(process.execPath)}`,
      );
      expect(call?.args).toContain(
        `mcp_servers.playwright.env.PWTEST_SOCKETS_DIR=${JSON.stringify("/tmp")}`,
      );
      expect(call?.args).toContain(
        'mcp_servers.playwright.env.PLAYWRIGHT_BROWSERS_PATH="/managed/playwright-cache"',
      );
      expect(call?.args).toContain("plugins.example.enabled=true");
      expect(call?.args?.indexOf('approval_policy="on-request"')).toBeLessThan(
        call?.args?.lastIndexOf('approval_policy="never"') ?? -1,
      );
      expect(
        call?.args?.indexOf('mcp_servers.playwright.default_tools_approval_mode="prompt"'),
      ).toBeLessThan(
        call?.args?.lastIndexOf('mcp_servers.playwright.default_tools_approval_mode="approve"') ??
          -1,
      );

      const secretsOverride = call?.args.find((argument) =>
        argument.startsWith("mcp_servers.playwright.env.PLAYWRIGHT_MCP_SECRETS_FILE="),
      );

      expect(secretsOverride).toBe(
        secretsFile
          ? `mcp_servers.playwright.env.PLAYWRIGHT_MCP_SECRETS_FILE=${JSON.stringify(secretsFile)}`
          : undefined,
      );
      expect(call?.input).toContain(
        `Playwright named-secret login bridge: ${secretsFile ? "configured" : "not configured"}.`,
      );

      expect(
        call?.input.includes(
          "browser_fill_form with literal values PRODUCT_STAGING_QA_EMAIL and PRODUCT_STAGING_QA_PASSWORD",
        ),
      ).toBe(Boolean(secretsFile));
      expect(call?.input.includes("not evidence that the MCP login bridge is missing")).toBe(
        Boolean(secretsFile),
      );
      expect(call?.input).not.toContain("/private/qa-secrets.env");
      expect(call?.input).toContain("Microphone input is synthetic, not a physical microphone");
      expect(call?.input).toContain("The factory microphone recording works.");
      expect(call?.input.includes('auth: "jwt" | "api-key"')).toBe(Boolean(secretsFile));
      expect(call?.input.includes("defaults to jwt")).toBe(Boolean(secretsFile));
      expect(
        call?.input.includes("authentication and identity proof appropriate to the chosen auth"),
      ).toBe(Boolean(secretsFile));
      expect(call?.input.includes("does not implement product MCP OAuth")).toBe(
        Boolean(secretsFile),
      );
      expect(call?.input.includes("GET user/api-key")).toBe(Boolean(secretsFile));
      expect(call?.input.includes("POST only on confirmed key-not-found")).toBe(
        Boolean(secretsFile),
      );
      expect(call?.input.includes("authScheme")).toBe(Boolean(secretsFile));
      expect(call?.input.includes("keyAcquisition")).toBe(Boolean(secretsFile));
      expect(
        call?.input.includes(
          '{auth:"jwt",method:"POST",path:"user/api-key",email:"qa-<unique>@example.com"}',
        ),
      ).toBe(Boolean(secretsFile));
      expect(call?.input.includes("Shared accounts may only reuse existing keys")).toBe(
        Boolean(secretsFile),
      );
      expect(call?.input).not.toContain(
        "Before task-specific backend checks, call backend_request",
      );

      expect(call?.args.indexOf("mcp_servers.playwright.enabled=true")).toBeLessThan(
        call?.args.indexOf('mcp_servers.playwright.command="profile-command"') ?? -1,
      );
      expect(call?.args.indexOf('mcp_servers.playwright.command="profile-command"')).toBeLessThan(
        call?.args.indexOf(`mcp_servers.playwright.command=${JSON.stringify(process.execPath)}`) ??
          -1,
      );
      expect(playwrightArgs).toBeDefined();

      const args = v.parse(
        v.array(v.string()),
        JSON.parse(playwrightArgs?.split("=", 2)[1] ?? "null"),
      );

      expect(args).toEqual([
        expect.stringMatching(/[/\\]node_modules[/\\]@playwright[/\\]mcp[/\\]cli\.js$/u),
        "--config",
        "/artifacts/task-task-1/attempt-qa-attempt-1/internal/playwright-mcp.json",
      ]);
      await expect(access(args[0] ?? "")).resolves.toBeUndefined();
    },
  );

  it("builds a bounded QA prompt from the task and PR snapshot", async () => {
    const prepared = await new RecordingWorkspaceResolver().prepare(qaInput());

    const prompt = createQaPrompt(
      qaInput(),
      resolvedRuntime(),
      "QA identity supplied by the profile.",
      prepared,
    );

    expect(prompt).toContain("Task ID: ECM-42");
    expect(prompt).toContain("Factory task ID: task-1");
    expect(prompt).toContain("Client runtime: local");
    expect(prompt).toContain("Backend runtime: staging (server and parser together)");
    expect(prompt).toContain("NEXT_PUBLIC_API_URL=/api/proxy");
    expect(prompt).toContain("BACKEND_URL=http://api.test");
    expect(prompt).toContain("NEXT_PUBLIC_BACKEND_URL=http://api.test");
    expect(prompt).toContain("QA mode: full");
    expect(prompt).toContain("both browser and HTTP capabilities are available");
    expect(prompt).toContain("An unused method is not missing evidence");
    expect(prompt).toContain("Understand the intended behavior");
    expect(prompt).toContain("inspect relevant PR changes, callers, and guards");
    expect(prompt).toContain("select affected contracts and supported verification methods");
    expect(prompt).toContain("Required verification that is unavailable blocks the verdict");
    expect(prompt).toContain("Use Playwright to exercise the web application");
    expect(prompt).toContain("Do not use Playwright APIRequestContext");
    expect(prompt).toContain("UI behavior requires UI evidence; supported API setup is permitted");
    expect(prompt).not.toContain("never use them to set up or prove browser behavior");
    expect(prompt).toContain("Do not invent fixtures");
    expect(prompt).toContain("Checkout behavior requires checkout evidence");
    expect(prompt).toContain("The signup verification bypass does not grant a paid plan");
    expect(prompt).toContain("Default to the existing test@test.com QA account");
    expect(prompt).toContain("Exercise the real email flow rather than using the bypass");
    expect(prompt).toContain("Create as many isolated accounts as the check requires");
    expect(prompt).toContain("Leave the shared QA account unchanged");
    expect(prompt).toContain("test card 4242 4242 4242 4242");
    expect(prompt).toContain("Never enter test card data into a production or live-mode checkout");
    expect(prompt).toContain(
      "Render CLI is available for read-only service, deploy, and log diagnostics",
    );
    expect(prompt).toContain("never deploy, restart, mutate environment variables");
    expect(prompt).toContain("complete a fresh UI sign-in");
    expect(prompt).toContain("Use the configured Playwright MCP tools for all browser interaction");
    expect(prompt).toContain("internal API ordinary login JWT");
    expect(prompt).toContain("public API x-api-key");
    expect(prompt).toContain("affected product MCP/OAuth contracts");
    expect(prompt).toContain("Tool path restrictions are limitations, not task exclusions");
    expect(prompt).not.toContain("outside this backend request scope");
    expect(prompt).not.toContain("Prove ordinary authenticated requests with the login JWT");
    expect(prompt).toContain("Web URL: http://client.test");
    expect(prompt).toContain("API URL: http://api.test");
    expect(prompt).toContain(
      "Local artifact directory: /artifacts/task-task-1/attempt-qa-attempt-1",
    );
    expect(prompt).toContain("Install dependencies, run setup commands");
    expect(prompt).toContain("Browser video is recorded automatically");
    expect(prompt).toContain("call browser_take_screenshot without a filename");
    expect(prompt).toContain("factory organizes MCP output");
    expect(prompt).toContain("clean up data you create through supported interfaces");
    expect(prompt).toContain("FACTORY_QA_ARTIFACT_DIR");
    expect(prompt).toContain("internal/qa-checks.jsonl");
    expect(prompt).toContain('"event":"check_started"');
    expect(prompt).toContain('"method":"browser"');
    expect(prompt).toContain('Require method on every new check: "browser", "http", or "command"');
    expect(prompt).toContain("nonsecret command output under the attempt diagnostics directory");
    expect(prompt).toContain("Before completing each browser check");
    expect(prompt).toContain("browser video and screenshot");
    expect(prompt).toContain("diagnostics/backend-network-requests.jsonl");
    expect(prompt).toContain("For command checks, list the relative paths");
    expect(prompt).toContain('"event":"check_completed"');
    expect(prompt).toContain("For browser and HTTP checks, leave the evidence array empty");
    expect(prompt).toContain("record only its final result, not superseded preliminary blockers");
    expect(prompt).toContain(
      "Do not create failed or blocked checks for diagnostics deterministically confirmed as unrelated",
    );
    expect(prompt).toContain("Do not rewrite or delete earlier journal lines");
    expect(prompt).toContain(
      "Pull requests: client: https://github.com/example-org/client/pull/42 (factory/task-1)",
    );
    expect(prompt).toContain("Cards must load.");
    expect(prompt).toContain("deterministic checks");
    expect(prompt).toContain("Pull requests are context only");
    expect(prompt).toContain("reading a diff alone cannot justify QA Passed");
    expect(prompt).toContain("Every repository starts clean at origin/main");
    expect(prompt).toContain("Do not update Notion, merge, commit, push");
    expect(prompt).toContain(
      '{"outcome":"passed","summary":"Concise result summary.","blockingReason":null}',
    );
  });

  it("uses isolated local credentials with a local backend", async () => {
    const input = qaInput();
    const prepared = await new RecordingWorkspaceResolver().prepare(input);

    const prompt = createQaPrompt(
      {
        ...input,
        runtimeSelection: { client: "local", backend: "local" },
      },
      resolvedRuntime(),
      "QA identity supplied by the profile.",
      prepared,
    );

    expect(prompt).toContain("do not use the staging QA account");
    expect(prompt).toContain("Create a unique local test account through the visible UI");
    expect(prompt).toContain("with an AgentMail inbox");
    expect(prompt).not.toContain("use PRODUCT_STAGING_QA_EMAIL and PRODUCT_STAGING_QA_PASSWORD");
  });
});

const PASSED_JOURNAL = [
  JSON.stringify({
    event: "check_started",
    checkId: "open-board",
    recordedAt: "2026-04-20T10:00:00.000Z",
    name: "Open board",
    expected: "The board loads.",
  }),
  JSON.stringify({
    event: "check_completed",
    checkId: "open-board",
    recordedAt: "2026-04-20T10:01:00.000Z",
    status: "passed",
    observed: "The board loaded.",
    evidence: [],
  }),
].join("\n");

function passedVerdict(): string {
  return JSON.stringify({
    outcome: "passed",
    summary: "The board loaded.",
    blockingReason: null,
  });
}

class RecordingWorkspaceResolver implements QaWorkspaceResolver {
  readonly requests: QaWorkerProcessInput[] = [];

  async prepare(input: QaWorkerProcessInput) {
    this.requests.push(input);

    return {
      agentPath: "/workspaces/qa-client",
      repositories: Object.fromEntries(
        [
          "client",
          "server",
          "parser",
          "social-data-package",
          "admin_pannel",
          "extension",
          "signaling",
          "lambdas",
          "viral_scraper",
        ].map((repository) => [repository, { branch: "main", path: `/workspaces/${repository}` }]),
      ),
    };
  }
}

interface CommandCall {
  readonly executable: string;
  readonly args: readonly string[];
  readonly input: string;
}

class RecordingOutputCommandRunner implements OutputCommandRunner {
  readonly calls: CommandCall[] = [];
  private readonly output: string | null;

  constructor(output: string | null) {
    this.output = output;
  }

  async run(): Promise<boolean> {
    return true;
  }

  async read(executable: string, args: readonly string[], input: string): Promise<string | null> {
    this.calls.push({ executable, args, input });

    if (executable === "git") {
      return args.includes("--show-current") ? "main" : "a".repeat(40);
    }

    return this.output;
  }
}

class StaticRuntimePolicy implements RuntimePolicy {
  readonly selections: Array<{ readonly client: string; readonly backend: string }> = [];

  resolve(selection: {
    readonly client: "local" | "staging";
    readonly backend: "local" | "staging";
  }): ResolvedRuntime {
    this.selections.push(selection);

    return resolvedRuntime();
  }
}

function resolvedRuntime() {
  return {
    web: { url: "http://client.test" },
    api: { url: "http://api.test" },
  };
}

function qaInput(): QaWorkerProcessInput {
  return {
    authorization: { bearerToken: "worker-token" },
    runtimeSelection: {
      client: "local",
      backend: "staging",
    },
    artifactDirectory: "/artifacts/task-task-1/attempt-qa-attempt-1",
    request: {
      attemptId: "qa-attempt-1",
      claim: {
        id: "qa-queue-1",
        taskId: "task-1",
        workType: "qa",
        status: "claimed",
        claimId: "claim-1",
        createdAt: "2026-04-20T10:00:00Z",
        claimedAt: "2026-04-20T10:00:00Z",
        consumedAt: null,
        taskVersion: 5,
      },
      task: {
        id: "task-1",
        source: "notion",
        sourceId: "notion-page-1",
        externalId: "ECM-42",
        title: "Repair board loading",
        summary: "Board requests fail",
        description: "Cards must load.",
        complexity: "S",
        taskTypes: ["Bug"],
        pullRequests: [
          {
            repository: "client",
            branch: "factory/task-1",
            url: "https://github.com/example-org/client/pull/42",
          },
        ],
        state: "qa_queued",
        version: 5,
        queueEntry: { id: "qa-queue-1", workType: "qa" },
        activeAttempt: null,
        createdAt: "2026-04-20T10:00:00Z",
        updatedAt: "2026-04-20T10:00:00Z",
      },
    },
    resultUrls: {
      passed: "http://coordinator.test/passed",
      failed: "http://coordinator.test/failed",
      blocked: "http://coordinator.test/blocked",
    },
  };
}
