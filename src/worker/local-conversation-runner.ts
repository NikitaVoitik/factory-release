import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readdir, symlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CONVERSATION_TEXT_BYTES } from "../payload-limits.ts";
import type { ConversationStore } from "../persistence/conversation-store.ts";
import type { S3SessionStore, StoredSessionFile } from "../conversation/s3-session-store.ts";
import {
  loadAgentConfig,
  parseAgentConfigSnapshot,
  requireAgentInvocation,
  type AgentConfig,
} from "./agent-config.ts";
import { prepareAgentGuidance } from "./agent-guidance.ts";
import { createProductWorkspaceResolver } from "./product-workspace-resolver.ts";
import { codexPluginOverrides } from "./codex-plugin.ts";
import { CodexRuntime } from "./codex-runtime.ts";
import type { InvocationDiagnosticContext } from "./agent-invocation-diagnostics.ts";
import { withInvocationDiagnostics } from "./invocation-diagnostic-storage.ts";
import { LocalAgentCommand, withLocalAgentEnvironment } from "./local-agent-command.ts";

const DEFAULT_RUN_ROOT = fileURLToPath(new URL("../../.factory-runs/", import.meta.url));

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

const THREAD_ID = /-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/iu;

export interface ConversationTurnResult {
  readonly conversationId: string;
  readonly reply: string;
  readonly artifactPath: string;
  readonly version: number;
}

/**
 * Local process adapter for a versioned conversation turn. The coordinator
 * owns SQLite; an EC2 launcher can use the same store and S3 contract later.
 */
export class LocalConversationRunner {
  private readonly store: ConversationStore;
  private readonly objects: S3SessionStore;
  private readonly environment: NodeJS.ProcessEnv;

  constructor(
    store: ConversationStore,
    objects: S3SessionStore,
    environment: NodeJS.ProcessEnv = process.env,
  ) {
    this.store = store;
    this.objects = objects;
    this.environment = environment;
  }

  async start(name: string, message: string): Promise<ConversationTurnResult> {
    requireMessage(message);

    const config = await loadAgentConfig(
      name,
      this.environment.FACTORY_AGENT_CONFIG_ROOT
        ? resolve(this.environment.FACTORY_AGENT_CONFIG_ROOT)
        : undefined,
    );

    requireAgentInvocation(config, "conversation");

    const conversationId = randomUUID();
    const configSnapshot = JSON.stringify(config);

    const { threadId, snapshot, reply, artifactPath, version } = await executeConversationStart(
      { conversationId, agentName: name, configSnapshot, message },
      this.objects,
      this.environment,
    );

    this.store.create(conversationId, name, threadId, configSnapshot, snapshot);

    return { conversationId, reply, artifactPath, version };
  }

  async continue(
    conversationId: string,
    message: string,
    expectedAgentName?: string,
  ): Promise<ConversationTurnResult> {
    requireMessage(message);

    if (expectedAgentName !== undefined) {
      const saved = this.store.get(conversationId);

      if (!saved) {
        throw new Error("Conversation does not exist");
      }

      if (saved.agentName !== expectedAgentName) {
        throw new Error(
          `Conversation belongs to agent ${saved.agentName}, not ${expectedAgentName}`,
        );
      }
    }

    const claimId = randomUUID();
    const record = this.store.claim(conversationId, claimId);

    try {
      const { snapshot, reply, artifactPath } = await executeConversationResume(
        { ...record, conversationId, message },
        this.objects,
        this.environment,
      );

      this.store.complete(conversationId, claimId, snapshot);

      return {
        conversationId,
        reply,
        artifactPath,
        version: record.version + 1,
      };
    } catch (error) {
      this.store.block(conversationId, claimId);
      throw error;
    }
  }
}

export interface ConversationStartWork {
  readonly conversationId: string;
  readonly agentName: string;
  readonly configSnapshot: string;
  readonly message: string;
}

