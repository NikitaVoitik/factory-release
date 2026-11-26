import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, mkdir, writeFile, readFile, realpath, rm, readdir } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as v from "valibot";
import { expect, it, vi } from "vitest";
import { JevSelector } from "./jev-selector.ts";

it("selects only text-capable agents including QA using isolated Codex CLI and strict output", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "jev-test-")));

  try {
    const configs = join(root, "agents");
    const runs = join(root, "runs");
    const capture = join(root, "capture.json");
    const executable = join(root, "codex");
    await mkdir(configs);
    await Promise.all(
      ["qa", "software", "specialist", "reviewer", "skills"].map((name) =>
        mkdir(join(configs, name)),
      ),
    );
    await mkdir(runs);
    await mkdir(join(root, ".codex"));
    await writeFile(
      join(root, ".codex/auth.json"),
      JSON.stringify({ tokens: { access_token: "synthetic-installed-auth-token" } }),
      { mode: 0o600 },
    );
    await writeFile(
      executable,
      `#!${process.execPath}
const fs = require("node:fs");
let prompt = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => prompt += chunk);
process.stdin.on("end", () => {
  const args = process.argv.slice(2);
  console.log("selection-private-stdout");
  console.error("selection-private-stderr");
  console.error("synthetic-installed-auth-token");
  const schema = JSON.parse(fs.readFileSync(args[args.indexOf("--output-schema") + 1], "utf8"));
  fs.writeFileSync(${JSON.stringify(capture)}, JSON.stringify({args, prompt, schema, environment: process.env}));
  fs.writeFileSync(args[args.indexOf("--output-last-message") + 1], fs.readFileSync(${JSON.stringify(join(root, "response"))}));
  process.exit(fs.readFileSync(${JSON.stringify(join(root, "exit"))}, "utf8") === "0" ? 0 : 1);
});
`,
      { mode: 0o700 },
    );

    const codex = {
      executable,
      model: null,
      reasoningEffort: null,
      mcps: { enabled: [], disabled: [] },
      plugins: { enabled: [], disabled: [] },
    };

    await writeFile(
      join(configs, "qa/config.json"),
      JSON.stringify({
        codex,
        workspace: "product-qa",
        invocations: {
          "structured-qa": { input: "qa-task-snapshot", completion: "qa-evidence-report" },
          conversation: { input: "message", completion: "reply" },
        },
      }),
    );

    const specialist = {
      instructions: "Research",
      codex,
      workspace: "scratch",
      invocations: { conversation: { input: "message", completion: "reply" } },
    };

    await writeFile(join(configs, "specialist/config.json"), JSON.stringify(specialist));
    await writeFile(
      join(configs, "software/config.json"),
      JSON.stringify({
        ...specialist,
        workspace: "product-software",
        invocations: {
          "structured-software": { input: "software-task-snapshot", completion: "github-pr" },
        },
      }),
    );
    await writeFile(
      join(configs, "reviewer/config.json"),
      JSON.stringify({
        instructions: "Alternate structured QA",
        codex,
        workspace: "product-qa",
        invocations: {
          "structured-qa": { input: "qa-task-snapshot", completion: "qa-evidence-report" },
        },
      }),
    );
    await writeFile(join(root, "exit"), "0");
    await writeFile(join(root, "response"), '{"agent":"qa"}');

    const selector = new JevSelector({
      agentConfigRoot: configs,
      codex,
      environment: {
        PATH: process.env.PATH,
        HOME: root,
        FACTORY_AGENT_RUN_ROOT: runs,
        SLACK_BOT_TOKEN: "synthetic-private",
        SLACK_APP_TOKEN: "synthetic-private",
        FACTORY_AGENT_ALLOW_ENV: "SLACK_BOT_TOKEN,SLACK_APP_TOKEN",
      },
    });

    expect(await selector.select("Verify the release")).toBe("qa");
    const diagnosticsRoot = join(runs, "invocation-diagnostics");
    const firstBundles = await readdir(diagnosticsRoot);
    expect(firstBundles).toHaveLength(1);

    const publication = await readFile(
      join(diagnosticsRoot, firstBundles[0], "publication.json"),
      "utf8",
    );

    expect(JSON.parse(publication)).toMatchObject({
      status: "disabled",
      summary: { identity: { kind: "selection" }, exitCode: 0 },
    });
    expect(publication).not.toContain("selection-private-stdout");
    expect(publication).not.toContain("selection-private-stderr");
    expect(publication).not.toContain("synthetic-private");
    const firstDirectory = join(diagnosticsRoot, firstBundles[0]);
    expect(await readFile(join(firstDirectory, "stdout.log"), "utf8")).toContain(
      "selection-private-stdout",
    );
    const firstStderr = await readFile(join(firstDirectory, "stderr.log"), "utf8");
    expect(firstStderr).toContain("selection-private-stderr");
    expect(firstStderr).not.toContain("synthetic-installed-auth-token");

    const captured = v.parse(
      v.object({
        prompt: v.string(),
        args: v.array(v.string()),
        environment: v.record(v.string(), v.string()),
        schema: v.object({
          properties: v.object({
            agent: v.strictObject({
              type: v.literal("string"),
              enum: v.array(v.string()),
            }),
          }),
        }),
      }),
      JSON.parse(await readFile(capture, "utf8")),
    );

    expect(captured.prompt).toContain("Verify the release");
    expect(captured.prompt).toContain('"name":"qa","description":"qa"');
    expect(captured.schema.properties.agent.enum).toEqual(["qa", "specialist"]);
    expect(captured.prompt).toContain('"name":"specialist"');
    expect(captured.prompt).toContain(
      "For greetings, small talk or unclear intent, prefer software when eligible",
    );
    expect(captured.prompt).toContain(
      "For testing and verification requests, prefer QA when eligible",
    );
    expect(captured.prompt).not.toContain('"name":"software"');
    expect(captured.prompt).not.toContain('"name":"reviewer"');
    expect(captured.args).toContain("--ephemeral");
    expect(captured.args).toContain("--output-schema");
    expect(captured.environment.SLACK_BOT_TOKEN).toBeUndefined();
    expect(captured.environment.SLACK_APP_TOKEN).toBeUndefined();

    const unavailable = new JevSelector({
      agentConfigRoot: configs,
      codex,
      environment: { PATH: process.env.PATH, HOME: root, FACTORY_AGENT_RUN_ROOT: runs },
      isAvailable: (agent) => agent.name !== "qa",
    });

    await expect(unavailable.select("Verify")).rejects.toThrow(/selection/i);
    // Eligibility is refreshed, not a stale startup snapshot.
    await rm(join(configs, "qa/config.json"));
    await expect(selector.select("Verify")).rejects.toThrow(/selection/i);
    // Text-capable QA remains selectable even without a structured-run backend.
    await writeFile(join(configs, "qa/config.json"), JSON.stringify(specialist));
    expect(await selector.select("Explain QA")).toBe("qa");
    await writeFile(
      join(configs, "qa/config.json"),
      JSON.stringify({
        ...specialist,
        workspace: "product-qa",
        invocations: {
          "structured-qa": { input: "qa-task-snapshot", completion: "qa-evidence-report" },
        },
      }),
    );
    await expect(selector.select("Verify")).rejects.toThrow(/selection/i);
    await rm(join(configs, "qa/config.json"));

    for (const response of [
      "qa",
      '{"agent":"specialist","extra":true}',
      '{"agent":["specialist","qa"]}',
      '{"agent":null}',
      '{"agent":"software"}',
      '{"agent":"reviewer"}',
      "",
    ]) {
      // These cases share the synthetic process response file and must run sequentially.
      // oxlint-disable-next-line eslint/no-await-in-loop
      await writeFile(join(root, "response"), response);
      // oxlint-disable-next-line eslint/no-await-in-loop
      await expect(selector.select("Ambiguous")).rejects.toThrow(/selection/i);
    }

    await writeFile(join(root, "response"), '{"agent":"specialist"}');
    await writeFile(join(root, "exit"), "1");
    const beforeFailure = await readdir(diagnosticsRoot);
    await expect(selector.select("Research")).rejects.toMatchObject({
      message: "Jev Codex invocation failed",
    });

    const failedBundles = (await readdir(diagnosticsRoot)).filter(
      (entry) => !beforeFailure.includes(entry),
    );

    expect(failedBundles).toHaveLength(1);

    const failedPublication = await readFile(
      join(diagnosticsRoot, failedBundles[0], "publication.json"),
      "utf8",
    );

    expect(JSON.parse(failedPublication)).toMatchObject({
      status: "disabled",
      summary: { identity: { kind: "selection" }, exitCode: 1 },
    });
    expect(failedPublication).not.toContain("selection-private-stderr");
    await expect(selector.select(" ")).rejects.toThrow(/blank/i);

    const unavailableRoot = join(root, "runs-with-unavailable-diagnostics");
    await mkdir(unavailableRoot);
    await writeFile(join(unavailableRoot, "invocation-diagnostics"), "not a directory");
    await writeFile(join(root, "response"), '{"agent":"specialist"}');
    await writeFile(join(root, "exit"), "0");

    const withoutDiagnostics = new JevSelector({
      agentConfigRoot: configs,
      codex,
      environment: {
        PATH: process.env.PATH,
        HOME: root,
        FACTORY_AGENT_RUN_ROOT: unavailableRoot,
      },
    });

    await expect(withoutDiagnostics.select("Research")).resolves.toBe("specialist");
    expect(await readdir(runs)).toEqual(["invocation-diagnostics"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

function chatgptLogin(exp: number): string {
  const claims = {
    exp,
    "https://api.openai.com/auth": { chatgpt_account_id: "account-a", user_id: "user-a" },
  };

  return JSON.stringify({
    auth_mode: "chatgpt",
    tokens: {
      access_token: `e30.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.test-only`,
      refresh_token: `test-only-refresh-${randomUUID()}`,
      account_id: "account-a",
    },
  });
}

// Escaped defect, 2026-11-26: a QA worker renewed the shared login and wrote it
// back to S3, rotating the refresh token. Jev then ran Codex on the coordinator's
// expired local copy, whose refresh token was already used, and every new Slack
// thread blocked. Selection must start from the newer shared login.
it("selects with the newer shared Codex login when the local copy is superseded", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "jev-login-test-")));
  const account = "123456789012";
  const now = Math.floor(Date.now() / 1000);
  const shared = chatgptLogin(now + 10 * 86_400);

  const server = createServer((request, response) => {
    if (
      request.method === "GET" &&
      request.url?.split("?")[0] === `/factory-credentials-${account}-us-east-2/codex/auth.json`
    ) {
      response
        .writeHead(200, { ETag: `"${createHash("md5").update(shared).digest("hex")}"` })
        .end(shared);
    } else {
      response
        .writeHead(403, { "Content-Type": "application/xml" })
        .end("<Error><Code>AccessDenied</Code><Message>Denied</Message></Error>");
    }
  });

  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();

    // Node's address() contract returns a string for pipe sockets, but this test binds TCP.
    // eslint-disable-next-line anti-slop/no-runtime-typeof
    if (!address || typeof address === "string") {
      throw new Error("Missing HTTP address");
    }

    // The AWS SDK's own endpoint/credential configuration, as on the coordinator.
    vi.stubEnv("AWS_ENDPOINT_URL_S3", `http://127.0.0.1:${address.port}`);
    vi.stubEnv("AWS_ACCESS_KEY_ID", "test-only");
    vi.stubEnv("AWS_SECRET_ACCESS_KEY", "test-only");
    vi.stubEnv("AWS_SESSION_TOKEN", "");
    vi.stubEnv("AWS_PROFILE", "");

    await mkdir(join(root, ".codex"));
    await writeFile(join(root, ".codex/auth.json"), chatgptLogin(now - 86_400), { mode: 0o600 });
    await writeFile(join(root, "shared.json"), shared);
    const executable = join(root, "codex");
    await writeFile(
      executable,
      `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
process.stdin.resume();
process.stdin.on("end", () => {
  const args = process.argv.slice(2);
  const auth = fs.readFileSync(path.join(process.env.CODEX_HOME, "auth.json"), "utf8");

  if (auth !== fs.readFileSync(${JSON.stringify(join(root, "shared.json"))}, "utf8")) {
    console.error("Failed to refresh token: your refresh token was already used.");
    process.exit(1);
  }

  fs.writeFileSync(args[args.indexOf("--output-last-message") + 1], '{"agent":"qa"}');
});
`,
      { mode: 0o700 },
    );

    const selector = new JevSelector({
      agents: [
        { name: "qa", description: "Testing and verification" },
        { name: "software", description: "Implementation" },
      ],
      codex: { executable, mcps: { enabled: [], disabled: [] } },
      environment: {
        PATH: process.env.PATH,
        HOME: root,
        AWS_REGION: "us-east-2",
        FACTORY_CREDENTIALS_ACCOUNT_ID: account,
        FACTORY_AGENT_RUN_ROOT: join(root, "runs"),
      },
    });

    await expect(selector.select("QA ECM-3285 on staging")).resolves.toBe("qa");
    expect(await readFile(join(root, ".codex/auth.json"), "utf8")).toBe(shared);
  } finally {
    vi.unstubAllEnvs();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});
