import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { pathToFileURL } from "node:url";
import { expect, test } from "vitest";
import * as v from "valibot";
import { NotionApiTaskSource } from "../notion/notion-task-source.ts";
import { openFactoryDatabase } from "../persistence/database.ts";
import { TaskStore } from "../persistence/task-store.ts";
import { digestAttemptCredential } from "../attempt-credential.ts";
import { WORKER_LAUNCH_REQUEST_SCHEMA } from "../dispatcher/local-software-process-launcher.ts";
import { parseAgentConfigSnapshot } from "./agent-config.ts";
import { parseQaArtifactManifest } from "./qa-artifacts.ts";
import { QA_SESSION_RESULT_SCHEMA, type QaSessionWork } from "./qa-session-work.ts";

const CONVERSATION = "22222222-2222-4222-8222-222222222222";

const THREAD = "11111111-1111-4111-8111-111111111111";

const PRIVATE = "SYNTHETIC_PRIVATE_REGISTRY_TOKEN";

const INVOCATION_TOKEN = "SYNTHETIC_INSTALLED_INVOCATION_TOKEN";

type RegistryFixture =
  | string
  | Record<string, never>
  | { name: string; enabled?: boolean; transport?: { url: string } }[];

const INVOCATION_OUTPUT = v.object({
  error: v.optional(v.string()),
  result: v.optional(QA_SESSION_RESULT_SCHEMA),
});

const INVOCATION_TRACE = v.object({
  args: v.array(v.string()),
  home: v.string(),
  privateHome: v.string(),
  cwd: v.string(),
  npmCache: v.optional(v.string()),
  xdgCache: v.optional(v.string()),
  nodeGypCache: v.optional(v.string()),
});