/** Execute and upload the first turn without accessing the coordinator's conversation store. */
export async function executeConversationStart(
  input: ConversationStartWork,
  objects: S3SessionStore,
  environment: NodeJS.ProcessEnv = process.env,
): Promise<{
  threadId: string;
  snapshot: StoredSessionFile;
  reply: string;
  artifactPath: string;
  version: 1;
}> {
  if (!UUID.test(input.conversationId)) {
    throw new Error("Invalid conversation UUID");
  }

  const config = parseAgentConfigSnapshot(input.agentName, input.configSnapshot);
  requireAgentInvocation(config, "conversation");
  requireMessage(input.message);
  const preparation = new ConversationPreparation(environment);
  const workspace = await preparation.prepareWorkspace(input.conversationId, config);
  const turn = await preparation.prepareTurn(input.conversationId);

  const instructions = await prepareAgentGuidance(
    input.agentName,
    config.instructions,
    environment,
    turn.runDirectory,
  );

  const completed = await withLocalAgentEnvironment(
    environment,
    turn.runDirectory,
    async (agentEnvironment) => {
      const context = conversationDiagnostics(environment, input.conversationId, turn.replyPath);

      agentEnvironment.CODEX_HOME = turn.codexHome;

      return withInvocationDiagnostics(context, environment, (diagnostics) =>
        new CodexRuntime(
          config.codex,
          new LocalAgentCommand(agentEnvironment, workspace, "standalone", diagnostics),
        ).run({
          workspace,
          prompt: [
            instructions,
            "",
            "Respond to the message using the prepared workspace:",
            "<message>",
            input.message.trim(),
            "</message>",
            "",
            "Keep any Git-backed work you want to retain on GitHub. Never save credentials or browser state.",
          ].join("\n"),
          outputLastMessage: turn.replyPath,
          overrides: codexPluginOverrides(config.codex.plugins),
        }),
      );
    },
  );

  if (!completed) {
    throw new Error("Codex failed before completing the first conversation turn");
  }

  const reply = await readReply(turn.replyPath);
  const session = await findSession(turn.codexHome);
  const threadId = threadIdFromPath(session);
  const snapshot = await objects.upload(input.conversationId, threadId, 1, session);

  return { threadId, snapshot, reply, artifactPath: turn.replyPath, version: 1 };
}

export class ConversationPreparation {
  private readonly environment: NodeJS.ProcessEnv;

  constructor(environment: NodeJS.ProcessEnv = process.env) {
    this.environment = environment;
  }

  async prepareWorkspace(conversationId: string, config: AgentConfig): Promise<string> {
    const directory = await this.directory(conversationId);
    const workspace = join(directory, "workspace");

    try {
      const existing = await lstat(workspace);

      if (!existing.isDirectory() || existing.isSymbolicLink()) {
        throw new Error("Unsafe conversation workspace");
      }

      return workspace;
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
        throw error;
      }
    }

    if (config.workspace === "product-software") {
      await createProductWorkspaceResolver(workspace).prepare();
    } else if (config.workspace === "scratch" || config.workspace === "product-qa") {
      // QA conversations are clarifications, never accepted QA runs. Only the
      // structured worker gets the deployment checkout and evidence contract.
      await mkdir(workspace, { mode: 0o700 });
    } else {
      throw new Error("No conversational workspace adapter is registered for this agent");
    }

    return workspace;
  }

  private async directory(conversationId: string): Promise<string> {
    const root = resolve(this.environment.FACTORY_AGENT_RUN_ROOT || DEFAULT_RUN_ROOT);
    const conversations = join(root, "conversations");
    await mkdir(conversations, { recursive: true, mode: 0o700 });
    const directory = join(conversations, conversationId);
    await mkdir(directory, { recursive: true, mode: 0o700 });

    if (!(await lstat(directory)).isDirectory()) {
      throw new Error("Unsafe conversation directory");
    }

    return directory;
  }

  async prepareTurn(conversationId: string): Promise<{
    readonly codexHome: string;
    readonly replyPath: string;
    readonly runDirectory: string;
  }> {
    const directory = await this.directory(conversationId);
    const turnDirectory = await mkdtemp(join(directory, "turn-"));
    const codexHome = join(turnDirectory, "codex-home");
    await mkdir(codexHome, { mode: 0o700 });

    const parentHome =
      this.environment.CODEX_HOME ??
      (this.environment.HOME ? join(this.environment.HOME, ".codex") : undefined);

    if (!parentHome) {
      throw new Error("CODEX_HOME or HOME is required for a conversation");
    }

    for (const filename of ["auth.json", "config.toml"]) {
      const source = join(parentHome, filename);

      try {
        // Authentication and installed MCP definitions stay on this machine;
        // only files below codexHome/sessions/ can be uploaded to S3.
        // eslint-disable-next-line no-await-in-loop
        await lstat(source);
        // eslint-disable-next-line no-await-in-loop
        await symlink(source, join(codexHome, filename));
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
          throw error;
        }
      }
    }

    return {
      codexHome,
      replyPath: join(turnDirectory, "reply.txt"),
      runDirectory: turnDirectory,
    };
  }
}

