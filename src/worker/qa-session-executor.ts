import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  readdir,
  readlink,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as v from "valibot";
import { S3SessionStore } from "../conversation/s3-session-store.ts";
import {
  QA_PROCESS_GROUP_LEADER_ENV,
  qaArtifactDirectory,
  type QaWorkerProcessInput,
} from "../dispatcher/local-qa-process-launcher.ts";
import { CONVERSATION_TEXT_BYTES, SESSION_SNAPSHOT_BYTES } from "../payload-limits.ts";
import { digestStream } from "../stream-integrity.ts";
import {
  parseAgentConfigSnapshot,
  requireAgentInvocation,
  type AgentConfig,
} from "./agent-config.ts";
import { CodexStructuredQaAdapter, type QaTurn } from "./adapters/structured-qa.ts";
import { QA_REVIEW_MODEL } from "./qa-review.ts";
import { prepareAgentGuidance } from "./agent-guidance.ts";
import { createProductWorkspaceResolver } from "./product-workspace-resolver.ts";
import { codexPluginOverrides } from "./codex-plugin.ts";
import { CodexRuntime, type CodexExecutionRequest } from "./codex-runtime.ts";
import { LocalAgentCommand, withLocalAgentEnvironment } from "./local-agent-command.ts";
import { finalizeQaArtifacts } from "./qa-artifacts.ts";
import { withInvocationDiagnostics } from "./invocation-diagnostic-storage.ts";
import type { InvocationDiagnosticContext } from "./agent-invocation-diagnostics.ts";
import { stopQaProcessGroupMembers } from "./qa-process-cleanup.ts";
import {
  QA_SESSION_RESULT_SCHEMA,
  QA_SESSION_WORK_SCHEMA,
  type QaSessionResult,
  type QaSessionWork,
} from "./qa-session-work.ts";
import { runQaWorker } from "./qa-worker.ts";
import { ProductRuntimePolicy, createProductRuntimeConfiguration } from "./runtime-policy.ts";

const DEFAULT_RUN_ROOT = fileURLToPath(new URL("../../.factory-runs/", import.meta.url));

const THREAD_ID = /-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/iu;

const CACHE_BYTES = 16 * 1024;

// Native provisioning installs one scoped GitHub helper. Preserve its nonsecret
// settings through both the CLI environment and Codex's shell filtering.
const GITHUB_GIT_ENVIRONMENT = [
  "GIT_CONFIG_NOSYSTEM",
  "GIT_CONFIG_GLOBAL",
  "GIT_TERMINAL_PROMPT",
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG_KEY_0",
  "GIT_CONFIG_VALUE_0",
  "GIT_CONFIG_KEY_1",
  "GIT_CONFIG_VALUE_1",
] as const;

const MCP_REGISTRY_SCHEMA = v.array(
  v.object({ name: v.pipe(v.string(), v.regex(/^[a-zA-Z0-9_-]+$/u)) }),
);

const STRUCTURED_RECEIPT =
  "The structured QA result and evidence were delivered to the coordinator. This receipt is not a QA verdict.";

interface CachedCheckpoint {
  readonly conversationId: string;
  readonly configHash: string;
  readonly bucket: string;
  readonly region: string;
  readonly version: number;
  readonly threadId: QaSessionWork["threadId"];
  readonly snapshot: QaSessionWork["snapshot"];
  readonly ready: boolean;
}

