import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { S3Client } from "@aws-sdk/client-s3";
import {
  ConversationTurnCoordinator,
  createConversationCoordinatorServer,
} from "../api/conversation-turn-coordinator.ts";
import { S3SessionStore } from "../conversation/s3-session-store.ts";
import { CONVERSATION_TEXT_BYTES } from "../payload-limits.ts";
import { openFactoryDatabase } from "../persistence/database.ts";
import { ConversationStore } from "../persistence/conversation-store.ts";
import { TaskStore } from "../persistence/task-store.ts";
import {
  LocalConversationRunner,
  type ConversationTurnResult,
} from "../worker/local-conversation-runner.ts";

export async function runConversationCli(
  args: readonly string[],
  readFile: (path: string) => string,
  write: (output: string) => void,
): Promise<void> {
  const [action, agentOrConversationId, ...options] = args;

  if (action === "status") {
    if (!agentOrConversationId || options.length > 0) {
      throw new Error("Usage: factory agent conversation status <conversation-id>");
    }

    const current = inspectConversation(agentOrConversationId);
    write(`Conversation: ${current.id}`);
    write(`Status: ${current.status}`);
    write(`Checkpoint version: ${current.version}`);
    write(`Claim: ${current.claimId ?? "none"}`);

    return;
  }

  if (action === "recover") {
    if (!agentOrConversationId) {
      throw new Error("Recover requires a conversation ID");
    }

    const { values } = parseArgs({
      args: options,
      options: {
        "expected-version": { type: "string" },
        "expected-claim-id": { type: "string" },
        "acknowledge-interruption": { type: "boolean" },
      },
      strict: true,
    });

    const version = Number(values["expected-version"]);

    if (
      !values["acknowledge-interruption"] ||
      !values["expected-version"] ||
      !values["expected-claim-id"] ||
      !/^[1-9]\d*$/u.test(values["expected-version"]) ||
      !Number.isSafeInteger(version)
    ) {
      throw new Error(
        "Recover requires --expected-version <number> --expected-claim-id <uuid> --acknowledge-interruption",
      );
    }

    const recovered = recoverConversation(
      agentOrConversationId,
      version,
      values["expected-claim-id"],
    );

    write(`Conversation: ${recovered.id}`);
    write(`Recovered last committed checkpoint: v${recovered.version}`);
    write(
      "An interrupted turn may have had external side effects; this is not an automatic replay.",
    );

    return;
  }

  if (
    (action !== "start" && action !== "continue" && action !== "remote-continue") ||
    !agentOrConversationId
  ) {
    throw new Error(
      "Usage: factory agent conversation <start|continue|remote-continue> <name-or-id> --message-file <path>",
    );
  }

  const { values } = parseArgs({
    args: options,
    options: { "message-file": { type: "string" } },
    strict: true,
  });

  if (!values["message-file"]) {
    throw new Error("Conversation requires --message-file <path>");
  }

  const message = readFile(values["message-file"]);

  if (Buffer.byteLength(message, "utf8") > CONVERSATION_TEXT_BYTES) {
    throw new Error("Conversation message is too large");
  }

  if (action === "remote-continue") {
    const result = await runRemoteContinuation(agentOrConversationId, message);
    write(result.reply);
    write(`Conversation: ${agentOrConversationId}`);
    write(`Checkpoint version: ${result.version}`);

    return;
  }

  const { conversationId, reply, artifactPath, version } = await runConversationCommand(
    action,
    agentOrConversationId,
    message,
  );

  write(reply);
  write(`Conversation: ${conversationId}`);
  write(`Checkpoint version: ${version}`);
  write(`Local reply artifact: ${artifactPath}`);
}

/**
 * Locally launches a separate worker through the same authenticated HTTP
 * boundary that a future EC2 launcher will use. The coordinator is the only
 * process with SQLite access; the worker receives its credential over stdin.
 */
