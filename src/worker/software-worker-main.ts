import {
  CommandSoftwareAgent,
  readSoftwareWorkerInput,
  runSoftwareWorker,
} from "./software-worker.ts";
import { loadAgentConfig, requireAgentInvocation } from "./agent-config.ts";
import { CodexStructuredSoftwareAdapter } from "./adapters/structured-software.ts";
import { codexPluginOverrides } from "./codex-plugin.ts";
import { GitHubSoftwarePublisher } from "./software-publisher.ts";
import * as v from "valibot";
import {
  createProductSoftwareWorkspace,
  withPrivateSoftwareWorkspace,
} from "./product-software-workspace.ts";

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

const input = await readSoftwareWorkerInput();

const softwareConfig = workspaceRoot ? await loadAgentConfig("software") : null;

if (softwareConfig) {
  requireAgentInvocation(softwareConfig, "structured-software");
}

if (workspaceRoot && softwareConfig) {
  await withPrivateSoftwareWorkspace(workspaceRoot, async (path) => {
    const agent = new CodexStructuredSoftwareAdapter(
      createProductSoftwareWorkspace(path),
      new GitHubSoftwarePublisher(undefined, async (publication) => {
        if (!input.resultUrls.publication) {
          throw new Error("Software publication result URL is required");
        }

        const response = await fetch(input.resultUrls.publication, {
          method: "POST",
          headers: {
            authorization: `Bearer ${input.authorization.bearerToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(publication),
        });

        if (!response.ok) {
          throw new Error(`Coordinator rejected publication with status ${response.status}`);
        }
      }),
      softwareConfig.instructions,
      softwareConfig.codex.executable,
      softwareConfig.codex.model ?? undefined,
      softwareConfig.codex.reasoningEffort ?? undefined,
      softwareConfig.codex.mcps,
      undefined,
      codexPluginOverrides(softwareConfig.codex.plugins),
    );

    await runSoftwareWorker(input, { agent, fetch });
  });
} else {
  await runSoftwareWorker(input, {
    agent: new CommandSoftwareAgent(agentExecutable ?? "", agentArgs),
    fetch,
  });
}