async function fixture(registry: RegistryFixture, failure = false, review = false) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "qa-session-startup-")));
  const sourceHome = join(root, "installed-codex");
  const bin = join(root, "bin");
  await mkdir(sourceHome);
  await mkdir(bin);
  await writeFile(join(sourceHome, "config.toml"), JSON.stringify({ registry, failure, review }));
  await writeFile(
    join(sourceHome, "auth.json"),
    JSON.stringify({ tokens: { access_token: INVOCATION_TOKEN } }),
    { mode: 0o600 },
  );
  const executable = join(bin, "codex");
  await writeFile(
    executable,
    `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const cp = require("node:child_process");
const args = process.argv.slice(2);
const home = process.env.CODEX_HOME;
const config = JSON.parse(fs.readFileSync(path.join(home, "config.toml"), "utf8"));
const directory = path.dirname(path.dirname(home));
fs.appendFileSync(path.join(directory, "trace.jsonl"), JSON.stringify({args, home, privateHome: process.env.HOME, cwd: process.cwd(), npmCache: process.env.npm_config_cache, xdgCache: process.env.XDG_CACHE_HOME, nodeGypCache: process.env.npm_config_devdir}) + "\\n");
if (args[0] === "mcp" && args[1] === "list" && args[2] === "--json") {
  const child = cp.spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {stdio: "ignore"});
  fs.writeFileSync(path.join(directory, "descendant.pid"), String(child.pid));
  child.unref();
  process.stderr.write("${PRIVATE}");
  if (config.failure) process.exit(4);
  process.stdout.write(typeof config.registry === "string" ? config.registry : JSON.stringify(config.registry));
  process.exit(0);
}
if (args[0] !== "exec") process.exit(5);
fs.writeFileSync(path.join(directory, "last-prompt.txt"), fs.readFileSync(0, "utf8"));
const images = args.filter(arg => arg.startsWith("--image=")).map(arg => arg.slice("--image=".length));
if (images.length) fs.writeFileSync(path.join(directory, "images-seen.json"), JSON.stringify(images.map(image => ({path: image, mode: (fs.statSync(image).mode & 0o777).toString(8), data: fs.readFileSync(image).toString("base64")}))));
// Review mode: QA records a passed and a blocked check, an ephemeral reviewer
// challenges the blocked one, and the resumed QA thread retries it.
if (config.review) {
  const out = args[args.indexOf("--output-last-message") + 1];
  // Like the native CLI: disabling a server the config does not define is invalid.
  // A server is defined by the base config or by a command override in the same call.
  const known = [...config.registry.map(entry => entry.name), ...args.filter(arg => /^mcp_servers\\.[^.]+\\.command=/.test(arg)).map(arg => arg.split(".")[1])];
  if (args.some(arg => /^mcp_servers\\..+\\.enabled=false$/.test(arg) && !known.some(name => arg === "mcp_servers." + name + ".enabled=false"))) {
    process.stderr.write("Error loading config.toml: invalid transport");
    process.exit(12);
  }
  if (args.includes("--ephemeral")) {
    fs.writeFileSync(path.join(directory, "review-args.json"), JSON.stringify(args));
    fs.writeFileSync(out, JSON.stringify({reviews: [{checkId: "2", decision: "challenge", coversMainChange: true, reason: "The app's frames can be replayed.", route: "Replay an editor frame from the viewer."}]}));
    process.exit(0);
  }
  const artifactArg = args.find(arg => arg.startsWith("mcp_servers.qa_checks.env.FACTORY_QA_ARTIFACT_DIR="));
  const journal = path.join(JSON.parse(artifactArg.slice(artifactArg.indexOf("=") + 1)), "internal", "qa-checks.jsonl");
  const session = path.join(home, "sessions", "2026", "09", "27", "rollout-2026-09-27T12-00-00-${THREAD}.jsonl");
  fs.mkdirSync(path.dirname(session), {recursive: true});
  fs.mkdirSync(path.dirname(journal), {recursive: true});
  if (!fs.existsSync(session)) fs.writeFileSync(session, JSON.stringify({type: "session_meta", payload: {id: "${THREAD}"}}) + "\\n");
  fs.appendFileSync(session, JSON.stringify({type: "event_msg", payload: {type: "synthetic_turn"}}) + "\\n");
  const check = (checkId, status, extra) => JSON.stringify({event: "check_recorded", checkId, startedAt: "2026-09-27T12:00:00.000Z", recordedAt: "2026-09-27T12:01:00.000Z", name: checkId === "1" ? "Board loads" : "Viewer cannot write", expected: "It works.", status, observed: "Observed " + status + ".", evidence: [], ...extra}) + "\\n";
  if (args[1] === "resume") {
    fs.appendFileSync(journal, check("3", "passed", {retryOf: "2"}));
    fs.writeFileSync(out, JSON.stringify({outcome: "passed", summary: "Viewer writes are dropped."}));
  } else {
    fs.writeFileSync(journal, check("1", "passed") + check("2", "blocked"));
    fs.writeFileSync(out, JSON.stringify({outcome: "passed", summary: "Viewer writes untested."}));
  }
  process.stdin.resume();
  process.exit(0);
}
// Structured QA reaches the real CLI transport, then fails without a model turn.
if (args.includes("mcp_servers.playwright.enabled=true")) {
  const gitProof = cp.spawnSync("/usr/bin/git", ["credential", "fill"], {input: "protocol=https\\nhost=github.com\\n\\n", encoding: "utf8", env: process.env});
  fs.writeFileSync(path.join(directory, "git-credential-status.json"), JSON.stringify({authenticated: gitProof.status === 0 && gitProof.stdout.includes("password=SYNTHETIC_GIT_TEST_ONLY"), githubHome: process.env.GH_CONFIG_DIR}));
  if (process.env.npm_config_cache && process.env.XDG_CACHE_HOME && process.env.npm_config_devdir) {
    const probe = cp.spawnSync(process.execPath, ["-e", 'const fs = require("node:fs"); const path = require("node:path"); for (const key of ["npm_config_cache", "XDG_CACHE_HOME", "npm_config_devdir"]) fs.writeFileSync(path.join(process.env[key], "native-cache-probe"), "CACHE_WRITABLE");'], { env: process.env });
    if (probe.status !== 0) process.exit(9);
  }
  const token = JSON.parse(fs.readFileSync(path.join(home, "auth.json"), "utf8")).tokens.access_token;
  process.stderr.write("synthetic structured invocation failure " + token + "\\n");
  process.exit(8);
}
const names = config.registry.map(entry => entry.name);
const disabled = args.filter(arg => /^mcp_servers\\..+\\.enabled=false$/.test(arg));
if (disabled.length !== names.length || disabled.some(arg => !names.some(name => arg === "mcp_servers." + name + ".enabled=false"))) process.exit(6);
if (fs.existsSync(path.join(home, "sessions")) && args[1] !== "resume") process.exit(7);
const session = path.join(home, "sessions", "2026", "09", "27", "rollout-2026-09-27T12-00-00-${THREAD}.jsonl");
fs.mkdirSync(path.dirname(session), {recursive: true});
if (!fs.existsSync(session)) fs.writeFileSync(session, JSON.stringify({type: "session_meta", payload: {id: "${THREAD}"}}) + "\\n");
fs.appendFileSync(session, JSON.stringify({type: "event_msg", payload: {type: "synthetic_turn"}}) + "\\n");
fs.writeFileSync(args[args.indexOf("--output-last-message") + 1], "CONVERSATION_OK");
process.stdin.resume();
`,
  );
  await chmod(executable, 0o700);
  // Prepare synthetic repository directories without contacting any remote.
  await writeFile(
    join(bin, "git"),
    `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
if (args[0] === "clone") {
  fs.mkdirSync(path.join(args[args.length - 1], ".git"), {recursive: true});
} else if (args[2] === "config") {
  process.stdout.write("https://github.com/example-org/" + path.basename(args[1]) + ".git\\n");
} else if (!["reset", "clean", "fetch", "checkout"].includes(args[2])) {
  process.exit(1);
}
`,
  );
  await chmod(join(bin, "git"), 0o700);
  const githubHome = join(root, "github");
  await mkdir(githubHome, { mode: 0o700 });
  const credentialHelper = join(bin, "github-credential");
  await writeFile(
    credentialHelper,
    `#!${process.execPath}\nif (process.env.GH_CONFIG_DIR !== ${JSON.stringify(githubHome)}) process.exit(2);\nprocess.stdout.write("username=synthetic\\npassword=SYNTHETIC_GIT_TEST_ONLY\\n");\n`,
  );
  await chmod(credentialHelper, 0o700);
  const objects = new Map<string, Buffer>();
  const callbacks: unknown[] = [];
  let guidance: string | undefined;

  const server = createServer((request, response) => {
    void (async () => {
      const path = new URL(request.url ?? "/", "http://localhost").pathname;

      if (request.url?.startsWith("/result/")) {
        callbacks.push(JSON.parse(await text(request)));
        response.writeHead(200).end();
      } else if (request.url?.includes("?publicAccessBlock")) {
        response.end(
          "<PublicAccessBlockConfiguration><BlockPublicAcls>true</BlockPublicAcls><IgnorePublicAcls>true</IgnorePublicAcls><BlockPublicPolicy>true</BlockPublicPolicy><RestrictPublicBuckets>true</RestrictPublicBuckets></PublicAccessBlockConfiguration>",
        );
      } else if (request.url?.includes("?encryption")) {
        response.end(
          "<ServerSideEncryptionConfiguration><Rule><ApplyServerSideEncryptionByDefault><SSEAlgorithm>AES256</SSEAlgorithm></ApplyServerSideEncryptionByDefault></Rule></ServerSideEncryptionConfiguration>",
        );
      } else if (request.method === "PUT") {
        objects.set(path, Buffer.from(await text(request)));
        response.writeHead(200, { etag: '"synthetic"' }).end();
      } else if (path === "/synthetic-guidance/guidance/current.json" && guidance) {
        response.writeHead(200).end(guidance);
      } else if (objects.has(path)) {
        response.writeHead(200).end(objects.get(path));
      } else {
        response.writeHead(404).end();
      }
    })().catch(() => response.destroy());
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();

  if (!address || !(address instanceof Object)) {
    throw new Error("Expected local provider");
  }

  const endpoint = `http://127.0.0.1:${address.port}`;

  const config = {
    instructions: "Synthetic startup boundary only.",
    workspace: "product-qa",
    codex: {
      executable,
      model: null,
      reasoningEffort: null,
      mcps: { enabled: ["playwright", "agentmail"], disabled: [] },
      plugins: { enabled: [], disabled: [] },
    },
    invocations: {
      conversation: { input: "message", completion: "reply" },
      "structured-qa": { input: "qa-task-snapshot", completion: "qa-evidence-report" },
    },
  };

  const work: Extract<QaSessionWork, { kind: "conversation" }> = {
    leaseId: "33333333-3333-4333-8333-333333333333",
    conversationId: CONVERSATION,
    configSnapshot: JSON.stringify(config),
    threadId: null,
    version: 0,
    snapshot: null,
    bucket: "synthetic-bucket",
    region: "us-east-1",
    kind: "conversation",
    message: "Clarify scope only.",
  };

  const sessionDirectory = join(root, "runs", "qa-sessions", CONVERSATION);
  const invocation = join(root, "invoke.mjs");
  await writeFile(
    invocation,
    `import {text} from "node:stream/consumers";
import {executeQaSessionWork} from ${JSON.stringify(pathToFileURL(join(process.cwd(), "src/worker/qa-session-executor.ts")).href)};
try {
  console.log(JSON.stringify({result: await executeQaSessionWork(JSON.parse(await text(process.stdin)))}));
} catch (error) {
  console.log(JSON.stringify({error: error.message}));
  process.exitCode = 1;
}`,
  );

  return {
    root,
    endpoint,
    work,
    objects,
    callbacks,
    sessionDirectory,
    setGuidance(files: Record<string, string>) {
      guidance = JSON.stringify({ files });
    },
    async run(payload: QaSessionWork = work, extra: NodeJS.ProcessEnv = {}) {
      const child = spawn(process.execPath, [invocation], {
        detached: true,
        cwd: root,
        env: {
          PATH: `${bin}:${process.env.PATH}`,
          HOME: root,
          CODEX_HOME: sourceHome,
          GH_CONFIG_DIR: githubHome,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_TERMINAL_PROMPT: "0",
          GIT_CONFIG_COUNT: "2",
          GIT_CONFIG_KEY_0: "credential.helper",
          GIT_CONFIG_VALUE_0: "",
          GIT_CONFIG_KEY_1: "credential.https://github.com.helper",
          GIT_CONFIG_VALUE_1: credentialHelper,
          FACTORY_AGENT_RUN_ROOT: join(root, "runs"),
          FACTORY_QA_PROCESS_GROUP_LEADER: "1",
          FACTORY_QA_WORKSPACE_ROOT: join(root, "workspaces"),
          FACTORY_QA_ARTIFACT_ROOT: join(root, "worker-artifacts"),
          FACTORY_QA_EVIDENCE_MODE: "s3",
          FACTORY_QA_STAGING_WEB_URL: endpoint,
          FACTORY_QA_STAGING_API_URL: endpoint,
          AWS_ACCESS_KEY_ID: "OFFLINE_STORAGE_ACCESS_20261006",
          AWS_SECRET_ACCESS_KEY: "OFFLINE_STORAGE_SECRET_20261006",
          AWS_REGION: "us-east-1",
          AWS_ENDPOINT_URL_S3: endpoint,
          AWS_EC2_METADATA_DISABLED: "true",
          ...extra,
        },
        stdio: ["pipe", "pipe", "pipe"],
      });

      const completed = new Promise<number | null>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", resolve);
      });

      const output = text(child.stdout);
      const diagnostics = text(child.stderr);
      child.stdin.end(JSON.stringify(payload));

      return {
        code: await completed,
        output: v.parse(INVOCATION_OUTPUT, JSON.parse(await output)),
        diagnostics: await diagnostics,
      };
    },
    async trace() {
      return (await readFile(join(sessionDirectory, "trace.jsonl"), "utf8"))
        .trim()
        .split("\n")
        .map((line) => v.parse(INVOCATION_TRACE, JSON.parse(line)));
    },
    async cleanup() {
      // Also clean up a descendant left by the pre-fix negative control.
      try {
        process.kill(
          Number(await readFile(join(sessionDirectory, "descendant.pid"), "utf8")),
          "SIGKILL",
        );
      } catch (error) {
        if (!(
          error instanceof Error &&
          "code" in error &&
          ["ENOENT", "ESRCH"].includes(String(error.code))
        )) {
          throw error;
        }
      }

      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      await rm(root, { recursive: true, force: true });
    },
  };
}

