import {
  CommandSoftwareAgent,
  readSoftwareWorkerInput,
  runSoftwareWorker,
} from "./software-worker.ts";
import { parseCodexMcpConfiguration, parseCodexReasoningEffort } from "./codex-mcp.ts";
import { CodexSoftwareAgent } from "./codex-software-agent.ts";
import { GitHubSoftwarePublisher } from "./software-publisher.ts";
import * as v from "valibot";
import { createProductSoftwareWorkspace } from "./product-software-workspace.ts";

const agentExecutable = process.env.FACTORY_SOFTWARE_AGENT_EXECUTABLE;

const workspaceRoot = process.env.FACTORY_SOFTWARE_WORKSPACE_ROOT;

if (!workspaceRoot && !agentExecutable) {
  throw new Error(
    "FACTORY_SOFTWARE_WORKSPACE_ROOT or FACTORY_SOFTWARE_AGENT_EXECUTABLE is required",
  );
}

const agentArgs: readonly string[] = process.env.FACTORY_SOFTWARE_AGENT_ARGS
  ? v.parse(v.array(v.string()), JSON.parse(process.env.FACTORY_SOFTWARE_AGENT_ARGS))
  : [];

const mcpConfiguration = parseCodexMcpConfiguration(
  process.env.FACTORY_SOFTWARE_CODEX_ENABLED_MCPS,
  process.env.FACTORY_SOFTWARE_CODEX_DISABLED_MCPS,
);

const input = await readSoftwareWorkerInput();

const agent = workspaceRoot
  ? new CodexSoftwareAgent(
      createProductSoftwareWorkspace(workspaceRoot),
      new GitHubSoftwarePublisher(
        process.env.FACTORY_PULL_REQUEST_BASE ?? "staging",
        undefined,
        async (publication) => {
          if (!input.resultUrls.publication) {
            throw new Error("Software publication result URL is required");
          }

          const response = await fetch(input.resultUrls.publication, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(publication),
          });

          if (!response.ok) {
            throw new Error(`Coordinator rejected publication with status ${response.status}`);
          }
        },
      ),
      process.env.FACTORY_CODEX_EXECUTABLE ?? "codex",
      process.env.FACTORY_CODEX_MODEL,
      parseCodexReasoningEffort(process.env.FACTORY_CODEX_REASONING_EFFORT),
      mcpConfiguration,
    )
  : new CommandSoftwareAgent(agentExecutable ?? "", agentArgs);

await runSoftwareWorker(input, {
  agent,
  fetch,
});
