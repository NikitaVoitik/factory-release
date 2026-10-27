import { randomUUID } from "node:crypto";
import { access, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { buffer, text } from "node:stream/consumers";
import { S3Client } from "@aws-sdk/client-s3";
import { expect, test } from "@playwright/test";
import * as v from "valibot";
import { S3SessionStore } from "../../src/conversation/s3-session-store.ts";
import { ConversationStore } from "../../src/persistence/conversation-store.ts";
import { openFactoryDatabase } from "../../src/persistence/database.ts";
import { TaskStore } from "../../src/persistence/task-store.ts";
import { JevSelector } from "../../src/slack/jev-selector.ts";
import { SlackClient } from "../../src/slack/slack-client.ts";
import { SlackThreadRouter } from "../../src/slack/thread-router.ts";
import { SlackThreadStore } from "../../src/slack/thread-store.ts";
import { SlackTurnExecutor } from "../../src/slack/turn-executor.ts";
import { SlackTurnStatus } from "../../src/slack/turn-status.ts";
import { loadAgentConfig } from "../../src/worker/agent-config.ts";
import { AgentTurnRunner } from "../../src/worker/agent-turn-runner.ts";
import { LocalConversationRunner } from "../../src/worker/local-conversation-runner.ts";

test("fake Slack delivers real Jev selections and real Codex saved-session replies @live", async ({
  request: _request,
}, testInfo) => {
  test.skip(
    process.env.FACTORY_LIVE_SLACK_CODEX !== "1",
    "Requires explicit opt-in, logged-in Codex CLI and live model inference",
  );
  test.setTimeout(10 * 60_000);

  const root = await mkdtemp(join(tmpdir(), "factory-live-slack-"));
  const objects = new Map<string, Buffer>();
  const replies: URLSearchParams[] = [];
  const messageByTs = new Map<string, URLSearchParams>();
  const statusTexts: string[] = [];
  const selections: string[] = [];

  const services = createServer((request, response) => {
    void (async () => {
      const path = new URL(request.url ?? "/", "http://fixture").pathname;

      if (path === "/slack/auth.test") {
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({ ok: true, user_id: "UBOT", team_id: "T123" }));
      } else if (path === "/slack/chat.postMessage") {
        const params = new URLSearchParams(await text(request));
        const ts = `100.${String(replies.length + 100).padStart(6, "0")}`;
        replies.push(params);
        messageByTs.set(ts, params);
        statusTexts.push(params.get("markdown_text") ?? "");
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({ ok: true, ts, channel: "C123" }));
      } else if (path === "/slack/chat.update") {
        const params = new URLSearchParams(await text(request));
        const ts = params.get("ts") ?? "";
        const message = messageByTs.get(ts);
        response.setHeader("content-type", "application/json");

        if (!message) {
          response.end(JSON.stringify({ ok: false, error: "message_not_found" }));

          return;
        }

        message.set("markdown_text", params.get("markdown_text") ?? "");
        statusTexts.push(params.get("markdown_text") ?? "");
        response.end(JSON.stringify({ ok: true, ts, channel: "C123" }));
      } else if (path.startsWith("/sessions/") && request.method === "PUT") {
        objects.set(path, await buffer(request));
        response.writeHead(200, { etag: '"fixture"' }).end();
      } else if (path.startsWith("/sessions/") && request.method === "GET") {
        const object = objects.get(path);

        if (object) {
          response.writeHead(200, { "content-length": object.length }).end(object);
        } else {
          response.writeHead(404).end();
        }
      } else {
        response.writeHead(404).end();
      }
    })().catch(() => response.writeHead(500).end());
  });

  const database = openFactoryDatabase(join(root, "factory.sqlite"));
  let client: S3Client | undefined;
  let router: SlackThreadRouter | undefined;
  let agents: AgentTurnRunner | undefined;

  try {
    await new Promise<void>((resolve) => services.listen(0, "127.0.0.1", resolve));
    const address = services.address();

    if (address === null || !(address instanceof Object)) {
      throw new Error("Expected fixture TCP address");
    }

    const origin = `http://127.0.0.1:${address.port}`;
    const sourceHome = join(root, "source-home");
    const configs = join(root, "agents");
    const authPath = join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "auth.json");
    await access(authPath);
    await mkdir(sourceHome, { mode: 0o700 });
    await mkdir(configs, { mode: 0o700 });
    // Keep host authentication local; neither auth nor ambient config enters evidence.
    await symlink(authPath, join(sourceHome, "auth.json"));
    const executable = process.env.FACTORY_LIVE_CODEX_EXECUTABLE ?? "codex";
    const codex = { executable, mcps: { enabled: [], disabled: [] } };

    await Promise.all(
      ["software", "qa"].map(async (name) => {
        const config = await loadAgentConfig(name);

        if (name === "software") {
          // Text-only scratch fixture: never provision/read private product repositories.
          // This proves conversation continuity, not product-workspace provisioning.
          config.workspace = "scratch";
          config.invocations = { conversation: { input: "message", completion: "reply" } };
        }

        await writeFile(
          join(configs, `${name}.json`),
          JSON.stringify({
            ...config,
            // Text-only live inference needs no installed MCPs/plugins. Their
            // transport definitions are intentionally absent from this private home.
            codex: {
              ...config.codex,
              executable,
              mcps: { enabled: [], disabled: [] },
              plugins: { enabled: [], disabled: [] },
            },
          }),
        );
      }),
    );

    const environment = {
      ...process.env,
      CODEX_HOME: sourceHome,
      FACTORY_AGENT_CONFIG_ROOT: configs,
      FACTORY_AGENT_RUN_ROOT: join(root, "runs"),
    };

    client = new S3Client({
      endpoint: origin,
      region: "us-east-2",
      forcePathStyle: true,
      maxAttempts: 1,
      credentials: { accessKeyId: "synthetic", secretAccessKey: "synthetic" },
    });
    const sessions = new ConversationStore(database);
    const threads = new SlackThreadStore(database);

    const conversations = new LocalConversationRunner(
      sessions,
      new S3SessionStore("sessions", "us-east-2", client),
      environment,
    );

    const slack = new SlackClient({ botToken: "xoxb-synthetic", apiUrl: `${origin}/slack/` });
    expect(await slack.getIdentity()).toEqual({ botUserId: "UBOT", workspaceId: "T123" });
    const jev = new JevSelector({ environment, codex });
    agents = new AgentTurnRunner({ conversations });
    const executor = new SlackTurnExecutor({ agents });
    const status = new SlackTurnStatus({ client: slack });

    router = new SlackThreadRouter({
      store: threads,
      selectAgent: async (turn) => {
        const agent = await jev.select(await executor.transcript(turn));

        selections.push(agent);

        return agent;
      },
      executeTurn: (turn) => executor.executeTurn(turn),
      showProgress: (progress) => status.showProgress(progress),
      postReply: (reply) => status.postReply(reply),
    });
    const marker = `MARKER-${randomUUID()}`;

    const initial = {
      workspaceId: "T123",
      channelId: "C123",
      threadTs: "100.000001",
      ts: "100.000001",
      userId: "U123",
      text: "yo, what's up",
      eventId: "EvLive1",
      initialMention: true,
    };

    router.start();
    router.accept(initial);
    await router.drain();
    const first = threads.list().find((binding) => binding.threadTs === initial.threadTs);
    expect(first?.agentName).toBe("software");
    expect(first?.sessionRef).toBeTruthy();
    expect(first?.state).toBe("idle");
    expect(replies[0]?.get("markdown_text")?.trim()).toBeTruthy();
    router.accept({
      ...initial,
      initialMention: false,
      eventId: "EvLive2",
      ts: "100.000002",
      text: `Analyze this synthetic survey: option A received 12 votes and option B received 7 votes. Identify the option with more votes and its margin. Remember this exact marker for my next message: ${marker}. Reply A_BY_5 and nothing else now.`,
    });
    await router.drain();
    expect(replies[1]?.get("markdown_text")).toBe("A_BY_5");
    router.accept({
      ...initial,
      initialMention: false,
      eventId: "EvLive3",
      ts: "100.000003",
      text: "What exact marker did I ask you to remember? Reply only with that marker.",
    });
    await router.drain();
    const resumed = threads.list().find((binding) => binding.threadTs === initial.threadTs);
    expect(resumed?.sessionRef).toBe(first?.sessionRef);
    expect(sessions.get(v.parse(v.string(), resumed?.sessionRef))?.version).toBe(3);
    expect(replies[2]?.get("markdown_text")).toBe(marker);
    expect(selections).toEqual(["software"]);

    router.accept({
      ...initial,
      threadTs: "200.000001",
      ts: "200.000001",
      eventId: "EvLiveQA",
      text: "Explain what an accepted QA verdict means in this factory. This is a question only; do not run any checks.",
    });
    await router.drain();
    expect(selections).toEqual(["software", "qa"]);
    expect(replies[3]?.get("markdown_text")).toContain("QA conversation — no checks run.");
    expect(new TaskStore(database).getQueuedEntries()).toEqual([]);
    expect(replies.map((reply) => reply.get("channel"))).toEqual(["C123", "C123", "C123", "C123"]);
    expect(replies.map((reply) => reply.get("thread_ts"))).toEqual([
      initial.threadTs,
      initial.threadTs,
      initial.threadTs,
      "200.000001",
    ]);
    expect(statusTexts[0]).toContain("Choosing an agent");
    expect(statusTexts[1]).toContain("software");
    expect(
      statusTexts.some(
        (statusText) => statusText.includes("qa") && statusText.includes("is working"),
      ),
    ).toBe(true);
    expect(replies.every((reply) => !reply.get("markdown_text")?.startsWith("⏳"))).toBe(true);

    await testInfo.attach("live-slack-codex-receipt.json", {
      body: JSON.stringify(
        {
          boundaries: {
            slack: "local HTTP fixture and admitted events",
            s3: "local HTTP fixture",
            jev: "real Codex CLI",
            agents:
              "real Codex CLI, text-only scratch fixture without MCP/plugin selections; not proof of product-workspace provisioning",
          },
          selections,
          savedSoftwareConversation: resumed?.sessionRef,
          greetingSelectedAgent: true,
          softwareCheckpointVersion: 3,
          followupRecalledMarker: true,
          qaConversationOnly: true,
          statusTexts,
          replies: replies.map((reply) => ({
            threadTs: reply.get("thread_ts"),
            text: reply.get("markdown_text"),
          })),
        },
        null,
        2,
      ),
      contentType: "application/json",
    });
  } finally {
    router?.stop();
    agents?.stop();
    client?.destroy();
    database.$client.close();
    await new Promise<void>((resolve) => services.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});