test("native QA start and resume refresh current S3 guidance without changing the saved config", async () => {
  const f = await fixture([]);

  const environment = {
    FACTORY_GUIDANCE_S3_BUCKET: "synthetic-guidance",
    FACTORY_GUIDANCE_S3_REGION: "us-east-1",
  };

  const files = {
    "shared.md": "QA_SHARED_FIRST",
    "qa/playbook.md": "QA_ROLE_FIRST",
    "software/playbook.md": "SOFTWARE_UNRELATED",
    "qa/skills/design/SKILL.md":
      '---\nname: design\ndescription: "Investigate scope."\n---\nQA_SKILL_FIRST',
  };

  try {
    f.setGuidance(files);
    const first = await f.run(f.work, environment);
    expect(first.code).toBe(0);
    const firstPrompt = await readFile(join(f.sessionDirectory, "last-prompt.txt"), "utf8");
    expect(firstPrompt).toContain("QA_SHARED_FIRST");
    expect(firstPrompt).toContain("QA_ROLE_FIRST");
    expect(firstPrompt).not.toContain("Synthetic startup boundary only.");
    const firstPath = firstPrompt.match(/^Skill design: (.+)$/mu)?.[1] ?? "";
    expect(await readFile(firstPath, "utf8")).toContain("QA_SKILL_FIRST");
    const checkpoint = first.output.result;

    if (!checkpoint) {
      throw new Error("Expected first checkpoint");
    }

    files["shared.md"] = "QA_SHARED_SECOND";
    files["qa/playbook.md"] = "QA_ROLE_SECOND";
    files["qa/skills/design/SKILL.md"] =
      '---\nname: design\ndescription: "Reconsider scope."\n---\nQA_SKILL_SECOND';
    f.setGuidance(files);

    const resumed = await f.run(
      {
        ...f.work,
        version: 1,
        threadId: checkpoint.threadId,
        snapshot: checkpoint.snapshot,
        message: "Continue with updated guidance.",
      },
      environment,
    );

    expect(resumed.code).toBe(0);
    const resumedPrompt = await readFile(join(f.sessionDirectory, "last-prompt.txt"), "utf8");
    expect(resumedPrompt).toContain("QA_SHARED_SECOND");
    expect(resumedPrompt).toContain("QA_ROLE_SECOND");
    expect(resumedPrompt).not.toContain("QA_ROLE_FIRST");
    const secondPath = resumedPrompt.match(/^Skill design: (.+)$/mu)?.[1] ?? "";
    expect(await readFile(secondPath, "utf8")).toContain("QA_SKILL_SECOND");
    expect((await f.trace()).filter((entry) => entry.args[0] === "exec")[1]?.args[1]).toBe(
      "resume",
    );
    expect(parseAgentConfigSnapshot("qa", f.work.configSnapshot).instructions).toBe(
      "Synthetic startup boundary only.",
    );
  } finally {
    await f.cleanup();
  }
}, 30_000);

