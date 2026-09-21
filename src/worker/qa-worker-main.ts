import * as v from "valibot";
import { CommandQaAgent, readQaWorkerInput, runQaWorker } from "./qa-worker.ts";

const executable = process.env.FACTORY_QA_AGENT_EXECUTABLE;

if (!executable) {
  throw new Error("FACTORY_QA_AGENT_EXECUTABLE is required");
}

const args: readonly string[] = process.env.FACTORY_QA_AGENT_ARGS
  ? v.parse(v.array(v.string()), JSON.parse(process.env.FACTORY_QA_AGENT_ARGS))
  : [];

await runQaWorker(await readQaWorkerInput(), {
  agent: new CommandQaAgent(executable, args),
  fetch,
});
