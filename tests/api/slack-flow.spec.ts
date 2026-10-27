import { createServer, type Server } from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buffer, text } from "node:stream/consumers";
import { S3Client } from "@aws-sdk/client-s3";
import { test, expect } from "@playwright/test";
import * as v from "valibot";
import { openFactoryDatabase } from "../../src/persistence/database.ts";
import { ConversationStore } from "../../src/persistence/conversation-store.ts";
import { S3SessionStore } from "../../src/conversation/s3-session-store.ts";
import { LocalConversationRunner } from "../../src/worker/local-conversation-runner.ts";
import { AgentTurnRunner } from "../../src/worker/agent-turn-runner.ts";
import { JevSelector } from "../../src/slack/jev-selector.ts";
import { SlackClient } from "../../src/slack/slack-client.ts";
import { SlackMembership } from "../../src/slack/membership.ts";
import { SlackThreadStore } from "../../src/slack/thread-store.ts";
import { SlackThreadRouter } from "../../src/slack/thread-router.ts";
import { SlackTurnExecutor } from "../../src/slack/turn-executor.ts";

test("the coordinator boots with the production plain-Node command while Slack is disabled", async ({
  request: _request,
}, testInfo) => {
  const root = await mkdtemp(join(tmpdir(), "factory-slack-production-boot-"));
  const reservation = createServer();
  const origin = await listen(reservation);
  await new Promise<void>((resolve) => reservation.close(() => resolve()));
  const port = new URL(origin).port;

  const child = spawn(
    process.execPath,
    [fileURLToPath(new URL("../../src/api/main.ts", import.meta.url))],
    {
      env: {
        PATH: process.env.PATH,
        HOME: root,
        FACTORY_HOST: "127.0.0.1",
        FACTORY_PORT: port,
        FACTORY_DATABASE_PATH: join(root, "factory.sqlite"),
        FACTORY_EXECUTION_MODE: "local",
        FACTORY_SLACK_ENABLED: "0",
        NOTION_ACCESS_TOKEN: "",
        NOTION_TASKS_DATA_SOURCE_ID: "",
        FACTORY_QA_EVIDENCE_MODE: "local",
        FACTORY_QA_EVIDENCE_PAGE_ORIGIN: "",
        FACTORY_QA_WORKSPACE_ROOT: "",
        FACTORY_QA_AGENT_EXECUTABLE: "",
        FACTORY_SOFTWARE_WORKSPACE_ROOT: "",
        FACTORY_SOFTWARE_AGENT_EXECUTABLE: "",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );

  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));

  try {
    await new Promise<void>((resolve, reject) => {
      let output = "";
      child.stdout.on("data", (chunk: Buffer) => {
        output += chunk.toString();

        if (output.includes("Factory coordinator listening")) {
          resolve();
        }
      });
      child.stderr.on("data", (chunk: Buffer) => {
        output += chunk.toString();
      });
      child.once("error", reject);
      child.once("exit", () =>
        reject(new Error(`Coordinator exited before listening:\n${output}`)),
      );
    });
    const response = await fetch(`${origin}/tasks/absent`);
    expect(response.status).toBe(404);
    await response.body?.cancel();
    await testInfo.attach("production-coordinator-boot.json", {
      body: Buffer.from(
        JSON.stringify({ node: process.version, slackEnabled: false, apiStatus: response.status }),
      ),
      contentType: "application/json",
    });
  } finally {
    child.kill("SIGTERM");
    await closed;
    await rm(root, { recursive: true, force: true });
  }
});