// Failures: images miss Codex, reach it as other bytes or shared files, survive
// the turn on the worker, or an unverified payload is accepted.
test("conversation images reach Codex as private files that are removed after the turn", async () => {
  const f = await fixture([]);
  const png = Buffer.concat([Buffer.from("\x89PNG\r\n\x1a\n", "latin1"), Buffer.from("qa")]);

  try {
    const completed = await f.run({
      ...f.work,
      images: [{ name: "screen.png", data: png.toString("base64") }],
    });

    expect(completed).toMatchObject({ code: 0, output: { result: { reply: "CONVERSATION_OK" } } });

    const seen = v.parse(
      v.array(v.object({ path: v.string(), mode: v.string(), data: v.string() })),
      JSON.parse(await readFile(join(f.sessionDirectory, "images-seen.json"), "utf8")),
    );

    expect(seen.map(({ mode, data }) => ({ mode, data }))).toEqual([
      { mode: "600", data: png.toString("base64") },
    ]);
    await expect(readFile(seen[0]?.path ?? "")).rejects.toThrow("ENOENT");

    const invalid = await f.run({
      ...f.work,
      images: [{ name: "fake.png", data: Buffer.from("text").toString("base64") }],
    });

    expect(invalid.code).not.toBe(0);
    expect(invalid.output.error).toContain("QA conversation images must be supported images");
  } finally {
    await f.cleanup();
  }
});

