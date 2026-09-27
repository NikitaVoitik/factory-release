import { parseArgs } from "node:util";
import { S3Client } from "@aws-sdk/client-s3";
import { S3SessionStore } from "../conversation/s3-session-store.ts";
import { openFactoryDatabase } from "../persistence/database.ts";
import { ConversationStore } from "../persistence/conversation-store.ts";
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

  if ((action !== "start" && action !== "continue") || !agentOrConversationId) {
    throw new Error(
      "Usage: factory agent conversation <start|continue> <name-or-id> --message-file <path>",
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

  if (Buffer.byteLength(message, "utf8") > 64 * 1024) {
    throw new Error("Conversation message is too large");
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
