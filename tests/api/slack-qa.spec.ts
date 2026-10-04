import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import { test, expect } from "@playwright/test";
import * as v from "valibot";
import { S3Client } from "@aws-sdk/client-s3";
import { digestAttemptCredential } from "../../src/attempt-credential.ts";
import { createCoordinatorServer } from "../../src/api/coordinator-server.ts";
import { openFactoryDatabase } from "../../src/persistence/database.ts";
import { TaskStore } from "../../src/persistence/task-store.ts";
import { ConversationStore } from "../../src/persistence/conversation-store.ts";
import { S3SessionStore } from "../../src/conversation/s3-session-store.ts";
import { LocalConversationRunner } from "../../src/worker/local-conversation-runner.ts";
import { AgentTurnRunner } from "../../src/worker/agent-turn-runner.ts";
import { QaTurnWorkflow } from "../../src/worker/qa-turn-workflow.ts";
import { SlackTurnExecutor } from "../../src/slack/turn-executor.ts";
import { SlackThreadStore } from "../../src/slack/thread-store.ts";
import { SlackThreadRouter } from "../../src/slack/thread-router.ts";
import { finalizeQaArtifacts } from "../../src/worker/qa-artifacts.ts";
import { S3QaEvidenceVerifier } from "../../src/worker/qa-evidence-verifier.ts";