test.each([
  { registry: [] },
  { registry: [{ name: "agentmail", enabled: true, transport: { url: PRIVATE } }] },
  {
    registry: [
      { name: "custom_server-2", enabled: false },
      { name: "another", enabled: true },
    ],
  },
])("conversation disables only the actual loaded servers: %j", async ({ registry }) => {
  const f = await fixture(registry);

  try {
    const completed = await f.run();
    expect(completed).toMatchObject({ code: 0, output: { result: { reply: "CONVERSATION_OK" } } });
    const trace = await f.trace();
    expect(trace).toHaveLength(2);
    expect(trace[0].args).toEqual(["mcp", "list", "--json"]);
    expect(trace[1].args[0]).toBe("exec");
    expect(trace[1].args).toContain("sandbox_workspace_write.network_access=false");
    expect(trace[0].cwd).toBe(trace[1].cwd);
    expect(trace[0].privateHome).toBe(trace[1].privateHome);
    expect(trace[0].home).toBe(join(f.sessionDirectory, "home", ".codex"));
    expect([...f.objects.keys()].filter((key) => key.includes("/sessions/"))).toHaveLength(1);
    const pid = Number(await readFile(join(f.sessionDirectory, "descendant.pid"), "utf8"));
    expect(() => process.kill(pid, 0)).toThrow(/ESRCH/u);
    expect(JSON.stringify(completed)).not.toContain(PRIVATE);
  } finally {
    await f.cleanup();
  }
});

test.each([
  { registry: PRIVATE, failure: false },
  { registry: [{ name: `bad.${PRIVATE}` }], failure: false },
  { registry: {}, failure: false },
  { registry: [{ name: "agentmail" }], failure: true },
])(
  "registry read fails closed without a turn, rollout or private diagnostic: %j",
  async ({ registry, failure }) => {
    const f = await fixture(registry, failure);

    try {
      const completed = await f.run();
      expect(completed.code).toBe(1);
      expect(completed.output.error).toMatch(/registry|command read/iu);
      expect(JSON.stringify(completed)).not.toContain(PRIVATE);
      expect((await f.trace()).map((entry) => entry.args)).toEqual([["mcp", "list", "--json"]]);
      expect(f.objects.size).toBe(0);
      await expect(
        readFile(join(f.sessionDirectory, "home", ".codex", "sessions")),
      ).rejects.toMatchObject({ code: "ENOENT" });
      const pid = Number(await readFile(join(f.sessionDirectory, "descendant.pid"), "utf8"));
      expect(() => process.kill(pid, 0)).toThrow(/ESRCH/u);
    } finally {
      await f.cleanup();
    }
  },
);

