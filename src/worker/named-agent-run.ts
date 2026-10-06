import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, mkdtemp, open, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CONVERSATION_TEXT_BYTES } from "../payload-limits.ts";
import { loadAgentConfig, requireAgentInvocation } from "./agent-config.ts";
import { prepareAgentGuidance } from "./agent-guidance.ts";
import { createProductWorkspaceResolver } from "./product-workspace-resolver.ts";
import { codexPluginOverrides } from "./codex-plugin.ts";
import { CodexRuntime } from "./codex-runtime.ts";
import { withInvocationDiagnostics } from "./invocation-diagnostic-storage.ts";
import { withLocalAgentEnvironment, LocalAgentCommand } from "./local-agent-command.ts";

const DEFAULT_RUN_ROOT = fileURLToPath(new URL("../../.factory-runs/", import.meta.url));

export interface NamedAgentResult {
  readonly reply: string;
  readonly artifactPath: string;
}

/**
 * A message invocation has its own config snapshot and run directory. The
 * structured QA and software workflows keep their own completion contracts.
 */
export async function runNamedAgent(
  name: string,
  message: string,
  environment: NodeJS.ProcessEnv = process.env,
): Promise<NamedAgentResult> {
  const config = await loadAgentConfig(
    name,
    environment.FACTORY_AGENT_CONFIG_ROOT
      ? resolve(environment.FACTORY_AGENT_CONFIG_ROOT)
      : undefined,
  );

  requireAgentInvocation(config, "conversation");

  if (!message.trim()) {
    throw new Error("An agent message cannot be blank");
  }

  const root = resolve(environment.FACTORY_AGENT_RUN_ROOT || DEFAULT_RUN_ROOT);
  await mkdir(root, { recursive: true, mode: 0o700 });
  const runDirectory = await mkdtemp(join(root, `${name}-`));

  try {
    const workspace = join(runDirectory, "workspace");
    await mkdir(workspace, { mode: 0o700 });

    if (config.workspace === "product-software") {
      await createProductWorkspaceResolver(workspace).prepare();
    }

    // Scratch and QA message invocations keep this empty private workspace;
    // only the structured QA worker uses the real deployment checkout.
    const artifactPath = join(runDirectory, "reply.txt");

    const instructions = await prepareAgentGuidance(
      name,
      config.instructions,
      environment,
      runDirectory,
    );

    const completed = await withLocalAgentEnvironment(
      environment,
      runDirectory,
      async (agentEnvironment) => {
        const diagnosticsRoot = join(root, "invocation-diagnostics");

        const context = {
          directory: join(diagnosticsRoot, `named-agent-${randomUUID()}`),
          identity: { kind: "named-agent" as const },
          outputLastMessage: artifactPath,
        };

        return withInvocationDiagnostics(context, environment, (diagnostics) =>
          new CodexRuntime(
            config.codex,
            new LocalAgentCommand(agentEnvironment, undefined, "standalone", diagnostics),
          ).run({
            workspace,
            prompt: [
              instructions,
              "",
              "Respond to this local message using the prepared workspace:",
              "<message>",
              message.trim(),
              "</message>",
              "",
              "Factory-specific boundaries:",
              "- Do not commit, push, merge, open pull requests, or update Notion.",
              "- Leave any changes in this run's private workspace and describe the outcome in the reply.",
            ].join("\n"),
            outputLastMessage: artifactPath,
            ephemeral: true,
            overrides: codexPluginOverrides(config.codex.plugins),
          }),
        );
      },
    );

    if (!completed) {
      throw new Error(`Agent ${name} failed before producing a reply`);
    }

    const file = await open(artifactPath, constants.O_RDONLY | constants.O_NOFOLLOW);

    try {
      const fileInfo = await file.stat();

      if (!fileInfo.isFile() || fileInfo.size > CONVERSATION_TEXT_BYTES) {
        throw new Error(`Agent ${name} returned an invalid or oversized reply`);
      }

      const reply = (await file.readFile("utf8")).trim();

      if (!reply) {
        throw new Error(`Agent ${name} returned an empty reply`);
      }

      return { reply, artifactPath };
    } finally {
      await file.close();
    }
  } catch (error) {
    await rm(runDirectory, { recursive: true, force: true });
    throw error;
  }
}
