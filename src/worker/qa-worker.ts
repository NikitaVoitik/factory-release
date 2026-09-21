import { text } from "node:stream/consumers";
import * as v from "valibot";
import {
  QA_WORKER_PROCESS_INPUT_SCHEMA,
  type QaWorkerProcessInput,
} from "../dispatcher/local-qa-process-launcher.ts";
import { SpawnCommandRunner, type OutputCommandRunner } from "./command-runner.ts";

export type QaOutcome = "passed" | "failed" | "blocked";

export interface QaAgent {
  run(input: QaWorkerProcessInput): Promise<QaOutcome>;
}

export interface QaWorkerDependencies {
  readonly agent: QaAgent;
  readonly fetch: typeof fetch;
}

export async function runQaWorker(
  input: QaWorkerProcessInput,
  dependencies: QaWorkerDependencies,
): Promise<void> {
  let outcome: QaOutcome = "blocked";

  try {
    outcome = await dependencies.agent.run(input);
  } catch {
    outcome = "blocked";
  }

  const response = await dependencies.fetch(input.resultUrls[outcome], {
    method: "POST",
  });

  if (!response.ok) {
    throw new Error(`Coordinator rejected QA worker result with status ${response.status}`);
  }
}

export class CommandQaAgent implements QaAgent {
  private readonly executable: string;
  private readonly args: readonly string[];
  private readonly commandRunner: OutputCommandRunner;

  constructor(
    executable: string,
    args: readonly string[] = [],
    commandRunner: OutputCommandRunner = new SpawnCommandRunner(),
  ) {
    this.executable = executable;
    this.args = args;
    this.commandRunner = commandRunner;
  }

  async run(input: QaWorkerProcessInput): Promise<QaOutcome> {
    const output = await this.commandRunner.read(
      this.executable,
      this.args,
      JSON.stringify(input.request),
    );

    try {
      const decoded = v.safeParse(
        v.object({ outcome: v.picklist(["passed", "failed", "blocked"]) }),
        JSON.parse(output ?? "null"),
      );

      return decoded.success ? decoded.output.outcome : "blocked";
    } catch {
      return "blocked";
    }
  }
}

export function parseQaWorkerInput(serialized: string): QaWorkerProcessInput {
  return v.parse(QA_WORKER_PROCESS_INPUT_SCHEMA, JSON.parse(serialized));
}

/* v8 ignore next -- process entrypoint adapter; parsing is tested separately */
export async function readQaWorkerInput(): Promise<QaWorkerProcessInput> {
  return parseQaWorkerInput(await text(process.stdin));
}