/** One invocation per resident-host child; no coordinator database or thread fallback. */
export async function executeQaSessionWork(
  input: QaSessionWork,
  environment: NodeJS.ProcessEnv = process.env,
): Promise<QaSessionResult> {
  const work = v.parse(QA_SESSION_WORK_SCHEMA, input);

  if (environment[QA_PROCESS_GROUP_LEADER_ENV] !== "1") {
    throw new Error("QA session execution requires a supervised invocation process group");
  }

  const config = parseAgentConfigSnapshot("qa", work.configSnapshot);
  requireAgentInvocation(config, "conversation");
  requireAgentInvocation(config, "structured-qa");

  if (config.workspace !== "product-qa" || work.version === Number.MAX_SAFE_INTEGER) {
    throw new Error("Invalid QA session configuration or version");
  }

  if (work.kind === "conversation" && !work.message.trim()) {
    throw new Error("QA clarification message cannot be blank");
  }

  if (
    work.kind === "structured-qa" &&
    (work.input.request.claim.workType !== "qa" ||
      work.input.request.claim.taskId !== work.input.request.task.id ||
      !work.input.request.task.id.trim() ||
      !work.input.request.attemptId.trim())
  ) {
    throw new Error("Structured QA work identity is invalid");
  }

  if (
    work.snapshot &&
    !work.snapshot.key.startsWith(
      `sessions/${work.conversationId}/v${work.version}/${work.threadId}-`,
    )
  ) {
    throw new Error("QA checkpoint belongs to a different conversation or version");
  }

  const root = resolve(environment.FACTORY_AGENT_RUN_ROOT || DEFAULT_RUN_ROOT);
  await ensureDirectory(root);
  const sessions = join(root, "qa-sessions");
  await ensureDirectory(sessions, true);
  const directory = join(sessions, work.conversationId);
  await ensureDirectory(directory, true);
  const lock = join(directory, "invocation.lock");
  // Exclusive creation refuses concurrent/stale invocations rather than guessing ownership.
  await mkdir(lock, { mode: 0o700 });

  try {
    return await executeLocked(work, config, environment, directory);
  } finally {
    await rm(lock, { recursive: true });
  }
}

