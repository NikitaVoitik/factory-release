import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import {
  access,
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { test, expect } from "@playwright/test";
import { S3Client } from "@aws-sdk/client-s3";
import * as v from "valibot";
import {
  ConversationTurnCoordinator,
  createConversationCoordinatorServer,
} from "../../src/api/conversation-turn-coordinator.ts";
import { openFactoryDatabase } from "../../src/persistence/database.ts";
import { ConversationStore } from "../../src/persistence/conversation-store.ts";
import { TaskStore } from "../../src/persistence/task-store.ts";
import { S3SessionStore } from "../../src/conversation/s3-session-store.ts";
import { LocalConversationRunner } from "../../src/worker/local-conversation-runner.ts";
import { runRemoteConversationWorker } from "../../src/worker/remote-conversation-worker.ts";

const THREAD_ID = "11111111-1111-4111-8111-111111111111";

const CONVERSATION_ID = "22222222-2222-4222-8222-222222222222";

const AUTH_SENTINEL = "SYNTHETIC_AUTH_MUST_NOT_LEAVE_THIS_MACHINE";

const CONFIG_SENTINEL = "SYNTHETIC_CONFIG_MUST_NOT_LEAVE_THIS_MACHINE";

const FAKE_CODEX = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const home = process.env.CODEX_HOME;
const workspace = process.cwd();
const session = path.join(home, "sessions", "2026", "09", "27", "rollout-2026-09-27T12-00-00-${THREAD_ID}.jsonl");
let prompt = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (part) => { prompt += part; });
process.stdin.on("end", () => {
  if (args[0] !== "exec" || args.includes("--ephemeral")) { process.exitCode = 3; return; }
  fs.mkdirSync(path.dirname(session), { recursive: true });
  const isResume = args[1] === "resume";
  const thirdTurn = prompt.includes("Continue from the last remote checkpoint");
  if (isResume) {
    if (!args.includes("${THREAD_ID}") || !fs.existsSync(session) ||
        !fs.readFileSync(session, "utf8").includes("first-turn") ||
        (thirdTurn && !fs.readFileSync(session, "utf8").includes("second-turn"))) {
      process.exitCode = 5; return;
    }
    fs.appendFileSync(session, JSON.stringify({
      type: "event_msg", payload: { message: thirdTurn ? "third-turn" : "second-turn" }
    }) + "\\n");
  } else {
    fs.writeFileSync(session, JSON.stringify({
      timestamp: "2026-09-27T12:00:00.000Z",
      type: "session_meta",
      payload: { id: "${THREAD_ID}", cwd: workspace },
    }) + "\\n" + JSON.stringify({ type: "event_msg", payload: { message: "first-turn" } }) + "\\n");
    fs.writeFileSync(path.join(workspace, "agent-edit.txt"), "An agent-authored file.\\n");
  }
  fs.appendFileSync(path.join(workspace, "invocations.jsonl"), JSON.stringify({
    isResume, home, prompt,
  }) + "\\n");
  const result = args[args.indexOf("--output-last-message") + 1];
  fs.writeFileSync(result, prompt.includes("LARGE_REPLY") ? "\\u0000".repeat(200_000) + "SECOND_TURN_OK" : thirdTurn ? "THIRD_TURN_OK" : isResume ? "SECOND_TURN_OK" : "FIRST_TURN_OK");
});
`;

function config(executable: string) {
  return {
    instructions: "Answer using your writable workspace.",
    codex: {
      executable,
      model: null,
      reasoningEffort: null,
      mcps: { enabled: [], disabled: [] },
      plugins: { enabled: [], disabled: [] },
    },
    workspace: "scratch",
    invocations: { conversation: { input: "message", completion: "reply" } },
  };
}

async function s3Fixture() {
  const objects = new Map<string, Buffer>();

  const server = createServer((request, response) => {
    const key = decodeURIComponent(new URL(request.url ?? "/", "http://s3.test").pathname).replace(
      /^\/example-factory-sessions\//u,
      "",
    );

    if (request.method === "PUT") {
      const body: Buffer[] = [];
      request.on("data", (chunk: Buffer) => body.push(chunk));
      request.once("end", () => {
        if (request.headers["if-none-match"] !== "*" || objects.has(key)) {
          response.writeHead(412).end("<Error><Code>PreconditionFailed</Code></Error>");

          return;
        }

        objects.set(key, Buffer.concat(body));
        response.writeHead(200, { etag: '"synthetic-etag"' }).end();
      });

      return;
    }

    if (request.method === "GET") {
      const content = objects.get(key);

      if (!content) {
        response
          .writeHead(404, { "content-type": "application/xml" })
          .end("<Error><Code>NoSuchKey</Code></Error>");

        return;
      }

      response.writeHead(200, { "content-length": content.length }).end(content);

      return;
    }

    response.writeHead(405).end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();

  if (address === null || !(address instanceof Object)) {
    throw new Error("Expected a TCP address for the S3 fixture");
  }

  return {
    objects,
    endpoint: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  };
}

test("resumes the same Codex thread from S3 in a fresh private home", async ({
  request: _request,
}, testInfo) => {
  const root = await mkdtemp(join(tmpdir(), "factory-conversation-e2e-"));
  const configRoot = join(root, "agents");
  const sourceHome = join(root, "source-home");
  const executable = join(root, "fake-codex");
  const s3 = await s3Fixture();
  const database = openFactoryDatabase(join(root, "factory.sqlite"));

  const client = new S3Client({
    region: "us-east-2",
    endpoint: s3.endpoint,
    forcePathStyle: true,
    credentials: { accessKeyId: "synthetic", secretAccessKey: "synthetic" },
  });

  try {
    await mkdir(join(configRoot, "software"), { recursive: true });
    await mkdir(sourceHome);
    await writeFile(join(sourceHome, "auth.json"), AUTH_SENTINEL, { mode: 0o600 });
    await writeFile(join(sourceHome, "config.toml"), `# ${CONFIG_SENTINEL}\n`, { mode: 0o600 });
    await writeFile(executable, FAKE_CODEX, { mode: 0o700 });
    await chmod(executable, 0o700);
    await writeFile(
      join(configRoot, "software", "config.json"),
      JSON.stringify(config(executable)),
    );

    const store = new ConversationStore(database);

    const runner = new LocalConversationRunner(
      store,
      new S3SessionStore("example-factory-sessions", "us-east-2", client),
      {
        ...process.env,
        CODEX_HOME: sourceHome,
        FACTORY_AGENT_CONFIG_ROOT: configRoot,
        FACTORY_AGENT_RUN_ROOT: join(root, "runs"),
      },
    );

    const first = await runner.start("software", "Remember the first turn");
    expect(first.reply).toBe("FIRST_TURN_OK");
    const original = store.get(first.conversationId);
    expect(original).toMatchObject({ threadId: THREAD_ID, version: 1, status: "idle" });
    expect(s3.objects.has(original?.snapshot.key ?? "")).toBe(true);

    // Existing conversations keep the original setup, not edits to the config file.
    await writeFile(join(configRoot, "software", "config.json"), "{");

    const second = await runner.continue(first.conversationId, "Continue the work");
    expect(second.reply).toBe("SECOND_TURN_OK");
    expect(store.get(first.conversationId)).toMatchObject({ version: 2, status: "idle" });
    const workspace = join(root, "runs", "conversations", first.conversationId, "workspace");
    expect(await readFile(join(workspace, "agent-edit.txt"), "utf8")).toBe(
      "An agent-authored file.\n",
    );
    const uploads = [...s3.objects.entries()];
    expect(uploads).toHaveLength(2);
    expect(
      uploads.every(([key, content]) => {
        const validKey = new RegExp(
          `^sessions/${first.conversationId}/v[12]/${THREAD_ID}-[0-9a-f-]{36}\\.jsonl$`,
          "u",
        ).test(key);

        return (
          validKey &&
          !content.toString("utf8").includes(AUTH_SENTINEL) &&
          !content.toString("utf8").includes(CONFIG_SENTINEL)
        );
      }),
    ).toBe(true);

    const invocations = (await readFile(join(workspace, "invocations.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) =>
        v.parse(
          v.strictObject({ isResume: v.boolean(), home: v.string(), prompt: v.string() }),
          JSON.parse(line),
        ),
      );

    expect(invocations).toHaveLength(2);
    expect(invocations[0].isResume).toBe(false);
    expect(invocations[1].isResume).toBe(true);
    expect(invocations[1].home).not.toBe(invocations[0].home);
    await testInfo.attach("conversation-continuity-receipt", {
      body: JSON.stringify({ sameThread: true, generations: [1, 2], freshCodexHomes: true }),
      contentType: "application/json",
    });
  } finally {
    client.destroy();
    database.$client.close();
    await s3.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("a separate authenticated worker resumes a coordinator-claimed conversation", async ({
  request: _request,
}, testInfo) => {
  const root = await mkdtemp(join(tmpdir(), "factory-remote-conversation-"));
  const configRoot = join(root, "agents");
  const sourceHome = join(root, "source-home");
  const executable = join(root, "fake-codex");
  const s3 = await s3Fixture();
  const database = openFactoryDatabase(join(root, "factory.sqlite"));

  const client = new S3Client({
    region: "us-east-2",
    endpoint: s3.endpoint,
    forcePathStyle: true,
    credentials: { accessKeyId: "synthetic", secretAccessKey: "synthetic" },
  });

  const coordinator = new ConversationTurnCoordinator(
    new ConversationStore(database),
    new S3SessionStore("example-factory-sessions", "us-east-2", client),
  );

  const server = createConversationCoordinatorServer(new TaskStore(database), coordinator);
  let lostAck: Server | undefined;

  try {
    await mkdir(join(configRoot, "software"), { recursive: true });
    await mkdir(sourceHome);
    await writeFile(join(sourceHome, "auth.json"), AUTH_SENTINEL, { mode: 0o600 });
    await writeFile(executable, FAKE_CODEX, { mode: 0o700 });
    await writeFile(
      join(configRoot, "software", "config.json"),
      JSON.stringify(config(executable)),
    );

    const store = new ConversationStore(database);

    const starter = new LocalConversationRunner(
      store,
      new S3SessionStore("example-factory-sessions", "us-east-2", client),
      {
        ...process.env,
        CODEX_HOME: sourceHome,
        FACTORY_AGENT_CONFIG_ROOT: configRoot,
        FACTORY_AGENT_RUN_ROOT: join(root, "starter-runs"),
      },
    );

    const first = await starter.start("software", "Remember the first turn");
    const before = store.get(first.conversationId);
    expect(before).toMatchObject({ version: 1, status: "idle" });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();

    if (address === null || !(address instanceof Object)) {
      throw new Error("Expected a coordinator TCP address");
    }

    const coordinatorUrl = `http://127.0.0.1:${address.port}`;
    const largeMessage = "Continue the work LARGE_REPLY\n" + "x".repeat(200_000);
    const claim = coordinator.begin(first.conversationId, largeMessage);
    const claimUrl = `${coordinatorUrl}/conversations/${first.conversationId}/claims/${claim.claimId}`;

    const missingAuth = await fetch(claimUrl);
    expect(missingAuth.status).toBe(401);

    const wrongAuth = await fetch(claimUrl, {
      headers: { authorization: "Bearer wrong-credential" },
    });

    expect(wrongAuth.status).toBe(401);

    const malformedClaim = await fetch(
      `${coordinatorUrl}/conversations/${"0".repeat(36)}/claims/${claim.claimId}`,
      { headers: { authorization: `Bearer ${claim.bearerToken}` } },
    );

    expect(malformedClaim.status).toBe(401);

    const authorized = await fetch(claimUrl, {
      headers: { authorization: `Bearer ${claim.bearerToken}` },
    });

    expect(authorized.status).toBe(200);
    await expect(authorized.json()).resolves.toMatchObject({
      threadId: before?.threadId,
      version: 1,
      message: largeMessage,
      snapshot: before?.snapshot,
    });
    expect(database.$client.serialize().includes(claim.bearerToken)).toBe(false);

    const prematureCompletion = await fetch(`${claimUrl}/complete`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${claim.bearerToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ snapshot: before?.snapshot, reply: "forged" }),
    });

    expect(prematureCompletion.status).toBe(409);
    expect(store.get(first.conversationId)).toMatchObject({ version: 1, status: "running" });

    const proposed = {
      ...before?.snapshot,
      key: `sessions/${first.conversationId}/v2/${before?.threadId}-${randomUUID()}.jsonl`,
    };

    const missingUpload = await fetch(`${claimUrl}/complete`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${claim.bearerToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ snapshot: proposed, reply: "unverified" }),
    });

    expect(missingUpload.status).toBe(409);
    expect(store.get(first.conversationId)).toMatchObject({ version: 1, status: "running" });

    s3.objects.set(proposed.key, Buffer.from("corrupted"));

    const corruptedUpload = await fetch(`${claimUrl}/complete`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${claim.bearerToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ snapshot: proposed, reply: "unverified" }),
    });

    expect(corruptedUpload.status).toBe(409);
    expect(store.get(first.conversationId)).toMatchObject({ version: 1, status: "running" });
    s3.objects.delete(proposed.key);

    await expect(
      runRemoteConversationWorker({
        coordinatorUrl: `${coordinatorUrl}/not-a-route-root`,
        conversationId: first.conversationId,
        claimId: claim.claimId,
        bearerToken: claim.bearerToken,
        bucket: "example-factory-sessions",
        region: "us-east-2",
      }),
    ).rejects.toThrow("Invalid coordinator URL");
    expect(store.get(first.conversationId)).toMatchObject({ version: 1, status: "running" });

    // The coordinator commits, but this proxy drops the success response:
    // the worker must not be mistaken for proof that the checkpoint failed.
    const proxy = createServer((incoming, outgoing) => {
      void (async () => {
        const upstream = await fetch(`${coordinatorUrl}${incoming.url ?? "/"}`, {
          method: incoming.method,
          headers: {
            authorization: incoming.headers.authorization ?? "",
            "content-type": "application/json",
          },
          body: incoming.method === "POST" ? await text(incoming) : undefined,
        });

        if (incoming.url?.endsWith("/complete") && upstream.ok) {
          await upstream.body?.cancel();
          outgoing.destroy();

          return;
        }

        outgoing.writeHead(upstream.status, { "content-type": "application/json" });
        outgoing.end(await upstream.text());
      })().catch(() => outgoing.destroy());
    });

    lostAck = proxy;

    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    const proxyAddress = proxy.address();

    if (proxyAddress === null || !(proxyAddress instanceof Object)) {
      throw new Error("Expected a proxy TCP address");
    }

    const child = spawn(
      process.execPath,
      [
        fileURLToPath(
          new URL("../../src/worker/remote-conversation-worker-main.ts", import.meta.url),
        ),
      ],
      {
        env: {
          ...process.env,
          CODEX_HOME: sourceHome,
          AWS_ACCESS_KEY_ID: "synthetic",
          AWS_SECRET_ACCESS_KEY: "synthetic",
          AWS_ENDPOINT_URL_S3: s3.endpoint,
        },
        stdio: ["pipe", "ignore", "pipe"],
      },
    );

    const errors: Buffer[] = [];
    child.stderr.on("data", (chunk: Buffer) => errors.push(chunk));
    child.stdin.end(
      JSON.stringify({
        coordinatorUrl: `http://127.0.0.1:${proxyAddress.port}`,
        conversationId: first.conversationId,
        claimId: claim.claimId,
        bearerToken: claim.bearerToken,
        bucket: "example-factory-sessions",
        region: "us-east-2",
        runRoot: join(root, "worker-runs"),
      }),
    );

    const exitCode = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });

    await new Promise<void>((resolve, reject) =>
      proxy.close((error) => (error ? reject(error) : resolve())),
    );
    expect(Buffer.concat(errors).toString("utf8")).not.toContain(claim.bearerToken);
    expect(exitCode).toBe(1);
    const after = store.get(first.conversationId);
    expect(after).toMatchObject({
      threadId: before?.threadId,
      version: 2,
      status: "idle",
    });
    expect(after?.snapshot.key).not.toBe(before?.snapshot.key);
    expect(s3.objects.size).toBe(2);
    expect(coordinator.takeResult(claim.claimId)).toBe("\u0000".repeat(200_000) + "SECOND_TURN_OK");

    const replay = await fetch(`${claimUrl}/complete`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${claim.bearerToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ snapshot: after?.snapshot, reply: "forged" }),
    });

    expect(replay.status).toBe(401);
    expect(store.get(first.conversationId)?.version).toBe(2);

    const nextMessage = join(root, "third-turn.txt");
    await writeFile(nextMessage, "Continue from the last remote checkpoint");

    const cli = spawn(
      process.execPath,
      [
        fileURLToPath(new URL("../../src/cli/main.ts", import.meta.url)),
        "agent",
        "conversation",
        "remote-continue",
        first.conversationId,
        "--message-file",
        nextMessage,
      ],
      {
        env: {
          ...process.env,
          CODEX_HOME: sourceHome,
          FACTORY_DATABASE_PATH: join(root, "factory.sqlite"),
          FACTORY_AGENT_SESSION_BUCKET: "example-factory-sessions",
          FACTORY_AGENT_SESSION_REGION: "us-east-2",
          FACTORY_AGENT_RUN_ROOT: join(root, "cli-runs"),
          AWS_ACCESS_KEY_ID: "synthetic",
          AWS_SECRET_ACCESS_KEY: "synthetic",
          AWS_ENDPOINT_URL_S3: s3.endpoint,
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    const cliOutput: Buffer[] = [];
    const cliErrors: Buffer[] = [];
    cli.stdout.on("data", (chunk: Buffer) => cliOutput.push(chunk));
    cli.stderr.on("data", (chunk: Buffer) => cliErrors.push(chunk));

    const cliExitCode = await new Promise<number | null>((resolve, reject) => {
      cli.once("error", reject);
      cli.once("close", resolve);
    });

    expect(Buffer.concat(cliErrors).toString("utf8")).toBe("");
    expect(cliExitCode).toBe(0);
    expect(Buffer.concat(cliOutput).toString("utf8")).toContain("THIRD_TURN_OK");
    expect(Buffer.concat(cliOutput).toString("utf8")).toContain("Checkpoint version: 3");
    expect(store.get(first.conversationId)).toMatchObject({ version: 3, status: "idle" });
    expect(s3.objects.size).toBe(3);
    const latest = store.get(first.conversationId);
    const finalObject = s3.objects.get(latest?.snapshot.key ?? "")?.toString("utf8");

    expect(finalObject).toContain("first-turn");
    expect(finalObject).toContain("second-turn");
    expect(finalObject).toContain("third-turn");

    await testInfo.attach("remote-conversation-continuity-receipt", {
      body: JSON.stringify({
        coordinatorVersion: store.get(first.conversationId)?.version,
        sameThread: after?.threadId === before?.threadId,
        generations: s3.objects.size,
        unauthorizedRejected:
          missingAuth.status === 401 && wrongAuth.status === 401 && malformedClaim.status === 401,
        prematureCompletionRejected: prematureCompletion.status === 409,
        missingAndCorruptUploadsRejected:
          missingUpload.status === 409 && corruptedUpload.status === 409,
        lostAckPreservedCommittedCheckpoint: exitCode === 1 && after?.version === 2,
        replayRejected: replay.status === 401,
      }),
      contentType: "application/json",
    });
  } finally {
    client.destroy();

    if (lostAck?.listening) {
      await new Promise<void>((resolve, reject) =>
        lostAck?.close((error) => (error ? reject(error) : resolve())),
      );
    }

    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    database.$client.close();
    await s3.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("real Codex recalls a prior turn restored from S3 in a fresh home @live", async ({
  request: _request,
}, testInfo) => {
  test.skip(
    process.env.FACTORY_LIVE_CODEX_CONTINUITY !== "1",
    "Requires explicit opt-in, a logged-in Codex CLI, and live model inference",
  );
  test.setTimeout(10 * 60_000);

  const root = await mkdtemp(join(tmpdir(), "factory-live-conversation-"));
  const sourceHome = join(root, "source-home");
  const configRoot = join(root, "agents");
  const s3 = await s3Fixture();
  const database = openFactoryDatabase(join(root, "factory.sqlite"));

  const client = new S3Client({
    region: "us-east-2",
    endpoint: s3.endpoint,
    forcePathStyle: true,
    credentials: { accessKeyId: "synthetic", secretAccessKey: "synthetic" },
  });

  try {
    const codexHome = process.env.CODEX_HOME ?? join(homedir(), ".codex");
    const authPath = join(codexHome, "auth.json");
    await access(authPath);
    await mkdir(sourceHome);
    await mkdir(join(configRoot, "software"), { recursive: true });
    // Authentication stays on the host. No auth file or Codex config is copied
    // into the fixture, and the S3 store uploads only the rollout JSONL.
    await symlink(authPath, join(sourceHome, "auth.json"));
    await writeFile(
      join(configRoot, "software", "config.json"),
      JSON.stringify(config(process.env.FACTORY_LIVE_CODEX_EXECUTABLE ?? "codex")),
    );

    const store = new ConversationStore(database);

    const runner = new LocalConversationRunner(
      store,
      new S3SessionStore("example-factory-sessions", "us-east-2", client),
      {
        ...process.env,
        CODEX_HOME: sourceHome,
        FACTORY_AGENT_CONFIG_ROOT: configRoot,
        FACTORY_AGENT_RUN_ROOT: join(root, "runs"),
      },
    );

    const marker = `MARKER-${randomUUID()}`;

    const first = await runner.start(
      "software",
      `Remember this exact marker for the next turn: ${marker}. Reply READY and nothing else now.`,
    );

    expect(first.reply).not.toContain(marker);

    const before = store.get(first.conversationId);
    expect(before).toMatchObject({ version: 1, status: "idle" });
    expect(s3.objects.has(before?.snapshot.key ?? "")).toBe(true);

    const second = await runner.continue(
      first.conversationId,
      "What was the exact marker I asked you to remember in my previous message? Reply with only that marker.",
    );

    expect(second.reply).toBe(marker);

    const after = store.get(first.conversationId);
    expect(after).toMatchObject({
      threadId: before?.threadId,
      version: 2,
      status: "idle",
    });
    expect(after?.snapshot.key).not.toBe(before?.snapshot.key);
    expect(s3.objects.has(after?.snapshot.key ?? "")).toBe(true);
    expect(s3.objects.size).toBe(2);

    const turns = (await readdir(join(root, "runs", "conversations", first.conversationId))).filter(
      (name) => name.startsWith("turn-"),
    );

    expect(turns).toHaveLength(2);

    // Each home contains only one session. Check both by content rather than
    // relying on readdir ordering to identify which turn was resumed.
    const homes = await Promise.all(
      turns.map((turn) =>
        readFile(
          join(
            root,
            "runs",
            "conversations",
            first.conversationId,
            turn,
            "codex-home",
            before?.snapshot.relativePath ?? "",
          ),
          "utf8",
        ),
      ),
    );

    expect(homes).toHaveLength(2);
    expect(homes.every((session) => session.includes(marker))).toBe(true);
    expect(homes.filter((session) => session.includes("What was the exact marker"))).toHaveLength(
      1,
    );

    const firstUpload = s3.objects.get(before?.snapshot.key ?? "");
    const secondUpload = s3.objects.get(after?.snapshot.key ?? "");
    expect(firstUpload).toBeDefined();
    expect(secondUpload).toBeDefined();
    expect(secondUpload?.length).toBeGreaterThan(firstUpload?.length ?? 0);
    expect(secondUpload?.toString("utf8")).toContain("What was the exact marker");
    await testInfo.attach("live-codex-continuity-receipt", {
      body: JSON.stringify({
        sameThread: after?.threadId === before?.threadId,
        generations: [before?.version, after?.version],
        distinctCodexHomes: turns.length === 2,
        priorTurnRecalled: second.reply === marker,
      }),
      contentType: "application/json",
    });
  } finally {
    client.destroy();
    database.$client.close();
    await s3.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("a missing S3 checkpoint blocks continuation instead of creating a new thread", async ({
  request: _request,
}, testInfo) => {
  const root = await mkdtemp(join(tmpdir(), "factory-conversation-missing-"));
  const s3 = await s3Fixture();
  const database = openFactoryDatabase(join(root, "factory.sqlite"));
  const executable = join(root, "unexpected-codex");
  const invocationMarker = join(root, "unexpected-codex-invocation");

  const client = new S3Client({
    region: "us-east-2",
    endpoint: s3.endpoint,
    forcePathStyle: true,
    credentials: { accessKeyId: "synthetic", secretAccessKey: "synthetic" },
  });

  try {
    await writeFile(
      executable,
      `#!/usr/bin/env node\nrequire("node:fs").writeFileSync(${JSON.stringify(invocationMarker)}, "unexpected");\n`,
      { mode: 0o700 },
    );

    const store = new ConversationStore(database);

    const runner = new LocalConversationRunner(
      store,
      new S3SessionStore("example-factory-sessions", "us-east-2", client),
      { ...process.env, FACTORY_AGENT_RUN_ROOT: join(root, "runs") },
    );

    store.create(CONVERSATION_ID, "software", THREAD_ID, JSON.stringify(config(executable)), {
      key: `sessions/${CONVERSATION_ID}/v1/${THREAD_ID}-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.jsonl`,
      relativePath: `sessions/2026/09/27/rollout-2026-09-27T12-00-00-${THREAD_ID}.jsonl`,
      sha256: "0".repeat(64),
      bytes: 50,
    });

    await expect(runner.continue(CONVERSATION_ID, "Continue")).rejects.toThrow();
    expect(store.get(CONVERSATION_ID)).toMatchObject({ status: "blocked", version: 1 });
    await expect(readFile(invocationMarker, "utf8")).rejects.toThrow("ENOENT");
    await testInfo.attach("conversation-restore-failure-receipt", {
      body: JSON.stringify({ missingObjectBlocked: true, observedCodexInvocations: 0 }),
      contentType: "application/json",
    });
  } finally {
    client.destroy();
    database.$client.close();
    await s3.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("operator recovery requires an acknowledged version and preserves the last checkpoint", async ({
  request: _request,
}, testInfo) => {
  const root = await mkdtemp(join(tmpdir(), "factory-conversation-recovery-"));
  const databasePath = join(root, "factory.sqlite");
  const database = openFactoryDatabase(databasePath);
  const store = new ConversationStore(database);
  const claimId = "44444444-4444-4444-8444-444444444444";
  const replacementClaimId = "55555555-5555-4555-8555-555555555555";

  const snapshot = {
    key: `sessions/${CONVERSATION_ID}/v1/${THREAD_ID}-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.jsonl`,
    relativePath: `sessions/2026/09/27/rollout-2026-09-27T12-00-00-${THREAD_ID}.jsonl`,
    sha256: "0".repeat(64),
    bytes: 50,
  };

  try {
    store.create(CONVERSATION_ID, "software", THREAD_ID, JSON.stringify(config("codex")), snapshot);
    store.claim(CONVERSATION_ID, claimId);
    database.$client.close();

    const environment = { ...process.env, FACTORY_DATABASE_PATH: databasePath };
    const cli = fileURLToPath(new URL("../../src/cli/main.ts", import.meta.url));

    async function invoke(args: readonly string[]) {
      const child = spawn(process.execPath, [cli, "agent", "conversation", ...args], {
        env: environment,
        stdio: ["ignore", "pipe", "pipe"],
      });

      const output: Buffer[] = [];
      const errors: Buffer[] = [];
      child.stdout.on("data", (part: Buffer) => output.push(part));
      child.stderr.on("data", (part: Buffer) => errors.push(part));

      return new Promise<{
        readonly code: number | null;
        readonly stdout: string;
        readonly stderr: string;
      }>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", (code) =>
          resolve({
            code,
            stdout: Buffer.concat(output).toString("utf8"),
            stderr: Buffer.concat(errors).toString("utf8"),
          }),
        );
      });
    }

    const inspected = await invoke(["status", CONVERSATION_ID]);
    expect(inspected.code).toBe(0);
    expect(inspected.stdout).toContain(`Claim: ${claimId}`);

    const missingAcknowledgment = await invoke([
      "recover",
      CONVERSATION_ID,
      "--expected-version",
      "1",
    ]);

    expect(missingAcknowledgment.code).not.toBe(0);
    const reopened = openFactoryDatabase(databasePath);

    try {
      const competingStore = new ConversationStore(reopened);
      expect(competingStore.get(CONVERSATION_ID)).toMatchObject({
        status: "running",
        version: 1,
        snapshot,
      });
      competingStore.recover(CONVERSATION_ID, 1, claimId);
      competingStore.claim(CONVERSATION_ID, replacementClaimId);
    } finally {
      reopened.$client.close();
    }

    const staleRecovery = await invoke([
      "recover",
      CONVERSATION_ID,
      "--expected-version",
      "1",
      "--expected-claim-id",
      claimId,
      "--acknowledge-interruption",
    ]);

    expect(staleRecovery.code).not.toBe(0);
    expect(staleRecovery.stderr).toContain("claim");
    const afterStale = openFactoryDatabase(databasePath);

    try {
      expect(new ConversationStore(afterStale).get(CONVERSATION_ID)).toMatchObject({
        status: "running",
        version: 1,
        claimId: replacementClaimId,
        snapshot,
      });
    } finally {
      afterStale.$client.close();
    }

    const acknowledged = await invoke([
      "recover",
      CONVERSATION_ID,
      "--expected-version",
      "1",
      "--expected-claim-id",
      replacementClaimId,
      "--acknowledge-interruption",
    ]);

    expect(acknowledged.code).toBe(0);
    expect(acknowledged.stdout).toContain(`Conversation: ${CONVERSATION_ID}`);
    const recovered = openFactoryDatabase(databasePath);

    try {
      expect(new ConversationStore(recovered).get(CONVERSATION_ID)).toMatchObject({
        status: "idle",
        version: 1,
        snapshot,
      });
    } finally {
      recovered.$client.close();
    }

    await testInfo.attach("conversation-explicit-recovery-receipt", {
      body: JSON.stringify({
        acknowledged: true,
        preservedGeneration: 1,
        staleClaimProtected: true,
      }),
      contentType: "application/json",
    });
  } finally {
    if (database.$client.open) {
      database.$client.close();
    }

    await rm(root, { recursive: true, force: true });
  }
});
