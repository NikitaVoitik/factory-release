import { S3Client } from "@aws-sdk/client-s3";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { S3SessionStore } from "../conversation/s3-session-store.ts";
import { ConversationStore } from "../persistence/conversation-store.ts";
import { openFactoryDatabase } from "../persistence/database.ts";
import { loadAgentConfig } from "./agent-config.ts";
import { LocalConversationRunner } from "./local-conversation-runner.ts";
import { runNamedAgent } from "./named-agent-run.ts";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true })));
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "factory-qa-conversation-"));
  directories.push(root);
  const executable = join(root, "synthetic-codex");
  // This is a real child process at the CLI boundary, not a mock of the runner.
  await writeFile(
    executable,
    `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const resume = args[1] === "resume";
const workspace = resume ? process.cwd() : args[args.indexOf("--cd") + 1];
const prompt = fs.readFileSync(0, "utf8");
if (args.includes("--json") || args.includes("--output-schema")) process.exit(2);
if (!prompt.includes("<message>") || !prompt.includes("Clarify what you can do")) process.exit(3);
const threadId = "11111111-1111-4111-8111-111111111111";
const session = path.join(process.env.CODEX_HOME, "sessions/2026/04/20/rollout-2026-04-20T10-00-00-" + threadId + ".jsonl");
if (resume) {
  if (!args.includes(threadId) || !fs.existsSync(session)) process.exit(4);
  if (fs.readFileSync(path.join(workspace, "context.txt"), "utf8") !== "Private conversational context") process.exit(5);
  fs.appendFileSync(session, JSON.stringify({type: "event_msg", payload: {text: "clarified"}}) + "\\n");
} else {
  if (fs.readdirSync(workspace).length !== 0) process.exit(6);
  fs.writeFileSync(path.join(workspace, "context.txt"), "Private conversational context");
  if (!args.includes("--ephemeral")) {
    fs.mkdirSync(path.dirname(session), {recursive: true});
    fs.writeFileSync(session, JSON.stringify({type: "session_meta", payload: {id: threadId}}) + "\\n");
  }
}
fs.writeFileSync(args[args.indexOf("--output-last-message") + 1], resume ? "Resumed clarification; still not a QA verdict." : "I can clarify QA scope; this is not a QA verdict.");
`,
  );
  await chmod(executable, 0o700);
  const qa = await loadAgentConfig("qa");
  await mkdir(join(root, "qa"));
  await writeFile(
    join(root, "qa/config.json"),
    JSON.stringify({ ...qa, codex: { ...qa.codex, executable } }),
  );
  const deploy = join(root, "qa-deploy");
  await mkdir(deploy);
  await writeFile(join(deploy, "sentinel.txt"), "Actual QA deploy checkout");

  const environment = {
    PATH: process.env.PATH,
    HOME: root,
    FACTORY_AGENT_CONFIG_ROOT: root,
    FACTORY_AGENT_RUN_ROOT: join(root, "runs"),
    FACTORY_QA_WORKSPACE_ROOT: deploy,
  };

  return { root, deploy, environment };
}

it("runs QA one-shot text in an empty private workspace, not the deploy checkout", async () => {
  const { deploy, environment } = await fixture();
  const result = await runNamedAgent("qa", "Clarify what you can do", environment);

  expect(result.reply).toBe("I can clarify QA scope; this is not a QA verdict.");
  expect(await readFile(result.artifactPath, "utf8")).toBe(result.reply);
  expect(await readdir(deploy)).toEqual(["sentinel.txt"]);
  expect(await readFile(join(deploy, "sentinel.txt"), "utf8")).toBe("Actual QA deploy checkout");
});

it("persists and resumes QA text with private context and rejects another agent before claiming", async () => {
  const { root, deploy, environment } = await fixture();
  const objects = new Map<string, Buffer>();

  const server = createServer((request, response) => {
    void (async () => {
      const key = request.url?.split("?")[0] ?? "";

      if (request.method === "PUT") {
        const chunks: Buffer[] = [];

        for await (const chunk of request) {
          if (!Buffer.isBuffer(chunk)) {
            throw new Error("Unexpected HTTP chunk");
          }

          chunks.push(chunk);
        }

        objects.set(key, Buffer.concat(chunks));
        response.writeHead(200).end();
      } else {
        const body = objects.get(key);
        response.writeHead(body ? 200 : 404).end(body);
      }
    })().catch(() => response.destroy());
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();

  // TCP listen returns an address object, never a pipe name.
  // eslint-disable-next-line anti-slop/no-runtime-typeof
  if (!address || typeof address === "string") {
    throw new Error("Missing HTTP address");
  }

  const client = new S3Client({
    endpoint: `http://127.0.0.1:${address.port}`,
    region: "us-east-2",
    forcePathStyle: true,
    credentials: { accessKeyId: "test-only", secretAccessKey: "test-only" },
    maxAttempts: 1,
  });

  const database = openFactoryDatabase(join(root, "factory.sqlite"));

  try {
    const store = new ConversationStore(database);

    const runner = new LocalConversationRunner(
      store,
      new S3SessionStore("test-only", "us-east-2", client),
      environment,
    );

    const start = await runner.start("qa", "Clarify what you can do");
    const saved = store.get(start.conversationId);

    const conversationDirectory = join(
      environment.FACTORY_AGENT_RUN_ROOT,
      "conversations",
      start.conversationId,
    );

    const beforeEntries = await readdir(conversationDirectory);
    expect(start.reply).toBe("I can clarify QA scope; this is not a QA verdict.");
    expect(saved).toMatchObject({ agentName: "qa", version: 1, status: "idle" });
    await expect(
      runner.continue(start.conversationId, "Clarify what you can do", "software"),
    ).rejects.toThrow(/belongs to agent qa/u);
    expect(store.get(start.conversationId)).toEqual(saved);
    expect(objects.size).toBe(1);
    expect(await readdir(conversationDirectory)).toEqual(beforeEntries);

    // Live role edits must not change an existing conversation's saved setup.
    await writeFile(join(root, "qa/config.json"), "{");
    const resumed = await runner.continue(start.conversationId, "Clarify what you can do", "qa");
    expect(resumed.reply).toBe("Resumed clarification; still not a QA verdict.");
    expect(await readFile(resumed.artifactPath, "utf8")).toBe(resumed.reply);
    expect(store.get(start.conversationId)).toMatchObject({ version: 2, status: "idle" });
    expect(objects.size).toBe(2);
    expect(await readdir(deploy)).toEqual(["sentinel.txt"]);
    expect(await readFile(join(deploy, "sentinel.txt"), "utf8")).toBe("Actual QA deploy checkout");
  } finally {
    database.$client.close();
    client.destroy();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});
