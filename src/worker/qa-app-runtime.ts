import { createConnection } from "node:net";
import { randomUUID } from "node:crypto";
import { writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import type { RuntimeSelection } from "../runtime-selection.ts";
import type { ResolvedRuntime } from "./runtime-policy.ts";
import * as v from "valibot";

const REPLY = v.object({
  ok: v.boolean(),
  result: v.optional(v.object({ cleaned: v.optional(v.boolean()) })),
});

type RuntimeRequest =
  | {
      action: "prepare";
      runId: string;
      ownerPid: number;
      workspace: string;
      client: "local" | "staging";
      backend: "local" | "staging";
      webUrl: string;
      apiUrl: string;
    }
  | { action: "release"; runId: string }
  | { action: "status" };

async function request(socketPath: string, body: RuntimeRequest): Promise<void> {
  await new Promise<void>((resolve, reject) => {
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
        // The root service exposes only a boolean receipt to this caller.
        const reply = v.parse(REPLY, JSON.parse(input.split("\n", 1)[0]));

        if (reply.ok && (body.action === "prepare" || reply.result?.cleaned === true)) {
          resolve();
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

  constructor(socket: string) {
    this.socket = socket;
  }

  async prepare(
    workspace: string,
    selection: RuntimeSelection,
    runtime: ResolvedRuntime,
    helper: string,
  ): Promise<string> {
    await request(this.socket, {
      action: "prepare",
      runId: this.runId,
      ownerPid: process.pid,
      workspace,
      client: selection.client,
      backend: selection.backend,
      webUrl: runtime.web.url,
      apiUrl: runtime.api.url,
    });
    const manifest = join(workspace, `.qa-app-runtime-${this.runId}.json`);
    this.manifest = manifest;
    await writeFile(manifest, JSON.stringify({ socket: this.socket, runId: this.runId }), {
      mode: 0o400,
    });
    const command = `${process.execPath} ${helper} --manifest ${manifest}`;

    return [
      "Factory app runtime: prepared. These instructions supersede manual env/startup guidance.",
      `Fixed client profile: ${selection.backend}. Client .env is safe to read. All supplied .env files are immutable: do not edit, replace, delete, or override them through shell env, another env file, or container settings.`,
      "Backend snapshots remain root-private. Do not read server/parser/social-data-package .env, print env, inspect Docker, or copy credentials into logs or evidence.",
      selection.backend === "local"
        ? "Factory has started a fresh PostgreSQL database with pgvector and two isolated Redis caches. Factory wired their addresses and credentials into the server/parser profiles. You choose candidate branches, dependency installs, migrations, seeds, builds and app commands. DB_SYNC is false; run the candidate's supported migrations before testing. These services contain no staging data."
        : "Use the staging API. Factory prepared the local client's staging profile; it has created no database or Redis. Do not start a local backend.",
      `Run app commands through: ${command} exec REPOSITORY -- COMMAND ARGUMENTS`,
      `Start a long-running app through: ${command} start REPOSITORY -- COMMAND ARGUMENTS. This returns a jobId; read sanitized logs with: ${command} logs REPOSITORY JOB_ID. Stop that repository's processes with: ${command} stop REPOSITORY.`,
      "Commands run inside persistent per-run Node containers at /workspace/REPOSITORY, using the selected fixed env for both builds and runtime. Server/client use Node 22; parser uses Node 24. npm is available; use npx pnpm when the candidate requires pnpm. Container files under /tmp last until that app container stops. Bind servers to 0.0.0.0; only the selected localhost ports are published to the host browser.",
      "Use the helper for application commands, including installs/migrations/seeds/tests; keep git source selection and browser interaction in the native agent. New container-written files may be root-owned; modify or remove them through the helper. Never use Docker directly. The helper does not fabricate third-party integrations or missing secret files: investigate and report a specific setup blocker when one is required.",
      "Factory releases app containers, env mounts, networks, caches and database volumes after this invocation or an owner-process exit. Do not put raw app output containing newly generated credentials in evidence; helper redaction covers supplied credential values, not every possible application response.",
    ].join("\n");
  }

  async release(): Promise<void> {
    try {
      await request(this.socket, { action: "release", runId: this.runId });
    } finally {
      if (this.manifest) {
        await rm(this.manifest, { force: true });
      }
    }
  }
}