test.each(["explicit", "home-fallback"])(
  "structured QA receives Notion context and captures failure with %s credentials",
  async (credentialSource) => {
    const f = await fixture([]);
    const database = openFactoryDatabase(":memory:");
    const store = new TaskStore(database);
    const environment: NodeJS.ProcessEnv = {};
    let conversation = f.work;

    try {
      if (credentialSource === "home-fallback") {
        await mkdir(join(f.root, ".codex"), { mode: 0o700 });
        await writeFile(
          join(f.root, ".codex", "auth.json"),
          JSON.stringify({ tokens: { access_token: INVOCATION_TOKEN } }),
          { mode: 0o600 },
        );
        await writeFile(
          join(f.root, ".codex", "config.toml"),
          JSON.stringify({ registry: [], failure: false }),
        );
        environment.CODEX_HOME = undefined;
        const previous = await f.run(f.work, environment);

        if (previous.code !== 0 || !previous.output.result) {
          throw new Error("Expected saved conversation before structured QA");
        }

        conversation = {
          ...f.work,
          version: 1,
          threadId: previous.output.result.threadId,
          snapshot: previous.output.result.snapshot,
        };
      }

      const source = new NotionApiTaskSource("synthetic-token", async (input) => {
        const url = new URL(new Request(input).url);

        if (url.pathname.startsWith("/v1/pages/")) {
          return Response.json({
            id: CONVERSATION,
            properties: {
              "Task ID": { type: "unique_id", unique_id: { prefix: "ECM", number: 42 } },
              Task: { type: "title", title: [{ plain_text: "Synthetic startup" }] },
              Summary: { type: "rich_text", rich_text: [] },
              Complexity: { type: "select", select: { name: "S" } },
              "Type of task ": { type: "multi_select", multi_select: [] },
              "GitHub Pull Requests": { type: "relation", relation: [] },
            },
          });
        }

        return Response.json({
          results:
            url.pathname === "/v1/comments"
              ? [
                  {
                    id: "synthetic-owner-comment",
                    discussion_id: "synthetic-discussion",
                    created_time: "2026-05-01T10:00:00Z",
                    last_edited_time: "2026-05-01T11:00:00Z",
                    created_by: { id: "synthetic-owner" },
                    display_name: { resolved_name: "Synthetic owner" },
                    rich_text: [
                      { plain_text: "Skip downgrade checks; verify Pro and Agency access." },
                    ],
                  },
                ]
              : [],
          has_more: false,
          next_cursor: null,
        });
      });

      const input = await source.fetchTask(
        `https://www.notion.so/${CONVERSATION.replaceAll("-", "")}`,
      );

      const admission = store.acceptNotionTrigger(input, "Prepped", "2026-05-01T12:00:00Z");

      if (admission.outcome !== "accepted") {
        throw new Error("Expected Notion QA task admission");
      }

      const admitted = admission.task;

      const request = store.reserveNextWorkOrder(
        "attempt/startup",
        digestAttemptCredential("synthetic"),
      );

      if (!request) {
        throw new Error("Expected QA request");
      }

      const { message: _message, ...common } = conversation;

      const completed = await f.run(
        {
          ...common,
          kind: "structured-qa",
          input: {
            request: v.parse(WORKER_LAUNCH_REQUEST_SCHEMA, request),
            authorization: { bearerToken: "synthetic" },
            runtimeSelection: { client: "staging", backend: "staging" },
            resultUrls: {
              passed: `${f.endpoint}/result/passed`,
              failed: `${f.endpoint}/result/failed`,
              blocked: `${f.endpoint}/result/blocked`,
            },
          },
        },
        environment,
      );

      const deliveredPrompt = await readFile(join(f.sessionDirectory, "last-prompt.txt"), "utf8");
      expect(deliveredPrompt).toContain("synthetic-owner-comment");
      expect(deliveredPrompt).toContain("Skip downgrade checks; verify Pro and Agency access.");
      expect(deliveredPrompt).toContain("Synthetic owner");
      expect(deliveredPrompt).toContain("2026-05-01T11:00:00Z");
      expect(request.task.description).toBe(input.description);

      // The synthetic CLI refuses a model turn and no evidence bucket is configured:
      // execution must finalize locally and deliver an unavailable-evidence block,
      // not execute a model, contact GitHub, or pretend publication succeeded.
      expect(completed.output.error).toBe("QA evidence upload failed (unexpected_error).");
      expect(f.callbacks).toHaveLength(1);
      expect(f.callbacks[0]).toMatchObject({
        outcome: "blocked",
        evidencePackage: { status: "unavailable" },
      });

      const manifest = parseQaArtifactManifest(
        await readFile(
          join(
            f.root,
            "worker-artifacts",
            `task-${encodeURIComponent(admitted.id)}`,
            "attempt-attempt%2Fstartup",
            "manifest.json",
          ),
          "utf8",
        ),
      );

      expect(manifest).toMatchObject({ taskId: admitted.id, attemptId: "attempt/startup" });

      const invocationSummary = await readFile(
        join(
          f.root,
          "worker-artifacts",
          `task-${encodeURIComponent(admitted.id)}`,
          "attempt-attempt%2Fstartup",
          "diagnostics",
          "invocation-summary.json",
        ),
        "utf8",
      );

      const safeSummary: unknown = JSON.parse(invocationSummary);

      expect(safeSummary).toMatchObject({
        status: "uploaded",
        summary: {
          exitCode: 8,
          finalReply: "missing",
          identity: { kind: "qa", taskId: admitted.id, attemptId: "attempt/startup" },
          diagnosticStatus: "complete",
        },
      });
      expect(invocationSummary).not.toContain("synthetic structured invocation failure");
      expect(invocationSummary).not.toContain(INVOCATION_TOKEN);

      const reference = v.parse(
        v.object({
          reference: v.object({
            storage: v.literal("agent-session"),
            key: v.string(),
            sha256: v.string(),
          }),
        }),
        safeSummary,
      ).reference;

      const privateObject = f.objects.get(`/${f.work.bucket}/${reference.key}`);

      if (!privateObject) {
        throw new Error("Private invocation object was not uploaded");
      }

      expect(createHash("sha256").update(privateObject).digest("hex")).toBe(reference.sha256);
      expect(privateObject.toString()).toContain("synthetic structured invocation failure");
      expect(privateObject.toString()).not.toContain(INVOCATION_TOKEN);
      expect(manifest.artifacts.some((artifact) => artifact.path.endsWith("stdout.log"))).toBe(
        false,
      );
      expect(manifest.artifacts.some((artifact) => artifact.path.endsWith("stderr.log"))).toBe(
        false,
      );
      expect(
        manifest.artifacts.some(
          (artifact) => artifact.path === "diagnostics/invocation-summary.json",
        ),
      ).toBe(true);
      const trace = await f.trace();
      expect(trace).toHaveLength(credentialSource === "home-fallback" ? 3 : 1);
      const invocation = trace.at(-1);

      if (!invocation) {
        throw new Error("Expected structured CLI invocation");
      }

      expect(invocation.args[0]).toBe("exec");
      expect(invocation.args.includes("resume")).toBe(credentialSource === "home-fallback");
      expect(invocation.args).toContain("sandbox_workspace_write.network_access=true");
      expect(invocation.args).toContain('sandbox_mode="workspace-write"');
      expect(invocation.args).toContain('approval_policy="never"');
      const workspace = join(f.root, "workspaces", CONVERSATION);

      const artifacts = join(
        f.root,
        "worker-artifacts",
        `task-${encodeURIComponent(admitted.id)}`,
        "attempt-attempt%2Fstartup",
      );

      expect(invocation.cwd).toBe(workspace);
      // Real Git must invoke the installed helper inside the native agent child;
      // a working supervisor fetch does not prove shell children can fetch PRs.
      expect(
        JSON.parse(await readFile(join(f.sessionDirectory, "git-credential-status.json"), "utf8")),
      ).toEqual({
        authenticated: true,
        githubHome: join(f.root, "github"),
      });
      expect(invocation.args).toContain(
        `shell_environment_policy.set.GIT_CONFIG_VALUE_0=${JSON.stringify("")}`,
      );
      expect(invocation.args).toContain(
        `shell_environment_policy.set.GH_CONFIG_DIR=${JSON.stringify(join(f.root, "github"))}`,
      );
      expect(invocation.args).toContain(
        `sandbox_workspace_write.writable_roots=${JSON.stringify([workspace, artifacts])}`,
      );
      // Regression: package lifecycle children must receive existing writable caches
      // without granting writes to HOME/CODEX_HOME or changing the sandbox roots.

      const caches = {
        npm_config_cache: join(workspace, ".factory-cache", "npm"),
        XDG_CACHE_HOME: join(workspace, ".factory-cache", "xdg"),
        npm_config_devdir: join(workspace, ".factory-cache", "node-gyp"),
      };

      expect(invocation).toMatchObject({
        npmCache: caches.npm_config_cache,
        xdgCache: caches.XDG_CACHE_HOME,
        nodeGypCache: caches.npm_config_devdir,
      });

      for (const [key, path] of Object.entries(caches)) {
        expect(invocation.args).toContain(
          `shell_environment_policy.set.${key}=${JSON.stringify(path)}`,
        );
        // eslint-disable-next-line no-await-in-loop -- Validate the actual lifecycle child's durable write before fixture cleanup.
        expect(await readFile(join(path, "native-cache-probe"), "utf8")).toBe("CACHE_WRITABLE");
        // eslint-disable-next-line no-await-in-loop -- Check privacy on each separate cache directory.
        expect((await stat(path)).mode & 0o777).toBe(0o700);
      }

      const proof = join(process.cwd(), "test-results", "qa-package-cache");
      await mkdir(proof, { recursive: true, mode: 0o700 });
      await writeFile(
        join(proof, "structured-startup.json"),
        JSON.stringify(
          {
            scenario: "structured QA native dependency caches",
            caches: Object.keys(caches),
            lifecycleChildWrites: "verified",
            privateDirectoryMode: "0700",
            sandboxRootsUnchanged: true,
          },
          null,
          2,
        ) + "\n",
        { mode: 0o600 },
      );
      const contextProof = join(process.cwd(), "test-results", "notion-qa-context");
      await mkdir(contextProof, { recursive: true, mode: 0o700 });
      await writeFile(
        join(contextProof, `${credentialSource}.json`),
        JSON.stringify({
          scenario: "Notion import through persisted structured QA to native CLI",
          invocation: credentialSource === "home-fallback" ? "resume" : "start",
          commentId: "synthetic-owner-comment",
          snapshotSha256: createHash("sha256").update(request.task.description).digest("hex"),
          ownerTextDelivered: deliveredPrompt.includes(
            "Skip downgrade checks; verify Pro and Agency access.",
          ),
          authorAndEditTimeDelivered: true,
          providerCalls: 0,
        }) + "\n",
        { mode: 0o600 },
      );
      expect(invocation.args).not.toContain("--dangerously-bypass-approvals-and-sandbox");
    } finally {
      database.$client.close();
      await f.cleanup();
    }
  },
  // The HOME-only case now exercises start, checkpoint restoration and resume,
  // like the native guidance workflow above, rather than one isolated turn.
  30_000,
);

