import { mkdir } from "node:fs/promises";
import * as v from "valibot";
import { createProductWorkspaceResolver } from "./product-workspace-resolver.ts";
import { CodexQaAgent } from "./codex-qa-agent.ts";
import { parseCodexMcpConfiguration, parseCodexReasoningEffort } from "./codex-mcp.ts";
import { finalizeQaArtifacts } from "./qa-artifacts.ts";
import { CommandQaAgent, readQaWorkerInput, runQaWorker } from "./qa-worker.ts";
import {
  createProductRuntimeConfiguration,
  LocalRuntimeSupervisor,
  parseRuntimeConfiguration,
} from "./runtime-supervisor.ts";

const executable = process.env.FACTORY_QA_AGENT_EXECUTABLE;

const workspaceRoot = process.env.FACTORY_QA_WORKSPACE_ROOT;

if (!workspaceRoot && !executable) {
  throw new Error("FACTORY_QA_WORKSPACE_ROOT or FACTORY_QA_AGENT_EXECUTABLE is required");
}

const args: readonly string[] = process.env.FACTORY_QA_AGENT_ARGS
  ? v.parse(v.array(v.string()), JSON.parse(process.env.FACTORY_QA_AGENT_ARGS))
  : [];

const runtimeConfiguration = process.env.FACTORY_QA_RUNTIME_CONFIG;

const agent = workspaceRoot
  ? new CodexQaAgent(
      createProductWorkspaceResolver(workspaceRoot),
      new LocalRuntimeSupervisor(
        runtimeConfiguration
          ? parseRuntimeConfiguration(runtimeConfiguration)
          : createProductRuntimeConfiguration(workspaceRoot),
      ),
      process.env.FACTORY_QA_CODEX_EXECUTABLE ?? "codex",
      process.env.FACTORY_QA_CODEX_MODEL,
      parseCodexReasoningEffort(process.env.FACTORY_QA_CODEX_REASONING_EFFORT),
      parseCodexMcpConfiguration(
        process.env.FACTORY_QA_CODEX_ENABLED_MCPS,
        process.env.FACTORY_QA_CODEX_DISABLED_MCPS,
      ),
    )
  : new CommandQaAgent(executable ?? "", args);

const input = await readQaWorkerInput();

await mkdir(input.artifactDirectory, { recursive: true });

process.env.FACTORY_QA_ARTIFACT_DIR = input.artifactDirectory;

await runQaWorker(input, {
  agent,
  fetch,
  finalizeArtifacts: finalizeQaArtifacts,
});