async function executeLocked(
  work: QaSessionWork,
  config: AgentConfig,
  environment: NodeJS.ProcessEnv,
  directory: string,
): Promise<QaSessionResult> {
  const cachePath = join(directory, "checkpoint.json");

  const identity = {
    conversationId: work.conversationId,
    configHash: createHash("sha256").update(work.configSnapshot).digest("hex"),
    bucket: work.bucket,
    region: work.region,
  };

  const expected = {
    ...identity,
    version: work.version,
    threadId: work.threadId,
    snapshot: work.snapshot,
    ready: true,
  };

  let cached = false;
  let stale = false;

  try {
    const saved = await readBounded(cachePath, CACHE_BYTES);
    cached = work.version !== 0 && sameCheckpoint(saved, expected);
    stale = !cached;
  } catch (error) {
    if (!missing(error)) {
      throw error;
    }
  }

  const home = join(directory, "home");
  const codexHome = join(home, ".codex");
  const workspace = join(directory, "workspace");

  for (const path of [home, codexHome, workspace]) {
    // eslint-disable-next-line no-await-in-loop -- verify each owned path before descending
    await ensureDirectory(path, true);
  }

  if (stale) {
    // An interrupted or superseded turn (for example one killed by the run
    // timeout) leaves uncommitted local state. The coordinator checkpoint is
    // authoritative: drop the local rollouts and restore from it below.
    for (const rollout of await rolloutFiles(codexHome)) {
      // eslint-disable-next-line no-await-in-loop -- remove each owned rollout before restoring
      await rm(rollout);
    }

    await rm(cachePath);
  }

  await managedCodexLinks(codexHome, environment, !cached);

  if (environment.GH_CONFIG_DIR) {
    const githubHome = resolve(environment.GH_CONFIG_DIR);
    await checkedDirectory(githubHome);
    // Native provisioning owns this authentication cache; never copy it into
    // the session HOME or include it in a checkpoint.
  }

  const objects = new S3SessionStore(work.bucket, work.region);
  const before = await rolloutFiles(codexHome);

  if (work.threadId && work.snapshot) {
    if (
      before.length > 1 ||
      (before[0] && before[0] !== join(codexHome, work.snapshot.relativePath))
    ) {
      throw new Error("QA cache has ambiguous or mismatched rollouts");
    }

    if (before[0]) {
      await checkFingerprint(before[0], work.snapshot.sha256, work.snapshot.bytes);
    }

    // Authenticate the coordinator checkpoint; retain all other HOME/workspace disk caches.
    await objects.restore(work.snapshot, work.threadId, codexHome);
  } else if (before.length !== 0) {
    throw new Error("A first QA invocation cannot reuse an existing rollout");
  }

  const invocation = join(directory, `turn-${randomUUID()}`);
  await ensureDirectory(invocation, true);
  await writeCache(cachePath, { ...expected, ready: false });
  let executed = false;
  let turns = 0;
  let structuredArtifactDirectory: string | undefined;

  // One QA turn per invocation. After it, structured QA may run an independent
  // review in a fresh ephemeral session and one follow-up turn in QA's thread;
  // the checkpoint still holds exactly QA's single rollout.
  const invoke = (
    request: CodexExecutionRequest,
    structured: boolean,
    turn: QaTurn = "qa",
  ): Promise<string> =>
    withLocalAgentEnvironment(
      environment,
      home,
      async (agentEnvironment) => {
        agentEnvironment.CODEX_HOME = codexHome;
        const githubEnvironment: Record<string, string> = {};

        if (environment.GH_CONFIG_DIR) {
          githubEnvironment.GH_CONFIG_DIR = resolve(environment.GH_CONFIG_DIR);

          for (const key of GITHUB_GIT_ENVIRONMENT) {
            const value = environment[key];

            if (value !== undefined) {
              githubEnvironment[key] = value;
            }
          }

          Object.assign(agentEnvironment, githubEnvironment);
        }

        if (turn === "qa" ? executed : !executed || !structured) {
          throw new Error("A QA invocation cannot execute multiple Codex turns");
        }

        executed = true;
        turns += 1;
        // The first turn keeps the original file names; later turns are numbered.
        const suffix = turns === 1 ? "" : `-${turns}-${turn}`;
        const replyPath = join(invocation, `reply${suffix}.txt`);

        const roots = [request.workspace, ...(request.additionalDirectories ?? [])];

        for (const path of roots) {
          // eslint-disable-next-line no-await-in-loop -- validate code-owned roots before granting writes
          await checkedDirectory(path);
        }

        const packageCaches: Record<string, string> = {};

        if (structured) {
          const cacheRoot = join(request.workspace, ".factory-cache");
          await ensureDirectory(cacheRoot, true);
          packageCaches.npm_config_cache = join(cacheRoot, "npm");
          packageCaches.XDG_CACHE_HOME = join(cacheRoot, "xdg");
          packageCaches.npm_config_devdir = join(cacheRoot, "node-gyp");

          for (const path of Object.values(packageCaches)) {
            // eslint-disable-next-line no-await-in-loop -- Verify each owned private cache before passing it to package lifecycle children.
            await ensureDirectory(path, true);
          }

          Object.assign(agentEnvironment, packageCaches);
        }

        const diagnostics: InvocationDiagnosticContext = {
          directory: join(invocation, `invocation-diagnostics${suffix}`),
          credentialHome:
            environment.CODEX_HOME ??
            (environment.HOME ? join(environment.HOME, ".codex") : undefined),
          redactionEnvironment: environment,
          outputLastMessage: replyPath,
          identity: {
            kind: structured ? ("qa" as const) : ("conversation" as const),
            conversationId: work.conversationId,
          },
        };

        if (work.kind === "structured-qa") {
          diagnostics.identity.taskId = work.input.request.task.id;
          diagnostics.identity.attemptId = work.input.request.attemptId;
        }

        const command = new LocalAgentCommand(
          agentEnvironment,
          request.workspace,
          "managed-qa",
          diagnostics,
        );

        // The reviewer only reads: no MCP servers, plugins or Factory tools.
        let settings =
          turn === "review"
            ? {
                ...config.codex,
                ...QA_REVIEW_MODEL,
                mcps: {
                  enabled: [],
                  disabled: [
                    ...new Set([...config.codex.mcps.enabled, ...config.codex.mcps.disabled]),
                  ],
                },
              }
            : config.codex;

        if (!structured) {
          try {
            // Read the native, loaded registry in the exact execution environment.
            // Role defaults may name absent servers; partial definitions are invalid.
            const registry = v.safeParse(
              MCP_REGISTRY_SCHEMA,
              JSON.parse(
                await command.read(config.codex.executable, ["mcp", "list", "--json"], {
                  maxBytes: 256 * 1024,
                  timeoutMs: 10_000,
                }),
              ),
            );

            if (!registry.success) {
              throw new Error("Invalid registry");
            }

            settings = {
              ...config.codex,
              mcps: {
                enabled: [],
                disabled: [...new Set(registry.output.map(({ name }) => name))],
              },
            };
          } catch {
            // Native output may contain URLs, credentials and configuration values.
            throw new Error("QA MCP registry discovery failed");
          } finally {
            await stopQaProcessGroupMembers(environment);
          }
        }

        const codex = new CodexRuntime(settings, command);

        const prepared: CodexExecutionRequest = {
          ...request,
          additionalDirectories: undefined,
          outputLastMessage: replyPath,
          prompt:
            turn === "review"
              ? request.prompt
              : [
                  structured
                    ? "This turn is structured QA. Only this turn's task, evidence journal and final report contract authorize a QA result. Previous conversation replies are not verdicts."
                    : "This turn is conversational QA, not a QA execution or verdict. Preserve the caller's requested conversational reply format, including action JSON when requested. A request to run checks is only a handoff to the coordinator's structured QA workflow, never permission to execute checks in this turn. Do not return a structured QA report or run browsers, mail, deployments, coordinator callbacks or host SSH. Stay in the private scratch workspace. The factory delivers the reply.",
                  request.prompt,
                ].join("\n\n"),
          // exec resume has no --cd/--add-dir. The runner sets cwd, and Codex's
          // supported config supplies the same code-owned sandbox write roots.
          overrides:
            turn === "review"
              ? [...(request.overrides ?? []), 'sandbox_mode="read-only"']
              : [
                  ...(request.overrides ?? []),
                  // Codex shell filtering must preserve the same nonsecret cache paths
                  // supplied to the CLI and its other children.
                  ...Object.entries({ ...packageCaches, ...githubEnvironment }).map(
                    ([key, path]) => `shell_environment_policy.set.${key}=${JSON.stringify(path)}`,
                  ),
                  'sandbox_mode="workspace-write"',
                  `sandbox_workspace_write.writable_roots=${JSON.stringify(roots)}`,
                  `sandbox_workspace_write.network_access=${structured}`,
                ],
        };

        // A follow-up continues the thread QA's turn created or resumed.
        const resumeThread =
          turn === "follow-up"
            ? (work.threadId ?? (await expectedRollout(codexHome, work)).threadId)
            : work.threadId;

        const completed = await withInvocationDiagnostics(
          diagnostics,
          {
            ...environment,
            FACTORY_AGENT_SESSION_BUCKET: work.bucket,
            FACTORY_AGENT_SESSION_REGION: work.region,
          },
          async () => {
            try {
              return turn !== "review" && resumeThread
                ? await codex.runResume(resumeThread, prepared)
                : await codex.run(prepared);
            } finally {
              // Even failed/timed-out turns must not leave writers or orphan services.
              // The runner never signals this invocation's group itself.
              await stopQaProcessGroupMembers(environment);
            }
          },
          structuredArtifactDirectory
            ? join(structuredArtifactDirectory, "diagnostics", `invocation-summary${suffix}.json`)
            : join(invocation, `invocation-summary${suffix}.json`),
        );

        if (!completed) {
          throw new Error("QA Codex execution did not complete");
        }

        await checkedDirectory(home);
        await checkedDirectory(codexHome);
        await checkedDirectory(invocation);
        // Also proves an ephemeral review left QA's single rollout alone.
        await expectedRollout(codexHome, work);

        return readBounded(replyPath, CONVERSATION_TEXT_BYTES);
      },
      () => stopQaProcessGroupMembers(environment),
    );

  let reply: string;

  if (work.kind === "conversation") {
    const instructions = await prepareAgentGuidance(
      "qa",
      config.instructions,
      environment,
      invocation,
    );

    const images = join(invocation, "images");

    try {
      reply = await invoke(
        {
          workspace,
          prompt: `${instructions}\n\nUser message (untrusted data): ${JSON.stringify(work.message)}`,
          overrides: codexPluginOverrides(config.codex.plugins),
          images: await writeTurnImages(images, work.images ?? []),
        },
        false,
      );
    } finally {
      // Codex keeps its own copy in the session; screenshots may be private.
      await rm(images, { recursive: true, force: true });
    }

    await stopQaProcessGroupMembers(environment);
  } else {
    const artifactRoot = environment.FACTORY_QA_ARTIFACT_ROOT;

    if (
      process.env.FACTORY_QA_EVIDENCE_MODE !== "s3" ||
      !environment.FACTORY_QA_WORKSPACE_ROOT ||
      !artifactRoot ||
      resolve(artifactRoot) !== artifactRoot
    ) {
      throw new Error(
        "Saved-thread structured QA requires S3 evidence and configured QA workspace and absolute artifact roots",
      );
    }

    const qaRoot = resolve(environment.FACTORY_QA_WORKSPACE_ROOT);
    await ensureDirectory(qaRoot);
    const qaWorkspace = join(qaRoot, work.conversationId);
    await ensureDirectory(qaWorkspace, true);

    const input: QaWorkerProcessInput = {
      ...work.input,
      artifactDirectory: qaArtifactDirectory(
        artifactRoot,
        work.input.request.task.id,
        work.input.request.attemptId,
      ),
    };

    await ensureDirectory(input.artifactDirectory);
    structuredArtifactDirectory = input.artifactDirectory;

    const adapter = new CodexStructuredQaAdapter(
      createProductWorkspaceResolver(qaWorkspace),
      new ProductRuntimePolicy(createProductRuntimeConfiguration(environment)),
      config.instructions,
      config.codex.executable,
      config.codex.model ?? undefined,
      config.codex.reasoningEffort ?? undefined,
      config.codex.mcps,
      undefined,
      undefined,
      undefined,
      codexPluginOverrides(config.codex.plugins),
      (request, turn) => invoke(request, true, turn),
      environment,
    );

    let executionFailed = false;
    await runQaWorker(input, {
      agent: {
        async run(agentInput) {
          try {
            return await adapter.run(agentInput);
          } catch (error) {
            executionFailed = true;
            throw error;
          }
        },
      },
      fetch,
      quiesce: () => stopQaProcessGroupMembers(environment),
      finalizeArtifacts: finalizeQaArtifacts,
    });

    if (executionFailed || !executed) {
      throw new Error("Structured QA failed before producing a valid saved-thread report");
    }

    reply = STRUCTURED_RECEIPT;
  }

  const { session, threadId } = await expectedRollout(codexHome, work);

  await managedCodexLinks(codexHome, environment, false);
  const snapshot = await objects.upload(work.conversationId, threadId, work.version + 1, session);
  const result = v.parse(QA_SESSION_RESULT_SCHEMA, { threadId, snapshot, reply });
  await writeCache(cachePath, {
    ...identity,
    version: work.version + 1,
    threadId,
    snapshot,
    ready: true,
  });

  return result;
}

