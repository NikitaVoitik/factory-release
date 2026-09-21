import { text } from "node:stream/consumers";
import * as v from "valibot";
import {
  SOFTWARE_WORKER_PROCESS_INPUT_SCHEMA,
  type SoftwareWorkerProcessInput,
} from "../dispatcher/local-software-process-launcher.ts";
import { SpawnCommandRunner, type CommandRunner } from "./command-runner.ts";

export interface SoftwareAgent {
  run(input: SoftwareWorkerProcessInput): Promise<boolean>;
}

export interface SoftwareWorkerDependencies {
  readonly agent: SoftwareAgent;
  readonly fetch: typeof fetch;
}

export async function runSoftwareWorker(
  input: SoftwareWorkerProcessInput,
  dependencies: SoftwareWorkerDependencies,
): Promise<void> {
  let prepped = false;

  try {
    prepped = await dependencies.agent.run(input);
  } catch {
    prepped = false;
  }

  const resultUrl = prepped ? input.resultUrls.prepped : input.resultUrls.failed;
  const response = await dependencies.fetch(resultUrl, { method: "POST" });

  if (!response.ok) {
    throw new Error(`Coordinator rejected worker result with status ${response.status}`);
  }
}

export class CommandSoftwareAgent implements SoftwareAgent {
  private readonly executable: string;
  private readonly args: readonly string[];
  private readonly commandRunner: CommandRunner;

  constructor(
    executable: string,
    args: readonly string[] = [],
    commandRunner: CommandRunner = new SpawnCommandRunner(),
  ) {
    this.executable = executable;
    this.args = args;
    this.commandRunner = commandRunner;
  }

  async run(input: SoftwareWorkerProcessInput): Promise<boolean> {
    return this.commandRunner.run(this.executable, this.args, JSON.stringify(input.request));
  }
}

export function parseSoftwareWorkerInput(serialized: string): SoftwareWorkerProcessInput {
  return v.parse(SOFTWARE_WORKER_PROCESS_INPUT_SCHEMA, JSON.parse(serialized));
}

/* v8 ignore next -- process entrypoint adapter; parsing is tested separately */
export async function readSoftwareWorkerInput(): Promise<SoftwareWorkerProcessInput> {
  return parseSoftwareWorkerInput(await text(process.stdin));
}
