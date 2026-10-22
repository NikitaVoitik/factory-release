import { createConnection } from "node:net";
import { randomUUID } from "node:crypto";
import { writeFile, rm, mkdir } from "node:fs/promises";
import { join, dirname } from "node:path";
import type { RuntimeSelection } from "../runtime-selection.ts";
import type { ResolvedRuntime } from "./runtime-policy.ts";
import * as v from "valibot";

const REPLY = v.object({
  ok: v.boolean(),
  result: v.optional(
    v.object({
      cleaned: v.optional(v.boolean()),
      jobs: v.optional(
        v.array(
          v.strictObject({
            jobId: v.string(),
            repository: v.string(),
            state: v.picklist(["starting", "running", "exited", "stopped", "unavailable"]),
            processExitCode: v.nullable(v.number()),
            oomKillCount: v.nullable(v.number()),
            oomKilled: v.nullable(v.boolean()),
          }),
        ),
      ),
    }),
  ),
});

type PrepareRequest = {
  action: "prepare";
  runId: string;
  ownerPid: number;
  workspace: string;
  client: "local" | "staging";
  backend: "local" | "staging";
  webUrl: string;
  apiUrl: string;
  signalingUrl?: string;
};

type RuntimeRequest = PrepareRequest | { action: "release"; runId: string } | { action: "status" };

async function request(socketPath: string, body: RuntimeRequest) {
  return await new Promise<v.InferOutput<typeof REPLY>["result"]>((resolve, reject) => {
    const socket = createConnection(socketPath);
    let input = "";
    socket.setTimeout(body.action === "prepare" ? 1_200_000 : 45_000, () =>
      socket.destroy(new Error("QA app helper deadline exceeded")),
    );
    socket.on("connect", () => socket.write(JSON.stringify(body) + "\n"));
    socket.on("error", reject);
    socket.on("data", (chunk) => {
      input += chunk.toString("utf8");

      if (input.length > 65_536) {
        socket.destroy(new Error("Invalid QA app helper response"));
      } else if (input.includes("\n")) {
        socket.end();
        const reply = v.parse(REPLY, JSON.parse(input.split("\n", 1)[0]));

        if (reply.ok && (body.action === "prepare" || reply.result?.cleaned === true)) {
          resolve(reply.result);
        } else {
          reject(new Error("QA app runtime preparation or cleanup failed"));
        }
      }
    });
    socket.on("end", () => {
      if (!input.includes("\n")) {
        reject(new Error("QA app helper connection closed"));
      }
    });
  });
}

export async function verifyQaAppRuntimeCleanup(
  environment: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const socket = environment.FACTORY_QA_APP_RUNTIME_SOCKET?.trim();

  if (socket) {
    await request(socket, { action: "status" });
  }
}

export class QaAppRuntime {
  private readonly socket: string;
  private readonly runId = randomUUID();
  private manifest: string | undefined;
  private readonly diagnosticsPath: string | undefined;

  constructor(socket: string, diagnosticsPath?: string) {
    this.socket = socket;
    this.diagnosticsPath = diagnosticsPath;
  }

