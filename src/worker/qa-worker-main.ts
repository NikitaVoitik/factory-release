import * as v from "valibot";
import { CodexQaAgent } from "./codex-qa-agent.ts";
import { parseCodexMcpConfiguration } from "./codex-mcp.ts";
import { DedicatedGitRepository } from "./git-repository.ts";
import { CommandQaAgent, readQaWorkerInput, runQaWorker } from "./qa-worker.ts";

const executable = process.env.FACTORY_QA_AGENT_EXECUTABLE;

const repositoryPath = process.env.FACTORY_QA_REPOSITORY_PATH;

if (!repositoryPath && !executable) {
  throw new Error("FACTORY_QA_REPOSITORY_PATH or FACTORY_QA_AGENT_EXECUTABLE is required");
}

const args: readonly string[] = process.env.FACTORY_QA_AGENT_ARGS
  ? v.parse(v.array(v.string()), JSON.parse(process.env.FACTORY_QA_AGENT_ARGS))
  : [];

const agent = repositoryPath
  ? new CodexQaAgent(
      new DedicatedGitRepository(repositoryPath, process.env.FACTORY_QA_BASE_REF ?? "origin/main"),
      process.env.FACTORY_QA_CODEX_EXECUTABLE ?? "codex",
      process.env.FACTORY_QA_CODEX_MODEL,
      parseCodexMcpConfiguration(
        process.env.FACTORY_QA_CODEX_ENABLED_MCPS,
        process.env.FACTORY_QA_CODEX_DISABLED_MCPS,
      ),
    )
  : new CommandQaAgent(executable ?? "", args);

await runQaWorker(await readQaWorkerInput(), {
  agent,
  fetch,
});
