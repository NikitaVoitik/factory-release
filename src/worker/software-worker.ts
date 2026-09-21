import { spawn } from "node:child_process";
import { text } from "node:stream/consumers";
import * as v from "valibot";
import {
  SOFTWARE_WORKER_PROCESS_INPUT_SCHEMA,
  type SoftwareWorkerProcessInput,
} from "../dispatcher/local-software-process-launcher.ts";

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

  constructor(executable: string, args: readonly string[] = []) {
    this.executable = executable;
    this.args = args;
  }

  async run(input: SoftwareWorkerProcessInput): Promise<boolean> {
    const child = spawn(this.executable, this.args, {
      stdio: ["pipe", "inherit", "inherit"],
    });

    const resultPromise = new Promise<{
      readonly code: number | null;
      readonly signal: string | null;
    }>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code, signal) => resolve({ code, signal }));
    });

    child.stdin.end(JSON.stringify(input.request));

    const result = await resultPromise;

    return result.code === 0 && result.signal === null;
  }
}

export function parseSoftwareWorkerInput(serialized: string): SoftwareWorkerProcessInput {
  return v.parse(SOFTWARE_WORKER_PROCESS_INPUT_SCHEMA, JSON.parse(serialized));
}

/* v8 ignore next -- process entrypoint adapter; parsing is tested separately */
export async function readSoftwareWorkerInput(): Promise<SoftwareWorkerProcessInput> {
  return parseSoftwareWorkerInput(await text(process.stdin));
}