export interface ConversationResumeWork {
  readonly conversationId: string;
  readonly threadId: string;
  readonly version: number;
  readonly agentName: string;
  readonly configSnapshot: string;
  readonly snapshot: StoredSessionFile;
  readonly message: string;
}

export async function executeConversationResume(
  work: ConversationResumeWork,
  objects: S3SessionStore,
  environment: NodeJS.ProcessEnv = process.env,
): Promise<{ snapshot: StoredSessionFile; reply: string; artifactPath: string }> {
  requireMessage(work.message);
  const config = parseAgentConfigSnapshot(work.agentName, work.configSnapshot);
  requireAgentInvocation(config, "conversation");
  const preparation = new ConversationPreparation(environment);
  const workspace = await preparation.prepareWorkspace(work.conversationId, config);
  const turn = await preparation.prepareTurn(work.conversationId);
  await objects.restore(work.snapshot, work.threadId, turn.codexHome);

  const instructions = await prepareAgentGuidance(
    work.agentName,
    config.instructions,
    environment,
    turn.runDirectory,
  );

  const completed = await withLocalAgentEnvironment(
    environment,
    turn.runDirectory,
    async (agentEnvironment) => {
      const context = conversationDiagnostics(environment, work.conversationId, turn.replyPath);

      agentEnvironment.CODEX_HOME = turn.codexHome;

      return withInvocationDiagnostics(context, environment, (diagnostics) =>
        new CodexRuntime(
          config.codex,
          new LocalAgentCommand(agentEnvironment, workspace, "standalone", diagnostics),
        ).runResume(work.threadId, {
          workspace,
          prompt: [
            instructions,
            "Continue this conversation using the restored Codex session:",
            "<message>",
            work.message.trim(),
            "</message>",
            "Keep any Git-backed work you want to retain on GitHub.",
          ].join("\n"),
          outputLastMessage: turn.replyPath,
          overrides: codexPluginOverrides(config.codex.plugins),
        }),
      );
    },
  );

  if (!completed) {
    throw new Error("Codex failed before completing the resumed conversation turn");
  }

  const reply = await readReply(turn.replyPath);
  const session = await findSession(turn.codexHome);

  if (threadIdFromPath(session) !== work.threadId) {
    throw new Error("Codex resumed a different conversation");
  }

  const snapshot = await objects.upload(
    work.conversationId,
    work.threadId,
    work.version + 1,
    session,
  );

  return { snapshot, reply, artifactPath: turn.replyPath };
}

function conversationDiagnostics(
  environment: NodeJS.ProcessEnv,
  conversationId: string,
  replyPath: string,
): InvocationDiagnosticContext {
  const root = resolve(environment.FACTORY_AGENT_RUN_ROOT || DEFAULT_RUN_ROOT);
  const diagnosticsRoot = join(root, "invocation-diagnostics");

  return {
    directory: join(diagnosticsRoot, `conversation-${randomUUID()}`),
    identity: { kind: "conversation", conversationId },
    outputLastMessage: replyPath,
    // The per-turn CODEX_HOME deliberately symlinks installed authentication.
    // Collect credentials from the installed home, never follow the turn's links.
    credentialHome:
      environment.CODEX_HOME ?? (environment.HOME ? join(environment.HOME, ".codex") : undefined),
  };
}

function requireMessage(message: string): void {
  if (!message.trim()) {
    throw new Error("Conversation message cannot be blank");
  }
}

function threadIdFromPath(path: string): string {
  const id = THREAD_ID.exec(path)?.[1];

  if (!id) {
    throw new Error("Codex did not persist a valid thread ID");
  }

  return id;
}

async function findSession(codexHome: string): Promise<string> {
  const sessions = join(codexHome, "sessions");

  const entries = (await readdir(sessions, { recursive: true })).filter((entry) =>
    THREAD_ID.test(entry),
  );

  if (entries.length !== 1) {
    throw new Error("Expected one persisted Codex session file");
  }

  const entry = entries[0];

  if (!entry) {
    throw new Error("Codex session file is unavailable");
  }

  return join(sessions, entry);
}

async function readReply(path: string): Promise<string> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);

  try {
    const information = await file.stat();

    if (!information.isFile() || information.size > CONVERSATION_TEXT_BYTES) {
      throw new Error("Agent reply is not a bounded regular file");
    }

    const reply = (await file.readFile("utf8")).trim();

    if (!reply) {
      throw new Error("Codex returned an empty reply");
    }

    return reply;
  } finally {
    await file.close();
  }
}