test("Slack QA clarifies in a saved conversation and checkpoints verified regular QA before returning its public report", async ({
  request: _request,
}, testInfo) => {
  const root = await mkdtemp(join(tmpdir(), "factory-slack-qa-flow-"));
  const database = openFactoryDatabase(":memory:");
  const store = new TaskStore(database);
  const objects = new Map<string, Buffer>();

  const s3 = createServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://fixture").pathname;
    const object = objects.get(path);

    if (request.method === "PUT" && path.startsWith("/sessions/")) {
      void buffer(request).then((body) => {
        objects.set(path, body);

        return response.writeHead(200).end();
      });
    } else if (request.method === "GET" && object) {
      response.writeHead(200, { "content-length": object.length }).end(object);
    } else {
      response.writeHead(404).end();
    }
  });

  const origin = await listen(s3);

  const client = new S3Client({
    endpoint: origin,
    region: "us-east-2",
    forcePathStyle: true,
    maxAttempts: 1,
    credentials: { accessKeyId: "synthetic", secretAccessKey: "synthetic" },
  });

  const verifier = new S3QaEvidenceVerifier("evidence", client);
  let entered!: () => void;

  const queued = new Promise<void>((resolve) => {
    entered = resolve;
  });

  const executable = join(root, "codex");
  const tracePath = join(root, "trace.jsonl");
  await writeFile(executable, fakeQaCodex(tracePath));
  await chmod(executable, 0o700);
  const configs = join(root, "agents");
  const codexHome = join(root, "codex-home");
  await mkdir(join(configs, "qa"), { recursive: true });
  await mkdir(codexHome);
  await writeFile(
    join(configs, "qa/config.json"),
    JSON.stringify({
      instructions: "Clarify the QA environment before admitting checks.",
      codex: {
        executable,
        mcps: { enabled: [], disabled: [] },
        model: null,
        reasoningEffort: null,
        plugins: { enabled: [], disabled: [] },
      },
      workspace: "scratch",
      invocations: { conversation: { input: "message", completion: "reply" } },
    }),
  );
  const sessions = new ConversationStore(database);

  const conversations = new LocalConversationRunner(
    sessions,
    new S3SessionStore("sessions", "us-east-2", client),
    {
      ...process.env,
      CODEX_HOME: codexHome,
      FACTORY_AGENT_CONFIG_ROOT: configs,
      FACTORY_AGENT_RUN_ROOT: join(root, "runs"),
    },
  );

  const agents = new AgentTurnRunner({
    conversations,
    qa: new QaTurnWorkflow(store, { bucket: "evidence", origin: "https://evidence.example" }),
    wake: entered,
  });

  const executor = new SlackTurnExecutor({ agents });

  const replies: string[] = [];
  const threads = new SlackThreadStore(database);

  const router = new SlackThreadRouter({
    store: threads,
    selectAgent: async () => "qa",
    executeTurn: (turn) => executor.executeTurn(turn),
    postReply: async ({ text }) => {
      replies.push(text);
    },
  });

  const api = createCoordinatorServer(
    store,
    undefined,
    undefined,
    undefined,
    () => agents.notifyProgress(),
    verifier,
  );

  try {
    const apiOrigin = await listen(api);
    router.start();

    const initial = {
      workspaceId: "T123",
      channelId: "C123",
      threadTs: "100.000001",
      ts: "100.000001",
      userId: "U123",
      text: "QA the configured deployment",
      eventId: "EvQA",
      initialMention: true,
    };

    router.accept(initial);
    await router.drain();
    expect(replies).toHaveLength(1);
    expect(replies[0]).toContain("QA conversation — no checks run");
    expect(replies[0]).toContain("Which environment?");
    expect(
      store.reserveNextWorkOrder("premature-attempt", digestAttemptCredential("qa-token"), "qa"),
    ).toBeNull();
    const sessionRef = v.parse(v.string(), threads.list()[0]?.sessionRef);
    expect(sessions.get(sessionRef)?.version).toBe(1);
    router.accept({
      ...initial,
      initialMention: false,
      eventId: "EvQA-followup",
      ts: "100.000002",
      text: "Use the staging deployment",
    });
    await queued;

    const request = store.reserveNextWorkOrder(
      "qa-attempt",
      digestAttemptCredential("qa-token"),
      "qa",
    );

    if (!request) {
      throw new Error("No regular QA work order");
    }

    expect(request.claim.workType).toBe("qa");
    expect(request.task.source).toBe("agent");
    expect(request.task.sourceId).toBe(sessionRef);
    expect(sessions.get(sessionRef)?.version).toBe(2);
    expect(replies).toHaveLength(1);
    const resultUrl = `${apiOrigin}/tasks/${request.task.id}/qa-attempts/${request.attemptId}/blocked`;
    const artifactDirectory = join(root, "evidence");

    const finalized = await finalizeQaArtifacts(
      {
        request,
        authorization: { bearerToken: "qa-token" },
        runtimeSelection: { client: "staging", backend: "staging" },
        artifactDirectory,
        resultUrls: { blocked: resultUrl, passed: resultUrl, failed: resultUrl },
      },
      {
        outcome: "blocked",
        summary: "Synthetic deployment is unavailable",
        blockingReason: "Deployment cannot be reached",
        checks: [],
        repositories: [],
      },
      new Date("2026-09-30T12:00:00Z"),
      {},
    );

    const manifest = await readFile(join(artifactDirectory, "manifest.json"));
    const digest = createHash("sha256").update(manifest).digest("hex");
    const prefix = `qa/${request.task.id}/${request.attemptId}/${digest}-11111111-1111-4111-8111-111111111111/`;

    await Promise.all(
      ["manifest.json", ...Object.keys(finalized.manifest.reportFiles)].map(async (file) => {
        objects.set(`/evidence/${prefix}${file}`, await readFile(join(artifactDirectory, file)));
      }),
    );

    const report = {
      ...finalized.deliveryReport,
      evidencePackage: {
        status: finalized.deliveryReport.evidencePackage.status,
        warnings: finalized.deliveryReport.evidencePackage.warnings,
        manifestRef: { bucket: "evidence", key: `${prefix}manifest.json`, sha256: digest },
      },
    };

    const submit = () =>
      fetch(resultUrl, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer qa-token" },
        body: JSON.stringify(report),
      });

    const markdown = await readFile(join(artifactDirectory, "report.md"));
    objects.delete(`/evidence/${prefix}report.md`);
    const rejected = await submit();
    expect(rejected.status).toBe(503);
    await rejected.body?.cancel();
    expect(replies).toHaveLength(1);
    expect(sessions.get(sessionRef)?.version).toBe(2);
    objects.set(`/evidence/${prefix}report.md`, markdown);
    const accepted = await submit();
    expect(accepted.status).toBe(200);
    await accepted.body?.cancel();
    await router.drain();
    expect(replies).toHaveLength(2);
    expect(replies[1]).toContain(`https://evidence.example/${prefix}report.md`);
    expect(replies[1]).toContain("Synthetic deployment is unavailable");
    expect(replies[1]).not.toContain("UNTRUSTED_OUTCOME_REPLY");
    expect(threads.list()[0]?.sessionRef).toBe(sessionRef);
    expect(sessions.get(sessionRef)?.version).toBe(3);
    const checkpointKey = v.parse(v.string(), sessions.get(sessionRef)?.snapshot.key);
    const checkpoint = objects.get(`/sessions/${checkpointKey}`)?.toString("utf8");
    expect(checkpoint).toContain(`https://evidence.example/${prefix}report.md`);
    expect(checkpoint).toContain("Synthetic deployment is unavailable");

    const trace = v.parse(
      v.array(v.object({ kind: v.picklist(["clarify", "run", "record"]), prompt: v.string() })),
      (await readFile(tracePath, "utf8"))
        .trim()
        .split("\n")
        .map((line) => {
          const decoded: unknown = JSON.parse(line);

          return decoded;
        }),
    );

    expect(trace.map((entry) => entry.kind)).toEqual(["clarify", "run", "record"]);
    expect(trace[1]?.prompt).toContain("Use the staging deployment");
    expect(trace[2]?.prompt).toContain(`https://evidence.example/${prefix}report.md`);
    const download = await fetch(`${origin}/evidence/${prefix}report.md`);
    expect(download.status).toBe(200);
    expect(await download.text()).toContain("Synthetic deployment is unavailable");
    expect(store.getPendingNotionStatusUpdates()).toEqual([]);
    expect(store.getTaskQueueEntries(request.task.id).map((entry) => entry.workType)).toEqual([
      "qa",
    ]);
    await testInfo.attach("slack-qa-report-delivery.json", {
      body: Buffer.from(
        JSON.stringify(
          {
            taskId: request.task.id,
            conversationId: sessionRef,
            conversationBoundary: "real LocalConversationRunner with synthetic Codex and S3 HTTP",
            clarificationReply: replies[0],
            workOrderAfterClarification: false,
            checkpointVersion: sessions.get(sessionRef)?.version,
            checkpointContainsAuthoritativeReport: true,
            codexInvocations: trace.map((entry) => entry.kind),
            finalReply: replies[1],
            attemptId: request.attemptId,
            rejectedMissingEvidence: rejected.status,
            acceptedVerifiedEvidence: accepted.status,
            publicReport: `https://evidence.example/${prefix}report.md`,
            anonymousFixtureDownload: download.status,
            notionUpdates: 0,
          },
          null,
          2,
        ),
      ),
      contentType: "application/json",
    });
  } finally {
    router.stop();
    agents.stop();
    await router.drain().catch(() => undefined);
    await new Promise<void>((resolve) => api.close(() => resolve()));
    client.destroy();
    await new Promise<void>((resolve) => s3.close(() => resolve()));
    database.$client.close();
    await rm(root, { recursive: true, force: true });
  }
});

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = v.parse(v.object({ port: v.number() }), server.address());

  return `http://127.0.0.1:${address.port}`;
}