async function runRemoteContinuation(
  conversationId: string,
  message: string,
  environment: NodeJS.ProcessEnv = process.env,
): Promise<{ readonly reply: string; readonly version: number }> {
  const bucket = environment.FACTORY_AGENT_SESSION_BUCKET;
  const region = environment.FACTORY_AGENT_SESSION_REGION;

  if (!bucket || !region) {
    throw new Error("FACTORY_AGENT_SESSION_BUCKET and FACTORY_AGENT_SESSION_REGION are required");
  }

  const database = openFactoryDatabase(environment.FACTORY_DATABASE_PATH ?? "factory.sqlite");
  const client = new S3Client({ region });
  const store = new ConversationStore(database);

  const coordinator = new ConversationTurnCoordinator(
    store,
    new S3SessionStore(bucket, region, client),
  );

  const server = createConversationCoordinatorServer(new TaskStore(database), coordinator);
  let activeClaimId: string | undefined;

  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();

    if (address === null || !(address instanceof Object)) {
      throw new Error("Coordinator did not acquire a local TCP address");
    }

    const coordinatorUrl = `http://127.0.0.1:${address.port}`;
    const claim = coordinator.begin(conversationId, message);
    activeClaimId = claim.claimId;
    const expectedVersion = store.get(conversationId)?.version;

    const child = spawn(
      process.execPath,
      [fileURLToPath(new URL("../worker/remote-conversation-worker-main.ts", import.meta.url))],
      {
        env: remoteWorkerEnvironment(environment),
        stdio: ["pipe", "ignore", "ignore"],
      },
    );

    child.stdin.on("error", () => undefined);
    child.stdin.end(
      JSON.stringify({
        coordinatorUrl,
        conversationId,
        claimId: claim.claimId,
        bearerToken: claim.bearerToken,
        bucket,
        region,
        runRoot: environment.FACTORY_AGENT_RUN_ROOT,
      }),
    );

    const exitCode = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });

    const reply = coordinator.takeResult(claim.claimId);
    const updated = store.get(conversationId);

    // The worker can exit nonzero after losing a committed completion's
    // response. The coordinator's checkpoint and receipt are authoritative.
    if (
      reply !== null &&
      updated?.status === "idle" &&
      updated.version === (expectedVersion ?? 0) + 1
    ) {
      return { reply, version: updated.version };
    }

    if (updated?.status === "idle") {
      throw new Error("Turn committed but its reply is unavailable; inspect status, do not replay");
    }

    throw new Error(
      exitCode === 0
        ? "Worker exited without committing its checkpoint"
        : "Remote conversation turn failed; inspect its claim before recovery",
    );
  } catch (error) {
    if (activeClaimId) {
      const current = store.get(conversationId);

      if (current?.status === "running" && current.claimId === activeClaimId) {
        store.block(conversationId, activeClaimId);
      }
    }

    throw error;
  } finally {
    if (server.listening) {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }

    database.$client.close();
    client.destroy();
  }
}

function remoteWorkerEnvironment(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const worker: NodeJS.ProcessEnv = {};

  const base = [
    "PATH",
    "HOME",
    "USER",
    "LOGNAME",
    "LANG",
    "LC_ALL",
    "TERM",
    "SSL_CERT_FILE",
    "CODEX_HOME",
    "FACTORY_AGENT_ALLOW_ENV",
  ];

  const forwarded = new Set([
    ...base,
    ...Object.keys(source).filter((name) => name.startsWith("AWS_")),
    ...(source.FACTORY_AGENT_ALLOW_ENV ?? "").split(",").filter(Boolean),
  ]);

  for (const name of forwarded) {
    if (source[name] !== undefined) {
      worker[name] = source[name];
    }
  }

  return worker;
}

/**
 * Local coordinator entrypoint. Future EC2 workers must claim and complete
 * against the coordinator; they must not open independent SQLite databases.
 */
export async function runConversationCommand(
  action: "start" | "continue",
  agentOrConversationId: string,
  message: string,
  environment: NodeJS.ProcessEnv = process.env,
): Promise<ConversationTurnResult> {
  const bucket = environment.FACTORY_AGENT_SESSION_BUCKET;
  const region = environment.FACTORY_AGENT_SESSION_REGION;

  if (!bucket || !region) {
    throw new Error("FACTORY_AGENT_SESSION_BUCKET and FACTORY_AGENT_SESSION_REGION are required");
  }

  const database = openFactoryDatabase(environment.FACTORY_DATABASE_PATH ?? "factory.sqlite");
  const client = new S3Client({ region });

  try {
    const runner = new LocalConversationRunner(
      new ConversationStore(database),
      new S3SessionStore(bucket, region, client),
      environment,
    );

    return action === "start"
      ? await runner.start(agentOrConversationId, message)
      : await runner.continue(agentOrConversationId, message);
  } finally {
    client.destroy();
    database.$client.close();
  }
}

function recoverConversation(
  conversationId: string,
  version: number,
  expectedClaimId: string,
  environment: NodeJS.ProcessEnv = process.env,
) {
  const database = openFactoryDatabase(environment.FACTORY_DATABASE_PATH ?? "factory.sqlite");

  try {
    const store = new ConversationStore(database);

    return store.recover(conversationId, version, expectedClaimId);
  } finally {
    database.$client.close();
  }
}

function inspectConversation(conversationId: string, environment: NodeJS.ProcessEnv = process.env) {
  const database = openFactoryDatabase(environment.FACTORY_DATABASE_PATH ?? "factory.sqlite");

  try {
    const current = new ConversationStore(database).get(conversationId);

    if (!current) {
      throw new Error("Conversation not found");
    }

    return current;
  } finally {
    database.$client.close();
  }
}
