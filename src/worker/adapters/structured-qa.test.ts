import { execFile } from "node:child_process";
import { createServer } from "node:net";
import { access, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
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
  // inherited servers stay enabled; staging loses its authenticated transport.
  // The native CLI owns parsing, without credentials, server startup or model turns.
  it.skipIf(process.env.FACTORY_CODEX_CONFIG_PROOF !== "1").each([
    { backend: "local", secretsFile: undefined, enabled: true },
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

        expect(registry.find((server) => server.name === "backend_requests")).toEqual({
          name: "backend_requests",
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

  it("enables local HTTP and browser tools with isolated private local credentials, then removes them", async () => {
    vi.stubEnv("PLAYWRIGHT_MCP_SECRETS_FILE", "/private/staging-secret.env");
    const runner = new RecordingOutputCommandRunner(passedVerdict());
    let localFile = "";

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
      [],
      async (request) => {
        const override = request.overrides?.find((value) =>
          value.startsWith("mcp_servers.backend_requests.env.FACTORY_QA_BACKEND_SECRETS_FILE="),
        );

        localFile = v.parse(
          v.string(),
          JSON.parse(override?.split("=").slice(1).join("=") ?? '""'),
        );
        const data = await readFile(localFile, "utf8");
        expect(data).toMatch(/^PRODUCT_LOCAL_QA_PASSWORD=.+\n$/);
        expect(data).not.toContain("STAGING");
        expect((await stat(localFile)).mode & 0o777).toBe(0o600);
        expect(request.overrides).toContain("mcp_servers.backend_requests.enabled=true");
        expect(request.overrides).toContain(
          'mcp_servers.backend_requests.env.FACTORY_QA_BACKEND_RUNTIME="local"',
        );
        expect(request.overrides).toContain(
          `mcp_servers.playwright.env.PLAYWRIGHT_MCP_SECRETS_FILE=${JSON.stringify(localFile)}`,
        );
        expect(request.prompt).toContain("PRODUCT_LOCAL_QA_PASSWORD");
        expect(request.prompt).toContain('"api-key" for REST endpoints');
        expect(request.prompt).not.toContain(data.trim().split("=")[1]);

        return passedVerdict();
      },
    );

    await agent.run({ ...qaInput(), runtimeSelection: { client: "local", backend: "local" } });
    expect(localFile).not.toBe("");
    await expect(access(localFile)).rejects.toThrow("ENOENT");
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
        "This exclusion overrides task requirements and saved conversation history",
      );
      expect(prompt).toContain(
        "Automation browser and HTTP tools carried over MCP remain in scope, as do applicable REST/UI checks",
      );
      expect(prompt).toContain("Explicitly excluded scope alone does not block applicable REST QA");
      expect(prompt).toContain(
        "The invocation's permissions, tools and completion contracts remain authoritative",
      );
      // Candidate selection is agent-owned, but must be explicit in the delivered
      // turn, including staged runtimes and sessions carrying older instructions.
      expect(prompt).toContain(
        "Before task-specific checks, select, fetch and check out the task's candidate branches",
      );
      expect(prompt).toContain(
        "Use the QA playbook's candidate source selection steps for this invocation, including resumed sessions",
      );
      expect(prompt).toContain("last linked PR per repository");
      expect(prompt).toContain("branches in related repositories");
      expect(prompt).toContain("selected branch and full commit SHA");
      expect(prompt).toContain(
        "otherwise verify the selected remote branch head and record the PR as unavailable",
      );
      expect(prompt).toContain(
        "For staging runtimes, confirm with the deployment tools that staging runs the selected changes",
      );
      expect(prompt).toContain(
        "Unsupported authentication or request paths are limitations, not scope exclusions",
      );
      expect(prompt).toContain(
        "A completed blocked check may record a genuine documented untestable environment or external-transition limitation",
      );
      expect(prompt).toContain(
        "state what remains unverified, the constraint and its proof, and supported alternatives tried",
      );
      expect(prompt).toContain("Keep the check blocked; never call it passed");
      expect(prompt).toContain(
        "Force states that are too brief, rare or slow to observe naturally instead of blocking",
      );
      expect(prompt).toContain("Never use interception to supply the result under test");
      expect(prompt).toContain(
        "Scenarios marked unavailable during planning are provisional and must be attempted during execution",
      );
      expect(prompt).toContain(
        "Before the final report, run a challenge pass over every blocked check",
      );
      expect(prompt).toContain(
        'Return "passed" with limitations only when meaningful in-scope checks executed and passed',
      );
      expect(prompt).toContain(
        "no failed checks, incomplete execution, integrity failures or evidence failures",
      );
      expect(prompt).toContain(
        'The summary must explicitly say "passed with limitations" and name the remaining unverified contracts',
      );
      expect(prompt).toContain("No checks or all-blocked checks cannot pass");
      expect(prompt).toContain(
        "Temporary runtime, authentication or tool failures, unfinished checks, invalid journals and missing required executed evidence remain blocking",
      );
      expect(prompt).toContain(
        "Completed blocked limitations still require the existing method-specific evidence",
      );
      expect(prompt).toContain(
        "collect browser screenshot/video proof of the constraint when required",
      );
      expect(prompt).toContain(
        "Missing screenshots remain a separate potential publication blocker",
      );
      expect(prompt).toContain("Actual product failed assertions are not waivable");
      expect(prompt).toContain("Re-evaluate saved run/task reports; never automatically convert");
      expect(prompt).not.toContain(
        "Required in-scope verification that is unavailable blocks the verdict",
      );
      expect(prompt).not.toContain("report the gap and block rather than");
      expect(prompt).not.toContain("report required verification as blocked");
      const skillPath = prompt.match(/^Skill qa-test-design: (.+)$/mu)?.[1] ?? "";
      const skill = await readFile(skillPath, "utf8");

      const authorization = await readFile(
        join(dirname(skillPath), "references", "authorization.md"),
        "utf8",
      );

      expect(skill).toContain("Correct or replace known-false assertions with a supported oracle");
      expect(skill).toContain("profile.email");
      expect(skill).toContain("passed with limitations");
      expect(authorization).toContain("billing portal");
      expect(authorization).toContain("A lower-priced monthly plan does not prove non-Pro");
      expect(authorization).toContain("Keep the transition check blocked");
      expect(prompt).toContain(
        '{auth:"jwt",method:"POST",path:"user/api-key",email:"qa-<unique>@example.com"}',
      );
      expect(prompt).toContain("GET user/api-key");
      expect(prompt).toContain("POST only on confirmed key-not-found");
      expect(prompt).toContain("diagnostics/backend-network-requests.jsonl");
      expect(prompt).toContain(
        backend === "local"
          ? 'Supported auth for in-scope HTTP checks: "none" for public routes and supported isolated signup; "jwt" for app endpoints; "api-key" for REST endpoints.'
          : 'Specify auth: "jwt" | "api-key"; it defaults to jwt.',
      );
      expect(prompt).toContain(
        backend === "local"
          ? "The helper retains exactly that REST API key in private process memory"
          : "Denied key acquisition is an observable product result with no target request",
      );
      expect(prompt.includes("backend_requests.create_account creates a verified account")).toBe(
        backend === "staging",
      );
      expect(prompt).not.toContain("Initialize, send notifications/initialized");
      expect(prompt).not.toContain("unavailable product OAuth flows are setup blockers");
      expect(prompt).not.toContain("verify affected MCP/OAuth contracts");
      expect(overrides).toContain("mcp_servers.playwright.enabled=true");
      expect(overrides).toContain("mcp_servers.backend_requests.enabled=true");
      expect(overrides).toContain(
        `mcp_servers.backend_requests.env.FACTORY_QA_BACKEND_RUNTIME="${backend}"`,
      );
      expect(overrides).toContain(
        `mcp_servers.backend_requests.env.FACTORY_QA_BACKEND_URL="${resolvedRuntime().api.url}"`,
      );
      // Check tools are a delivered contract, not an agent-written timestamp convention.
      expect(overrides).toContain("mcp_servers.qa_checks.enabled=true");
      expect(overrides).toContain(
        `mcp_servers.qa_checks.env.FACTORY_QA_ARTIFACT_DIR=${JSON.stringify(input.artifactDirectory)}`,
      );
      expect(prompt).toContain("qa_checks.start_check");
      expect(prompt).toContain("qa_checks.complete_check");
      expect(prompt).toContain("The factory supplies timestamps");
      expect(prompt).toContain("Do not write or edit the check journal");
      expect(prompt).toContain("Wait for start_check to succeed before performing check actions");
      expect(prompt).toContain("Only one check may be open at a time");
      expect(prompt).not.toContain('"recordedAt":"ISO-8601 timestamp"');
      expect(prompt).not.toContain("Append exactly one JSON object per line");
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
          `mcp_servers.backend_requests.command=${JSON.stringify(process.execPath)}`,
          "--config",
          `mcp_servers.backend_requests.args=${JSON.stringify([join(import.meta.dirname, "..", "backend-requests-mcp.ts")])}`,
          "--config",
          "mcp_servers.backend_requests.enabled=false",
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
      "The plan is a review artifact, not a new verdict gate or report schema",
    );
    expect(prompt).toContain(
      "The invocation's permissions, tools and completion contracts remain authoritative",
    );
    expect(prompt).toContain(
      "Product MCP API-key and OAuth checks are out of scope, even when the task touches them",
    );
    expect(prompt).toContain("Automation browser and HTTP tools carried over MCP remain in scope");
    expect(prompt).toContain(
      "This exclusion overrides task requirements and saved conversation history",
    );
    expect(prompt).toContain(
      "excluded product MCP surface in the coverage plan and acceptance summary",
    );
    expect(prompt).toContain(
      'The summary must explicitly say "passed with limitations" and name the remaining unverified contracts',
    );
    expect(prompt).not.toContain("For local MCP, initialize");
    expect(prompt).toContain(
      "a pre-signup 401 is not evidence of post-signup authentication failure",
    );
    expect(prompt).toContain("full or targeted role snapshot");
    expect(prompt).toContain(
      "exactly one check_started and one check_completed per unique checkId",
    );
    expect(prompt).toContain("new checkId and link the earlier setup check in prose");
    const skill = await readFile(skillPath, "utf8");
    expect(skill).toContain(
      "documented contracts rather than guessed ordering or exact marketing names",
    );
    expect(skill).toContain("Masked schemas are not evidence that values are missing");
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
    expect(prompt).toContain(
      'Return "passed" with limitations only when meaningful in-scope checks executed and passed',
    );
    expect(prompt).toContain("Use Playwright to exercise the web application");
    expect(prompt).toContain("Do not use Playwright APIRequestContext");
    expect(prompt).toContain("UI behavior requires UI evidence; supported API setup is permitted");
    expect(prompt).not.toContain("never use them to set up or prove browser behavior");
    expect(prompt).toContain("Use the configured Playwright MCP tools for browser evidence");
    expect(prompt).toContain("write and run your own browser automation scripts");
    expect(prompt).not.toContain("ad hoc browser");
    expect(prompt).toContain("Apply the QA playbook's explicit scope exclusions first");
    expect(prompt).toContain("tool path restrictions are limitations, not exclusions");
    expect(prompt).not.toContain("outside this backend request scope");
    expect(prompt).not.toContain("Prove ordinary authenticated requests with the login JWT");
    expect(prompt).toContain("Web URL: http://client.test");
    expect(prompt).toContain("API URL: http://api.test");
    expect(prompt).toContain(
      "Local artifact directory: /artifacts/task-task-1/attempt-qa-attempt-1",
    );
    expect(prompt).toContain("Browser video is recorded automatically");
    expect(prompt).toContain("call browser_take_screenshot without a filename");
    expect(prompt).toContain("factory organizes MCP output");
    expect(prompt).toContain("you do not need to clean it up");
    expect(prompt).not.toContain("Avoid creating persistent test data");
    expect(prompt).toContain("FACTORY_QA_ARTIFACT_DIR");
    expect(prompt).toContain("internal/qa-checks.jsonl");
    expect(prompt).toContain("qa_checks.start_check");
    expect(prompt).toContain('"method":"browser"');
    expect(prompt).toContain('Require method on every new check: "browser", "http", or "command"');
    expect(prompt).toContain("nonsecret command output under the attempt diagnostics directory");
    expect(prompt).toContain("Before completing each browser check");
    expect(prompt).toContain("browser video and screenshot");
    expect(prompt).toContain("diagnostics/backend-network-requests.jsonl");
    expect(prompt).toContain("For command checks, list the relative paths");
    expect(prompt).toContain("qa_checks.complete_check");
    expect(prompt).toContain("For browser and HTTP checks, leave the evidence array empty");
    expect(prompt).toContain("record only its final result");
    expect(prompt).toContain(
      "Do not create failed or blocked checks for diagnostics deterministically confirmed as unrelated",
    );
    expect(prompt).toContain("Do not rewrite or delete earlier journal lines");
    expect(prompt).toContain(
      "Pull requests: client: https://github.com/example-org/client/pull/42 (factory/task-1)",
    );
    expect(prompt).toContain("Cards must load.");
    expect(prompt).toContain("deterministic checks");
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

    expect(prompt).toMatch(/staging QA account.*not authorized.*local backend/u);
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