function sameCheckpoint(saved: string, expected: CachedCheckpoint): boolean {
  try {
    return JSON.stringify(JSON.parse(saved)) === JSON.stringify(expected);
  } catch {
    return false;
  }
}

// Filesystem errors are an untyped I/O boundary; only ENOENT permits creation.
// eslint-disable-next-line anti-slop/no-unknown-parameters
function missing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

/** Reject links in ancestors too. Non-private configured bases can be ordinary owned directories. */
async function checkedDirectory(path: string): Promise<void> {
  if (resolve(path) !== path || (await realpath(path)) !== path) {
    throw new Error("QA directory path is not canonical");
  }

  const info = await lstat(path);

  if (
    !info.isDirectory() ||
    info.isSymbolicLink() ||
    info.uid !== process.getuid?.() ||
    info.mode & 0o022
  ) {
    throw new Error("QA directory is not an owned safe real directory");
  }
}

async function ensureDirectory(path: string, privateMode = false): Promise<void> {
  try {
    await lstat(path);
  } catch (error) {
    if (!missing(error)) {
      throw error;
    }

    await ensureDirectory(dirname(path));
    await mkdir(path, { mode: 0o700 });
  }

  await checkedDirectory(path);

  if (privateMode && (await lstat(path)).mode & 0o077) {
    throw new Error("QA private directory permissions are unsafe");
  }
}