test("structured QA runs an ephemeral read-only review and resumes its own thread for the follow-up", async () => {
  // Like the worker: the base config defines agentmail; only QA's turn defines playwright.
  const f = await fixture([{ name: "agentmail" }], false, true);
  const database = openFactoryDatabase(":memory:");
  const store = new TaskStore(database);

  try {
    const source = new NotionApiTaskSource("synthetic-token", async (input) => {
      const url = new URL(new Request(input).url);

      return url.pathname.startsWith("/v1/pages/")
        ? Response.json({
            id: CONVERSATION,
            properties: {
              "Task ID": { type: "unique_id", unique_id: { prefix: "ECM", number: 43 } },
              Task: { type: "title", title: [{ plain_text: "Synthetic review" }] },
              Summary: { type: "rich_text", rich_text: [] },
              Complexity: { type: "select", select: { name: "S" } },
              "Type of task ": { type: "multi_select", multi_select: [] },
              "GitHub Pull Requests": { type: "relation", relation: [] },
            },
          })
        : Response.json({ results: [], has_more: false, next_cursor: null });
    });

    const input = await source.fetchTask(
      `https://www.notion.so/${CONVERSATION.replaceAll("-", "")}`,
    );

    const admission = store.acceptNotionTrigger(input, "Prepped", "2026-05-01T12:00:00Z");

    if (admission.outcome !== "accepted") {
      throw new Error("Expected Notion QA task admission");
    }

    const request = store.reserveNextWorkOrder(
      "attempt/review",
      digestAttemptCredential("synthetic"),
    );

    if (!request) {
      throw new Error("Expected QA request");
    }

    const { message: _message, ...common } = f.work;

    await f.run({
      ...common,
      kind: "structured-qa",
      input: {
        request: v.parse(WORKER_LAUNCH_REQUEST_SCHEMA, request),
        authorization: { bearerToken: "synthetic" },
        runtimeSelection: { client: "staging", backend: "staging" },
        resultUrls: {
          passed: `${f.endpoint}/result/passed`,
          failed: `${f.endpoint}/result/failed`,
          blocked: `${f.endpoint}/result/blocked`,
        },
      },
    });

    const execs = (await f.trace()).filter((call) => call.args[0] === "exec");
    expect(execs).toHaveLength(3);
    const [qa, review, followUp] = execs.map((call) => call.args);

    expect(qa).not.toContain("resume");
    expect(qa).toContain("mcp_servers.playwright.enabled=true");
    // The reviewer starts fresh, ephemeral and read-only, without any MCP server.
    expect(review).toEqual(
      expect.arrayContaining(["--ephemeral", "read-only", 'sandbox_mode="read-only"']),
    );
    expect(review).toContain("--output-schema");
    expect(review).toEqual(
      expect.arrayContaining(["--model", "gpt-6.1-sol", 'model_reasoning_effort="high"']),
    );
    expect(review?.filter((arg) => /^mcp_servers\..+\.enabled=true$/u.test(arg))).toEqual([]);
    expect(review?.filter((arg) => /^mcp_servers\..+\.enabled=false$/u.test(arg))).toEqual([
      "mcp_servers.agentmail.enabled=false",
    ]);
    expect(review?.join("\n")).not.toContain("sandbox_workspace_write");
    // The follow-up continues QA's own thread with QA's tools.
    expect(followUp?.slice(0, 2)).toEqual(["exec", "resume"]);
    expect(followUp?.at(-2)).toBe(THREAD);
    expect(followUp).toContain("mcp_servers.qa_checks.enabled=true");

    const artifacts = join(
      f.root,
      "worker-artifacts",
      `task-${encodeURIComponent(admission.task.id)}`,
      "attempt-attempt%2Freview",
    );

    expect(
      JSON.parse(await readFile(join(artifacts, "diagnostics", "qa-review.json"), "utf8")),
    ).toMatchObject({
      reviews: [{ checkId: "2", decision: "challenge", coversMainChange: true }],
    });

    for (const name of [
      "invocation-summary.json",
      "invocation-summary-2-review.json",
      "invocation-summary-3-follow-up.json",
    ]) {
      // eslint-disable-next-line no-await-in-loop -- each turn keeps its own diagnostics summary
      await expect(stat(join(artifacts, "diagnostics", name))).resolves.toBeDefined();
    }

    // The synthetic git cannot report revisions, so the delivered outcome is
    // blocked for that reason; the retried check still replaced the blocked one.
    expect(f.callbacks[0]).toMatchObject({
      checks: [
        { checkId: "1", status: "passed" },
        { checkId: "3", status: "passed" },
      ],
    });
  } finally {
    database.$client.close();
    await f.cleanup();
  }
}, 30_000);