  async prepare(
    workspace: string,
    selection: RuntimeSelection,
    runtime: ResolvedRuntime,
    helper: string,
  ): Promise<string> {
    const body: PrepareRequest = {
      action: "prepare",
      runId: this.runId,
      ownerPid: process.pid,
      workspace,
      client: selection.client,
      backend: selection.backend,
      webUrl: runtime.web.url,
      apiUrl: runtime.api.url,
    };

    if (runtime.signaling) {
      body.signalingUrl = runtime.signaling.url;
    }

    await request(this.socket, body);
    const manifest = join(workspace, `.qa-app-runtime-${this.runId}.json`);
    this.manifest = manifest;
    await writeFile(manifest, JSON.stringify({ socket: this.socket, runId: this.runId }), {
      mode: 0o400,
    });
    const command = `${process.execPath} ${helper} --manifest ${manifest}`;
    const signalingPort = runtime.signaling ? new URL(runtime.signaling.url).port : undefined;

    return [
      "Factory app runtime: prepared. These instructions supersede manual env/startup guidance.",
      `Fixed client profile: ${selection.backend}. Client .env is safe to read. All supplied .env files are immutable: do not edit, replace, delete, or override them through shell env, another env file, or container settings.`,
      "Backend snapshots remain root-private. Do not read server/parser/social-data-package .env, print env, inspect Docker, or copy credentials into logs or evidence.",
      selection.backend === "local"
        ? "Factory has started a fresh PostgreSQL database with pgvector and an isolated Redis shared by the server and parser job queues. Factory wired their addresses and credentials into the server/parser profiles. You choose candidate branches, dependency installs, migrations, seeds, builds and app commands. DB_SYNC is false; run the candidate's supported migrations before testing. These services contain no staging data, so the shared staging QA account does not exist here. Create each account you need through the candidate's supported signup. Unless a check tests signup or email verification, use a synthetic qa-<unique>@example.com address with PRODUCT_LOCAL_QA_PASSWORD: the backend request helper and Playwright login bridge authenticate only those addresses. They cannot receive mail, so mark only that account verified in this isolated database and record the step in evidence. For signup or verification checks, use a new AgentMail inbox and complete verification with the delivered code. Only Factory QA uses this AgentMail organization: if it refuses a new inbox at its inbox limit, delete the oldest inboxes this run did not create until one can be created. Never read or reuse an older inbox. If an inbox still cannot be created or delivery fails, report only those checks blocked. Delete any AgentMail inbox you created once your checks finish. A fresh database has no subscription plans, so signed-in owners are redirected to /pricing with no plan cards. After migrations, run the server's supported seeder (npm run seed:run -- --yes, through start like migrations): it adds plans and the admin account test@test.com with password \"password\" and an active Pro subscription; use it for admin and subscription-gated browser checks. The backend request helper cannot sign in as that admin; when an HTTP check needs an admin, set isAdmin on only your own qa account in this isolated database. When a check needs a non-admin subscribed account, insert one current user_subscription row linked to a seeded plan for only that account in this isolated database, log in again so its token reflects the subscription, and record the step in evidence. Never attempt Stripe checkout."
        : "Use the staging API. Factory prepared the local client's staging profile; it has created no database or Redis. Do not start a local backend.",
      ...(signalingPort
        ? [
            `Signaling is a local app like the others: its .env sets PORT=${signalingPort} and the server's per-run COLLAB_JWT_SECRET, and the local client profile points NEXT_PUBLIC_SIGNALING_URL and NEXT_PUBLIC_SIGNALING_HTTP_URL at it. Start the candidate signaling server when collaboration or realtime behaviour needs verification.`,
          ]
        : []),
      `Run app commands through: ${command} exec REPOSITORY -- COMMAND ARGUMENTS`,
      `Start a long-running app through: ${command} start REPOSITORY -- COMMAND ARGUMENTS. This returns a jobId; read sanitized logs with: ${command} logs REPOSITORY JOB_ID. Stop that repository's processes with: ${command} stop REPOSITORY.`,
      `Inspect process exit and memory kills with: ${command} job-status REPOSITORY JOB_ID. Save this receipt with startup evidence before restarting a failed app. The runner also preserves job receipts at cleanup.`,
      "Use exec only for short commands. Server migrations (ts-node type-checks the whole project), builds and app servers can run for minutes without output: run them with start, then poll job-status and read logs until the job exits. Interrupting exec terminates its command. Never start a retry while an earlier invocation in the same container may still be running; confirm with job-status that it exited, or stop that repository first. The server container has 6 GiB; when Node reports its heap limit, rerun that command with NODE_OPTIONS=--max-old-space-size=4096 and Jest with --runInBand.",
      "Run dependency installation as a separate exec command and require its exit code to be zero before starting the app. App readiness requires the selected route to finish loading and its visible controls to work in the browser; a jobId, Next.js Ready message, HTTP 200 headers or a loading shell does not complete startup verification.",
      "Commands run inside persistent per-run Node containers at /workspace/REPOSITORY, using the selected fixed env for both builds and runtime. Client, server and signaling use Node 22; parser uses Node 24. npm is available; use npx pnpm when the candidate requires pnpm. GitHub Packages auth for private @example-org packages is preconfigured for npm in the server, parser and social-data-package containers; do not add or change npm credentials. Container files under /tmp last until that app container stops. Bind servers to 0.0.0.0; only the selected localhost ports are published to the host browser.",
      `Only these ports are published: client ${new URL(runtime.web.url).port}${selection.backend === "local" ? `, API ${new URL(runtime.api.url).port}` : ""}${signalingPort ? `, signaling ${signalingPort}` : ""}. Start each app on its published port explicitly (for example next dev -p PORT -H 0.0.0.0, or the server's PORT setting); a package's default port such as 3000 or 3001 is unreachable from the browser.`,
      "Use the helper for application commands, including installs/migrations/seeds/tests; keep git source selection and browser interaction in the native agent. New container-written files may be root-owned; modify or remove them through the helper. Never use Docker directly. The helper does not fabricate third-party integrations or missing secret files: investigate and report a specific setup blocker when one is required.",
      "Factory releases app containers, env mounts, networks, caches and database volumes after this invocation or an owner-process exit. Do not put raw app output containing newly generated credentials in evidence; helper redaction covers supplied credential values, not every possible application response.",
    ].join("\n");
  }

  async release(): Promise<void> {
    try {
      const receipt = await request(this.socket, { action: "release", runId: this.runId });

      if (this.diagnosticsPath && receipt?.jobs) {
        await mkdir(dirname(this.diagnosticsPath), { recursive: true });
        await writeFile(
          this.diagnosticsPath,
          JSON.stringify({ runId: this.runId, jobs: receipt.jobs }),
          { mode: 0o600 },
        );
      }
    } finally {
      if (this.manifest) {
        await rm(this.manifest, { force: true });
      }
    }
  }
}