function fakeQaCodex(tracePath: string): string {
  return `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
let prompt = "";
process.stdin.on("data", data => prompt += data);
process.stdin.on("end", () => {
  const resume = args[1] === "resume";
  const thread = "11111111-1111-4111-8111-111111111111";
  const session = path.join(process.env.CODEX_HOME, "sessions/2026/09/27/rollout-2026-09-27T12-00-00-" + thread + ".jsonl");
  let kind = "clarify";
  if (resume) {
    if (!args.includes(thread) || !fs.readFileSync(session, "utf8").includes("clarification context")) process.exit(2);
    kind = fs.readFileSync(session, "utf8").includes("admitted staging context") ? "record" : "run";
  }
  fs.mkdirSync(path.dirname(session), {recursive:true});
  if (!resume) fs.writeFileSync(session, JSON.stringify({type:"session_meta",payload:{id:thread}}) + "\\n" + JSON.stringify({type:"event_msg",payload:{message:"clarification context"}}) + "\\n");
  else fs.appendFileSync(session, JSON.stringify({type:"event_msg",payload:{message:kind === "run" ? "admitted staging context" : prompt}}) + "\\n");
  fs.appendFileSync(${JSON.stringify(tracePath)}, JSON.stringify({kind,prompt}) + "\\n");
  const reply = kind === "clarify" ? {action:"reply",reply:"Which environment?",task:null} : kind === "run" ? {action:"run",reply:null,task:{title:"Verify the configured deployment",description:"QA the staging deployment",pullRequests:[]}} : "UNTRUSTED_OUTCOME_REPLY";
  fs.writeFileSync(args[args.indexOf("--output-last-message")+1], typeof reply === "string" ? reply : JSON.stringify(reply));
});
`;
}