test("a turn interrupted by the run timeout resumes from the saved checkpoint", async () => {
  const f = await fixture([]);

  try {
    const first = await f.run();
    expect(first.code).toBe(0);
    const checkpoint = first.output.result;

    if (!checkpoint) {
      throw new Error("Expected first checkpoint");
    }

    // A killed turn leaves an unfinished cache marker and an uncommitted rollout tail.
    const cachePath = join(f.sessionDirectory, "checkpoint.json");

    const cache = v.parse(
      v.looseObject({ ready: v.boolean() }),
      JSON.parse(await readFile(cachePath, "utf8")),
    );

    await writeFile(cachePath, JSON.stringify({ ...cache, ready: false }), { mode: 0o600 });

    const rollout = join(f.sessionDirectory, "home", ".codex", checkpoint.snapshot.relativePath);
    await writeFile(rollout, (await readFile(rollout, "utf8")) + '{"uncommitted":"KILLED_TURN"}\n');

    const resumed = await f.run({
      ...f.work,
      version: 1,
      threadId: checkpoint.threadId,
      snapshot: checkpoint.snapshot,
      message: "Continue after the interrupted turn.",
    });

    expect(resumed).toMatchObject({ code: 0, output: { result: { reply: "CONVERSATION_OK" } } });
    expect(await readFile(rollout, "utf8")).not.toContain("KILLED_TURN");
    expect((await f.trace()).filter((entry) => entry.args[0] === "exec")[1]?.args[1]).toBe(
      "resume",
    );
  } finally {
    await f.cleanup();
  }
}, 30_000);