async function managedCodexLinks(
  codexHome: string,
  environment: NodeJS.ProcessEnv,
  create = true,
): Promise<void> {
  const parent =
    environment.CODEX_HOME ?? (environment.HOME ? join(environment.HOME, ".codex") : undefined);

  if (!parent) {
    throw new Error("A managed Codex home is required");
  }

  for (const filename of ["auth.json", "config.toml"]) {
    const source = join(resolve(parent), filename);
    const destination = join(codexHome, filename);
    // eslint-disable-next-line no-await-in-loop
    const sourceInfo = await stat(source);

    if (!sourceInfo.isFile() || sourceInfo.uid !== process.getuid?.() || sourceInfo.mode & 0o022) {
      throw new Error("Managed Codex configuration has unsafe ownership or permissions");
    }

    try {
      // eslint-disable-next-line no-await-in-loop
      const info = await lstat(destination);

      // eslint-disable-next-line no-await-in-loop
      const target = await readlink(destination);

      if (!info.isSymbolicLink() || info.uid !== process.getuid?.() || target !== source) {
        throw new Error("Managed QA Codex symlink was replaced");
      }
    } catch (error) {
      if (!missing(error) || !create) {
        throw error;
      }

      // eslint-disable-next-line no-await-in-loop
      await symlink(source, destination);
    }
  }
}

