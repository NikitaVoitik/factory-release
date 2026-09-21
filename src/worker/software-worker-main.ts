import {
  CommandSoftwareAgent,
  readSoftwareWorkerInput,
  runSoftwareWorker,
} from "./software-worker.ts";
import { parseCodexMcpConfiguration } from "./codex-mcp.ts";
import { CodexSoftwareAgent } from "./codex-software-agent.ts";
import { DedicatedGitRepository } from "./git-repository.ts";
import { GitHubSoftwarePublisher } from "./software-publisher.ts";
import * as v from "valibot";

const agentExecutable = process.env.FACTORY_SOFTWARE_AGENT_EXECUTABLE;

const repositoryPath = process.env.FACTORY_SOFTWARE_REPOSITORY_PATH;

if (!repositoryPath && !agentExecutable) {
  throw new Error(
    "FACTORY_SOFTWARE_REPOSITORY_PATH or FACTORY_SOFTWARE_AGENT_EXECUTABLE is required",
  );
}

const agentArgs: readonly string[] = process.env.FACTORY_SOFTWARE_AGENT_ARGS
  ? v.parse(v.array(v.string()), JSON.parse(process.env.FACTORY_SOFTWARE_AGENT_ARGS))
  : [];

const mcpConfiguration = parseCodexMcpConfiguration(
  process.env.FACTORY_SOFTWARE_CODEX_ENABLED_MCPS,
  process.env.FACTORY_SOFTWARE_CODEX_DISABLED_MCPS,
);

const agent = repositoryPath
  ? new CodexSoftwareAgent(
      new DedicatedGitRepository(
        repositoryPath,
        process.env.FACTORY_SOFTWARE_BASE_REF ?? "origin/main",
      ),
      new GitHubSoftwarePublisher(process.env.FACTORY_PULL_REQUEST_BASE ?? "staging"),
      process.env.FACTORY_CODEX_EXECUTABLE ?? "codex",
      process.env.FACTORY_CODEX_MODEL,
      mcpConfiguration,
    )
  : new CommandSoftwareAgent(agentExecutable ?? "", agentArgs);

await runSoftwareWorker(await readSoftwareWorkerInput(), {
  agent,
  fetch,
});
