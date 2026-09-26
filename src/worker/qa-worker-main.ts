import { mkdir } from "node:fs/promises";
import * as v from "valibot";
import { loadAgentConfig } from "./agent-config.ts";
import { createProductWorkspaceResolver } from "./product-workspace-resolver.ts";
import { CodexQaAgent } from "./codex-qa-agent.ts";
import { finalizeQaArtifacts } from "./qa-artifacts.ts";
import { CommandQaAgent, readQaWorkerInput, runQaWorker } from "./qa-worker.ts";
import { stopQaProcessGroupMembers } from "./qa-process-cleanup.ts";
import { ProductRuntimePolicy, createProductRuntimeConfiguration } from "./runtime-policy.ts";

const executable = process.env.FACTORY_QA_AGENT_EXECUTABLE;

const workspaceRoot = process.env.FACTORY_QA_WORKSPACE_ROOT;

if (!workspaceRoot && !executable) {
  throw new Error("FACTORY_QA_WORKSPACE_ROOT or FACTORY_QA_AGENT_EXECUTABLE is required");
}

const args: readonly string[] = process.env.FACTORY_QA_AGENT_ARGS
  ? v.parse(v.array(v.string()), JSON.parse(process.env.FACTORY_QA_AGENT_ARGS))
  : [];

const qaConfig = workspaceRoot ? await loadAgentConfig("qa") : null;

const agent =
  workspaceRoot && qaConfig
    ? new CodexQaAgent(
        createProductWorkspaceResolver(workspaceRoot),
        new ProductRuntimePolicy(createProductRuntimeConfiguration()),
        qaConfig.instructions,
        qaConfig.codex.executable,
        qaConfig.codex.model ?? undefined,
        qaConfig.codex.reasoningEffort ?? undefined,
        qaConfig.codex.mcps,
      )
    : new CommandQaAgent(executable ?? "", args);

const input = await readQaWorkerInput();

await mkdir(input.artifactDirectory, { recursive: true });

process.env.FACTORY_QA_ARTIFACT_DIR = input.artifactDirectory;

await runQaWorker(input, {
  agent,
  fetch,
  quiesce: stopQaProcessGroupMembers,
  finalizeArtifacts: finalizeQaArtifacts,
});
