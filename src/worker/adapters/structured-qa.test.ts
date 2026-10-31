import { execFile } from "node:child_process";
import { createServer } from "node:net";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as v from "valibot";
import type { QaWorkerProcessInput } from "../../dispatcher/local-qa-process-launcher.ts";
import type { QaWorkspaceResolver } from "../product-workspace-resolver.ts";
import { CodexStructuredQaAdapter, createQaPrompt } from "./structured-qa.ts";
import type { OutputCommandRunner } from "../command-runner.ts";
import type { ResolvedRuntime, RuntimePolicy } from "../runtime-policy.ts";

describe("CodexStructuredQaAdapter", () => {
  afterEach(() => vi.unstubAllEnvs());

  // Deployment provenance is the agent's job: Factory only delivers the tools.
  it.each(["staging", "local"] as const)(
    "gives the agent deployment tools without a Factory deployment check for %s",
    async (client) => {
      const root = await mkdtemp(join(tmpdir(), "qa-deployment-adapter-"));
      const socketPath = join(root, "helper.sock");
      const requests: string[] = [];

      const server = createServer((socket) => {
        socket.once("data", (chunk) => {
          const query = v.parse(
            v.object({ action: v.string(), repository: v.optional(v.string()) }),
            JSON.parse(chunk.toString()),
          );

          if (query.action === "prepare") {
            socket.end(JSON.stringify({ ok: true }) + "\n");

            return;
          }

          if (query.action === "release") {
            socket.end(JSON.stringify({ ok: true, result: { cleaned: true } }) + "\n");

            return;
          }

          if (!query.repository) {
            throw new Error("Missing repository");
          }

          requests.push(query.repository);
          socket.end(
            JSON.stringify({
              ok: true,
              result: {
                repository: query.repository,
                observedAt: new Date().toISOString(),
                status: "unconfigured",
              },
            }) + "\n",
          );
        });
      });

      await new Promise<void>((resolveServer) => server.listen(socketPath, resolveServer));
      let delivered: readonly string[] = [];
      const runner = new RecordingOutputCommandRunner(passedVerdict());

      const resolver = {
        async prepare(input: QaWorkerProcessInput) {
          return { ...(await new RecordingWorkspaceResolver().prepare(input)), agentPath: root };
        },
      };

      const agent = new CodexStructuredQaAdapter(
        resolver,
        new StaticRuntimePolicy(),
        "QA",
        "codex",
        undefined,
        undefined,
        { enabled: [], disabled: [] },
        runner,
        async () => PASSED_JOURNAL,
        undefined,
        [],
        async (request) => {
          delivered = request.overrides ?? [];
          expect(request.prompt).toContain("deployments.get_active_deployment");
          expect(request.prompt).toContain("Factory does not check deployments for you");
          expect(request.prompt).toContain("wait for it: poll every minute or two");

          return passedVerdict();
        },
        { FACTORY_QA_DEPLOYMENTS_ENABLED: "1", FACTORY_QA_APP_RUNTIME_SOCKET: socketPath },
      );

      try {
        const result = await agent.run({
          ...qaInput(),
          artifactDirectory: root,
          runtimeSelection: { client, backend: "staging" },
        });

        expect(result.outcome).toBe("passed");
        expect(delivered).toContain("mcp_servers.deployments.enabled=true");
        expect(delivered.join("\n")).not.toContain("API_KEY");
        expect(delivered.join("\n")).not.toContain("TOKEN");
        expect(requests).toEqual([]);
        await expect(
          readFile(join(root, "diagnostics/deployment-verification.json"), "utf8"),
        ).rejects.toThrow(/ENOENT/u);
      } finally {
        await new Promise<void>((resolveClose, reject) =>
          server.close((error) => (error ? reject(error) : resolveClose())),
        );
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  // Failure inventory: disabling an absent server creates an invalid transport;
  // inherited servers stay enabled; staging loses its accounts transport.
  // The native CLI owns parsing, without credentials, server startup or model turns.
  it.skipIf(process.env.FACTORY_CODEX_CONFIG_PROOF !== "1").each([
    { backend: "local", secretsFile: "/synthetic/secrets.env", enabled: false },
    { backend: "staging", secretsFile: undefined, enabled: false },
    { backend: "staging", secretsFile: "/synthetic/secrets.env", enabled: true },
  ] as const)(
    "loads native Codex configuration for $backend with tool enabled=$enabled",
    async ({ backend, secretsFile, enabled }) => {
      const root = await mkdtemp(join(tmpdir(), "qa-codex-config-"));

      try {
        vi.stubEnv("PLAYWRIGHT_MCP_SECRETS_FILE", secretsFile);
        const runner = new RecordingOutputCommandRunner(passedVerdict());

        const agent = new CodexStructuredQaAdapter(
          new RecordingWorkspaceResolver(),
          new StaticRuntimePolicy(),
          "QA",
          "codex",
          undefined,
          undefined,
          { enabled: [], disabled: [] },
          runner,
          async () => PASSED_JOURNAL,
        );

        await agent.run({ ...qaInput(), runtimeSelection: { client: "local", backend } });
        const args = runner.calls[0]?.args ?? [];

        const overrides = args.flatMap((arg, index) =>
          arg === "--config" ? ["--config", args[index + 1] ?? ""] : [],
        );

        const result = await promisify(execFile)("codex", ["mcp", "list", "--json", ...overrides], {
          env: { PATH: process.env.PATH, HOME: root, CODEX_HOME: root },
          timeout: 10_000,
        });

        const registry = v.parse(
          v.array(v.object({ name: v.string(), enabled: v.boolean() })),
          JSON.parse(result.stdout),
        );

        expect(registry.find((server) => server.name === "qa_accounts")).toEqual({
          name: "qa_accounts",
          enabled,
        });
        expect(registry.find((server) => server.name === "qa_checks")).toEqual({
          name: "qa_checks",
          enabled: true,
        });
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it("gives a local backend no staging secrets and no accounts tool", async () => {
    vi.stubEnv("PLAYWRIGHT_MCP_SECRETS_FILE", "/private/staging-secret.env");
    const runner = new RecordingOutputCommandRunner(passedVerdict());

    const agent = new CodexStructuredQaAdapter(
      new RecordingWorkspaceResolver(),
      new StaticRuntimePolicy(),
      "QA",
      "codex",
      undefined,
      undefined,
      { enabled: ["playwright"], disabled: [] },
      runner,
      async () => PASSED_JOURNAL,
      async () => "/artifacts/internal/playwright-mcp.json",
    );

    await agent.run({ ...qaInput(), runtimeSelection: { client: "local", backend: "local" } });
    const request = runner.calls.find((call) => call.executable === "codex");

    expect(request?.args).toContain("mcp_servers.qa_accounts.enabled=false");
    expect(request?.args.some((arg) => arg.includes("PLAYWRIGHT_MCP_SECRETS_FILE"))).toBe(false);
    expect(request?.input).toContain("the local backend has no shared QA account");
    expect(request?.input).not.toContain("/private/staging-secret.env");
    expect(request?.input).not.toContain("Playwright login bridge: configured");
  });

  // Failure inventory: appended capability instructions re-enable excluded
  // product MCP, suppress unrelated auth gaps, or disable automation transport.
  it.each(["local", "staging"] as const)(
    "keeps the delivered %s runtime capabilities within the QA scope contract",
    async (backend) => {
      vi.stubEnv("PLAYWRIGHT_MCP_SECRETS_FILE", "/private/staging-secret.env");
      const input = qaInput();
      const runner = new RecordingOutputCommandRunner(passedVerdict());

      const agent = new CodexStructuredQaAdapter(
        new RecordingWorkspaceResolver(),
        new StaticRuntimePolicy(),
        "QA",
        "codex",
        undefined,
        undefined,
        { enabled: ["playwright"], disabled: [] },
        runner,
        async () => PASSED_JOURNAL,
        async () => "/artifacts/internal/playwright-mcp.json",
      );

      await agent.run({
        ...input,
        runtimeSelection: { client: "local", backend },
        request: {
          ...input.request,
          task: {
            ...input.request.task,
            description:
              "Verify product MCP tools/call and OAuth, plus REST API-key issuance and revocation.",
          },
        },
      });
      const request = runner.calls.find((call) => call.executable === "codex");
      const prompt = request?.input ?? "";
      const overrides = request?.args ?? [];

      expect(prompt).toContain(
        "Product MCP API-key and OAuth checks are out of scope, even when the task touches them",
      );
      expect(prompt).toContain(
        "The invocation's permissions, tools and completion contracts remain authoritative",
      );
      // Candidate selection is agent-owned, but must be explicit in the delivered
      // turn, including staged runtimes and resumed sessions.
      expect(prompt).toContain("Pick and check out the candidate branches");
      expect(prompt).toContain("including resumed ones");
      expect(prompt).toContain("A closed, unmerged PR is discarded");
      expect(prompt).toContain("confirm with the deployment tools that staging runs the change");
      expect(prompt).toContain("Force states that are too brief, rare or slow to see naturally");
      expect(prompt).toContain("Never use interception to fake the result being tested");
      expect(prompt).toContain("go over the blocked checks once more");
      expect(prompt).toContain(
        "otherwise at least one passed check passes it, with blocked checks listed as not verified",
      );
      expect(prompt).not.toContain("passed with limitations");
      expect(prompt).not.toContain("backend_request");
      const skillPath = prompt.match(/^Skill qa-test-design: (.+)$/mu)?.[1] ?? "";
      const skill = await readFile(skillPath, "utf8");
      expect(skill).toContain("one success does not prove the allow rule");
      expect(skill).toContain("a new ineligible account says nothing about a key issued earlier");
      expect(skill).toContain("The factory decides the outcome from the recorded checks");
      const appSkillPath = prompt.match(/^Skill product-app: (.+)$/mu)?.[1] ?? "";
      await expect(readFile(appSkillPath, "utf8")).resolves.toContain(
        "Edge from source-4 to chat-4",
      );
      expect(prompt).toContain(
        `Test affected API contracts at ${resolvedRuntime().api.url} with qa_checks.api_request`,
      );
      expect(prompt.includes("qa_accounts tools (list_plans, create_account, sign_in)")).toBe(
        backend === "staging",
      );
      expect(overrides).toContain("mcp_servers.playwright.enabled=true");
      expect(overrides).toContain(
        `mcp_servers.qa_accounts.enabled=${backend === "staging" ? "true" : "false"}`,
      );
      expect(
        overrides.includes(
          `mcp_servers.qa_accounts.env.FACTORY_QA_BACKEND_URL="${resolvedRuntime().api.url}"`,
        ),
      ).toBe(backend === "staging");
      // Check tools are a delivered contract, not an agent-written timestamp convention.
      expect(overrides).toContain("mcp_servers.qa_checks.enabled=true");
      expect(overrides).toContain(
        `mcp_servers.qa_checks.env.FACTORY_QA_ARTIFACT_DIR=${JSON.stringify(input.artifactDirectory)}`,
      );
      expect(prompt).toContain("qa_checks.record_check");
      expect(prompt).toContain("Factory numbers the check and records the time");
      expect(prompt).not.toContain("start_check");
      expect(prompt).not.toContain("/private/staging-secret.env");
    },
  );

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
      checks: [{ checkId: "1", status: "passed" }],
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
          `mcp_servers.qa_accounts.command=${JSON.stringify(process.execPath)}`,
          "--config",
          `mcp_servers.qa_accounts.args=${JSON.stringify([join(import.meta.dirname, "..", "qa-accounts-mcp.ts")])}`,
          "--config",
          "mcp_servers.qa_accounts.enabled=false",
          "--config",
          "mcp_servers.qa_checks.enabled=true",
          "--config",
          `mcp_servers.qa_checks.command=${JSON.stringify(process.execPath)}`,
          "--config",
          `mcp_servers.qa_checks.args=${JSON.stringify([join(import.meta.dirname, "..", "qa-checks-mcp.ts")])}`,
          "--config",
          'mcp_servers.qa_checks.default_tools_approval_mode="approve"',
          "--config",
          `mcp_servers.qa_checks.env.FACTORY_QA_ARTIFACT_DIR=${JSON.stringify(qaInput().artifactDirectory)}`,
          "-",
        ],
      }),
    ]);
    const prompt = commandRunner.calls.find((call) => call.executable !== "git")?.input;
    const skillPath = prompt?.match(/^Skill qa-test-design: (.+)$/mu)?.[1] ?? "";
    expect(isAbsolute(skillPath)).toBe(true);
    await expect(readFile(skillPath, "utf8")).resolves.toMatch(/^# QA test design/mu);
    expect(prompt).toContain(
      "QA coverage plan: /artifacts/task-task-1/attempt-qa-attempt-1/diagnostics/qa-plan.md",
    );
    expect(prompt).toContain(
      "The invocation's permissions, tools and completion contracts remain authoritative",
    );
    expect(prompt).toContain(
      "Product MCP API-key and OAuth checks are out of scope, even when the task touches them",
    );
    expect(prompt).toContain("A 401 before sign-in is not an auth failure");
    expect(prompt).toContain("record it with `retryOf` set to the earlier check's number");
    expect(prompt).toContain("no staging credentials are configured");
    const skill = await readFile(skillPath, "utf8");
    expect(skill).toContain("Base assertions on documented behaviour");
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
          "mcp_servers.qa_checks.enabled=false",
          'mcp_servers.qa_checks.command="profile-check-command"',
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
      expect(call?.args?.indexOf("mcp_servers.qa_checks.enabled=false")).toBeLessThan(
        call?.args?.lastIndexOf("mcp_servers.qa_checks.enabled=true") ?? -1,
      );
      expect(
        call?.args?.indexOf('mcp_servers.qa_checks.command="profile-check-command"'),
      ).toBeLessThan(
        call?.args?.lastIndexOf(
          `mcp_servers.qa_checks.command=${JSON.stringify(process.execPath)}`,
        ) ?? -1,
      );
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
      expect(call?.input.includes("Playwright login bridge: configured.")).toBe(
        Boolean(secretsFile),
      );
      expect(
        call?.input.includes(
          "fill the literal values PRODUCT_STAGING_QA_EMAIL and PRODUCT_STAGING_QA_PASSWORD",
        ),
      ).toBe(Boolean(secretsFile));
      expect(call?.input.includes("no staging credentials are configured")).toBe(!secretsFile);
      expect(call?.args.includes("mcp_servers.qa_accounts.enabled=true")).toBe(
        Boolean(secretsFile),
      );
      expect(call?.input).not.toContain("/private/qa-secrets.env");
      expect(call?.input).toContain("the QA browser loops a synthetic spoken fixture");
      expect(call?.input).toContain("The factory microphone recording works.");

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
    expect(prompt).toContain("with the Playwright MCP tools, or your own Playwright scripts");
    expect(prompt).toContain("Do not use Playwright request contexts or browser-evaluated fetch");
    expect(prompt).toContain(
      "Test affected API contracts at http://api.test with qa_checks.api_request",
    );
    expect(prompt).not.toContain("backend_request");
    expect(prompt).toContain("Web URL: http://client.test");
    expect(prompt).toContain("API URL: http://api.test");
    expect(prompt).toContain(
      "Local artifact directory: /artifacts/task-task-1/attempt-qa-attempt-1",
    );
    expect(prompt).toContain("Video is recorded automatically");
    expect(prompt).toContain("you do not need to clean it up");
    expect(prompt).toContain("qa_checks.record_check");
    expect(prompt).not.toContain("start_check");
    expect(prompt).not.toContain('"method"');
    expect(prompt).toContain("as soon as you finish it, before starting the next");
    expect(prompt).toContain("Never record several checks at once");
    expect(prompt).toContain("name the screenshots that show the result");
    expect(prompt).toContain("its output cannot be attached");
    expect(prompt).toContain("Outcome: Factory decides it from the recorded checks");
    expect(prompt).toContain(
      "Pull requests: client: https://github.com/example-org/client/pull/42 (factory/task-1)",
    );
    expect(prompt).toContain("Cards must load.");
    expect(prompt).toContain("reading the diff alone never passes QA");
    expect(prompt).toContain("Do not update Notion, merge, commit, push");
    expect(prompt).toContain('{"summary":"Concise result summary:');
    expect(prompt).not.toContain('"outcome":"passed"');
  });

  it("starts a local backend instead of using the staging API", async () => {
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

    expect(prompt).toContain("Start the server and parser locally for the API at http://api.test");
    expect(prompt).not.toContain("Use the staging API");
    expect(prompt).not.toContain("PRODUCT_STAGING_QA_PASSWORD");
  });
});

const PASSED_JOURNAL = `${JSON.stringify({
  event: "check_recorded",
  checkId: "1",
  startedAt: "2026-04-20T10:00:00.000Z",
  recordedAt: "2026-04-20T10:01:00.000Z",
  name: "Open board",
  expected: "The board loads.",
  status: "passed",
  observed: "The board loaded.",
  evidence: [],
})}\n`;

function passedVerdict(): string {
  return JSON.stringify({ summary: "The board loaded." });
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