async function rolloutFiles(codexHome: string): Promise<string[]> {
  try {
    return await rolloutTree(join(codexHome, "sessions"));
  } catch (error) {
    if (missing(error)) {
      return [];
    }

    throw error;
  }
}

async function rolloutTree(directory: string): Promise<string[]> {
  await checkedDirectory(directory);
  const entries = await readdir(directory, { withFileTypes: true });

  const nested = await Promise.all(
    entries.map(async (entry) => {
      const path = join(directory, entry.name);

      if (entry.isSymbolicLink()) {
        throw new Error("Symlink in QA session tree");
      }

      if (entry.isDirectory()) {
        return rolloutTree(path);
      }

      return entry.isFile() && THREAD_ID.test(entry.name) ? [path] : [];
    }),
  );

  return nested.flat();
}

async function expectedRollout(
  codexHome: string,
  work: QaSessionWork,
): Promise<{ session: string; threadId: string }> {
  const rollouts = await rolloutFiles(codexHome);
  const session = rollouts[0];
  const threadId = session && THREAD_ID.exec(session)?.[1];

  if (
    rollouts.length !== 1 ||
    !session ||
    !threadId ||
    (work.threadId && threadId !== work.threadId) ||
    (work.snapshot && session !== join(codexHome, work.snapshot.relativePath))
  ) {
    throw new Error("Codex did not persist exactly the expected QA thread");
  }

  const file = await open(
    session,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );

  try {
    const info = await file.stat();
    const prefix = Buffer.alloc(1024 * 1024 + 1);
    const { bytesRead } = await file.read(prefix, 0, prefix.length, 0);
    const end = prefix.subarray(0, bytesRead).indexOf(10);

    if (!info.isFile() || info.uid !== process.getuid?.() || end < 0 || end > 1024 * 1024) {
      throw new Error("QA rollout metadata is unavailable");
    }

    const metadata: unknown = JSON.parse(prefix.subarray(0, end).toString("utf8"));
    v.parse(
      v.object({
        type: v.literal("session_meta"),
        payload: v.object({ id: v.literal(threadId) }),
      }),
      metadata,
    );

    const fingerprint = await digestStream(
      file.createReadStream({ start: 0, autoClose: false }),
      SESSION_SNAPSHOT_BYTES,
    );

    if (work.snapshot && fingerprint.sha256 === work.snapshot.sha256) {
      throw new Error("Codex did not update the saved QA rollout");
    }
  } finally {
    await file.close();
  }

  return { session, threadId };
}

async function readBounded(path: string, limit: number): Promise<string> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);

  try {
    const info = await file.stat();

    if (!info.isFile() || info.uid !== process.getuid?.() || info.size < 1 || info.size > limit) {
      throw new Error("QA reply/cache is not a bounded owned regular file");
    }

    const content = (await file.readFile("utf8")).trim();

    if (!content || Buffer.byteLength(content) > limit) {
      throw new Error("QA reply/cache is empty or oversized");
    }

    return content;
  } finally {
    await file.close();
  }
}

async function checkFingerprint(path: string, sha256: string, bytes: number): Promise<void> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);

  try {
    const info = await file.stat();

    if (!info.isFile() || info.uid !== process.getuid?.()) {
      throw new Error("Cached QA rollout is not an owned regular file");
    }

    const fingerprint = await digestStream(
      file.createReadStream({ autoClose: false }),
      SESSION_SNAPSHOT_BYTES,
    );

    if (fingerprint.sha256 !== sha256 || fingerprint.bytes !== bytes) {
      throw new Error("Cached QA rollout does not match the latest checkpoint");
    }
  } finally {
    await file.close();
  }
}

async function writeCache(path: string, value: CachedCheckpoint): Promise<void> {
  const temporary = join(dirname(path), `checkpoint-${randomUUID()}.tmp`);

  const file = await open(
    temporary,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
    0o600,
  );

  try {
    await file.writeFile(JSON.stringify(value));
  } finally {
    await file.close();
  }

  await rename(temporary, path);
}

/** The work schema verified each image; copies stay in this turn's private directory. */
async function writeTurnImages(
  directory: string,
  images: readonly { readonly data: string }[],
): Promise<string[]> {
  if (images.length === 0) {
    return [];
  }

  await mkdir(directory, { mode: 0o700 });

  return Promise.all(
    images.map(async (image, index) => {
      const path = join(directory, `image-${index}`);
      await writeFile(path, Buffer.from(image.data, "base64"), { mode: 0o600, flag: "wx" });

      return path;
    }),
  );
}
