import {
  CommandSoftwareAgent,
  readSoftwareWorkerInput,
  runSoftwareWorker,
} from "./software-worker.ts";
import * as v from "valibot";

const agentExecutable = process.env.FACTORY_SOFTWARE_AGENT_EXECUTABLE;

if (!agentExecutable) {
  throw new Error("FACTORY_SOFTWARE_AGENT_EXECUTABLE is required");
}

const agentArgs: readonly string[] = process.env.FACTORY_SOFTWARE_AGENT_ARGS
  ? v.parse(v.array(v.string()), JSON.parse(process.env.FACTORY_SOFTWARE_AGENT_ARGS))
  : [];

await runSoftwareWorker(await readSoftwareWorkerInput(), {
  agent: new CommandSoftwareAgent(agentExecutable, agentArgs),
  fetch,
});