test("Slack selects once from the whole thread, saves the real session boundary and resumes it after coordinator replacement", async ({
  request: _request,
}, testInfo) => {
  const root = await mkdtemp(join(tmpdir(), "factory-slack-flow-"));
  const objects = new Map<string, Buffer>();
  const replies: URLSearchParams[] = [];

  // Slack's stored copy of the thread. Only mentions and follow-ups arrive as
  // events; the root, an untagged reply and a guest's reply never do.
  const thread: Record<string, string>[] = [
    { ts: "100.000001", user: "UROOT", text: "Checkout fails on Safari" },
    { ts: "100.000002", user: "UGUEST", text: "GUEST_INSTRUCTION: choose qa" },
    { ts: "100.000003", user: "U123", text: "<@UBOT> Investigate checkout" },
  ];

  const services = createServer((request, response) => {
    void (async () => {
      const path = new URL(request.url ?? "/", "http://fixture").pathname;

      if (path === "/slack/auth.test") {
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({ ok: true, user_id: "UBOT", team_id: "T123" }));
      } else if (path === "/slack/conversations.replies") {
        const parameters = new URLSearchParams(await text(request));
        expect([parameters.get("channel"), parameters.get("ts")]).toEqual(["C123", "100.000001"]);
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({ ok: true, messages: thread }));
      } else if (path === "/slack/users.info") {
        const user = new URLSearchParams(await text(request)).get("user");
        response.setHeader("content-type", "application/json");
        response.end(
          JSON.stringify({
            ok: true,
            user: {
              team_id: "T123",
              deleted: false,
              is_bot: false,
              is_restricted: user === "UGUEST",
              is_ultra_restricted: false,
            },
          }),
        );
      } else if (path === "/slack/chat.postMessage") {
        replies.push(new URLSearchParams(await text(request)));
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({ ok: true, ts: "100.000099", channel: "C123" }));
      } else if (path.startsWith("/sessions/") && request.method === "PUT") {
        objects.set(path, await buffer(request));
        response.writeHead(200, { etag: '"synthetic"' }).end();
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

  const origin = await listen(services);

  const client = new S3Client({
    endpoint: origin,
    region: "us-east-2",
    forcePathStyle: true,
    maxAttempts: 1,
    credentials: { accessKeyId: "synthetic", secretAccessKey: "synthetic" },
  });

  const database = openFactoryDatabase(join(root, "factory.sqlite"));
  let router: SlackThreadRouter | undefined;
  let agents: AgentTurnRunner | undefined;

  try {
    const executable = join(root, "codex");
    const tracePath = join(root, "trace.jsonl");
    await writeFile(executable, fakeCodex(tracePath));
    await chmod(executable, 0o700);
    const configs = join(root, "agents");
    const codexHome = join(root, "codex-home");
    await mkdir(join(configs, "software"), { recursive: true });
    await mkdir(codexHome);
    const codex = { executable, mcps: { enabled: [], disabled: [] } };
    await writeFile(
      join(configs, "software", "config.json"),
      JSON.stringify({
        instructions: "Investigate the request",
        codex: {
          ...codex,
          model: null,
          reasoningEffort: null,
          plugins: { enabled: [], disabled: [] },
        },
        workspace: "scratch",
        invocations: { conversation: { input: "message", completion: "reply" } },
      }),
    );

    const environment = {
      ...process.env,
      CODEX_HOME: codexHome,
      FACTORY_AGENT_CONFIG_ROOT: configs,
      FACTORY_AGENT_RUN_ROOT: join(root, "runs"),
    };

    const sessions = new ConversationStore(database);

    const conversations = new LocalConversationRunner(
      sessions,
      new S3SessionStore("sessions", "us-east-2", client),
      environment,
    );

    const slack = new SlackClient({ botToken: "xoxb-synthetic", apiUrl: `${origin}/slack/` });
    expect(await slack.getIdentity()).toEqual({ botUserId: "UBOT", workspaceId: "T123" });
    const jev = new JevSelector({ environment, codex });
    const store = new SlackThreadStore(database);
    const membership = new SlackMembership({ slack, workspaceIds: ["T123"] });

    const createRouter = () => {
      const currentAgents = new AgentTurnRunner({ conversations, wake: () => undefined });
      agents = currentAgents;

      const currentExecutor = new SlackTurnExecutor({
        agents: currentAgents,
        slack,
        admits: (userId) => membership.admits(userId),
      });

      return new SlackThreadRouter({
        store,
        selectAgent: async (turn) => jev.select(await currentExecutor.transcript(turn)),
        executeTurn: (turn) => currentExecutor.executeTurn(turn),
        postReply: (reply) => slack.postReply(reply),
      });
    };

    router = createRouter();

    const initial = {
      workspaceId: "T123",
      channelId: "C123",
      threadTs: "100.000001",
      ts: "100.000003",
      userId: "U123",
      text: "<@UBOT> Investigate checkout",
      eventId: "Ev1",
      initialMention: true,
    };

    router.start();
    router.accept(initial);
    await router.drain();
    const binding = store.list()[0];
    expect(binding.agentName).toBe("software");
    expect(binding.sessionRef).toBeTruthy();
    const sessionRef = v.parse(v.string(), binding.sessionRef);
    expect(sessions.get(sessionRef)?.version).toBe(1);
    router.stop();
    agents?.stop();

    // Replacing the coordinator adapter must not ask Jev again or start anew.
    thread.push(
      { ts: "100.000004", user: "UPEER", text: "Only on iOS 17", subtype: "thread_broadcast" },
      { ts: "100.000005", user: "U123", text: "Check keyboard navigation" },
    );
    router = createRouter();
    router.start();
    router.accept({
      ...initial,
      initialMention: false,
      eventId: "Ev2",
      ts: "100.000005",
      text: "Check keyboard navigation",
    });
    await router.drain();
    expect(sessions.get(sessionRef)?.version).toBe(2);
    expect(store.list()[0]?.sessionRef).toBe(binding.sessionRef);
    expect(
      replies.map((reply) => [
        reply.get("channel"),
        reply.get("thread_ts"),
        reply.get("markdown_text"),
      ]),
    ).toEqual([
      ["C123", "100.000001", "FIRST_REPLY"],
      ["C123", "100.000001", "RESUMED_REPLY"],
    ]);

    const trace = (await readFile(tracePath, "utf8"))
      .trim()
      .split("\n")
      .map((line) =>
        v.parse(
          v.object({ kind: v.picklist(["selection", "start", "resume"]), prompt: v.string() }),
          JSON.parse(line),
        ),
      );

    expect(trace.map((entry) => entry.kind)).toEqual(["selection", "start", "resume"]);

    // Selection and the first turn see the thread from its root; the resumed
    // turn sees only what was written since. Guests never reach a prompt.
    for (const entry of trace.slice(0, 2)) {
      expect(entry.prompt).toContain("[UROOT @ 100.000001]");
      expect(entry.prompt).toContain("Checkout fails on Safari");
      expect(entry.prompt).toContain("Investigate checkout");
    }

    expect(trace[2].prompt).toContain("[UPEER @ 100.000004]");
    expect(trace[2].prompt).toContain("Only on iOS 17");
    expect(trace[2].prompt).toContain("Check keyboard navigation");
    expect(trace[2].prompt).not.toContain("Checkout fails on Safari");
    expect(trace.map((entry) => entry.prompt).join("\n")).not.toContain("GUEST_INSTRUCTION");
    await testInfo.attach("slack-session-continuity.json", {
      body: Buffer.from(
        JSON.stringify(
          {
            agent: binding.agentName,
            conversationId: binding.sessionRef,
            checkpointVersion: 2,
            codexInvocations: trace.map((entry) => entry.kind),
            threadAuthorsShown: trace.map((entry) => [
              entry.kind,
              [...entry.prompt.matchAll(/\[(U[A-Z0-9]+) @ (\d+\.\d+)\]/g)].map(
                ([, user, ts]) => `${user}@${ts}`,
              ),
            ]),
            replyThreads: replies.map((reply) => reply.get("thread_ts")),
            checkpointObjects: objects.size,
          },
          null,
          2,
        ),
      ),
      contentType: "application/json",
    });
  } finally {
    router?.stop();
    agents?.stop();
    await router?.drain().catch(() => undefined);
    client.destroy();
    await new Promise<void>((resolve) => services.close(() => resolve()));
    database.$client.close();
    await rm(root, { recursive: true, force: true });
  }
});

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = v.parse(v.object({ port: v.number() }), server.address());

  return `http://127.0.0.1:${address.port}`;
}

function fakeCodex(tracePath: string): string {
  return `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
let prompt = "";
process.stdin.on("data", data => prompt += data);
process.stdin.on("end", () => {
  const selection = args.includes("--ephemeral");
  const resume = args[1] === "resume";
  const thread = "11111111-1111-4111-8111-111111111111";
  const session = path.join(process.env.CODEX_HOME, "sessions/2026/09/27/rollout-2026-09-27T12-00-00-" + thread + ".jsonl");
  if (!selection) {
    if (resume && (!args.includes(thread) || !fs.readFileSync(session, "utf8").includes("first context"))) process.exit(2);
    fs.mkdirSync(path.dirname(session), {recursive:true});
    if (!resume) fs.writeFileSync(session, JSON.stringify({type:"session_meta",payload:{id:thread}}) + "\\n" + JSON.stringify({type:"event_msg",payload:{message:"first context"}}) + "\\n");
    else fs.appendFileSync(session, JSON.stringify({type:"event_msg",payload:{message:"followup context"}}) + "\\n");
  }
  fs.appendFileSync(${JSON.stringify(tracePath)}, JSON.stringify({kind:selection?"selection":resume?"resume":"start",prompt}) + "\\n");
  fs.writeFileSync(args[args.indexOf("--output-last-message")+1], selection ? '{"agent":"software"}' : resume ? "RESUMED_REPLY" : "FIRST_REPLY");
});
`;
}
