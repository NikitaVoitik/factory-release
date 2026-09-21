import {
  CommandSoftwareAgent,
  readSoftwareWorkerInput,
  runSoftwareWorker,
} from "./software-worker.ts";
import { CodexSoftwareAgent } from "./codex-software-agent.ts";
import * as v from "valibot";

const agentExecutable = process.env.FACTORY_SOFTWARE_AGENT_EXECUTABLE;

const workspace = process.env.FACTORY_SOFTWARE_WORKSPACE;

if (!workspace && !agentExecutable) {
  throw new Error("FACTORY_SOFTWARE_WORKSPACE or FACTORY_SOFTWARE_AGENT_EXECUTABLE is required");
}

const agentArgs: readonly string[] = process.env.FACTORY_SOFTWARE_AGENT_ARGS
  ? v.parse(v.array(v.string()), JSON.parse(process.env.FACTORY_SOFTWARE_AGENT_ARGS))
  : [];

const agent = workspace
  ? new CodexSoftwareAgent(
      workspace,
      process.env.FACTORY_CODEX_EXECUTABLE ?? "codex",
      process.env.FACTORY_CODEX_MODEL,
    )
  : new CommandSoftwareAgent(agentExecutable ?? "", agentArgs);

await runSoftwareWorker(await readSoftwareWorkerInput(), {
  agent,
  fetch,
});
