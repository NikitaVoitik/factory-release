import { text } from "node:stream/consumers";
import * as v from "valibot";
import {
  QA_WORKER_PROCESS_INPUT_SCHEMA,
  type QaWorkerProcessInput,
} from "../dispatcher/local-qa-process-launcher.ts";
import { SpawnCommandRunner, type OutputCommandRunner } from "./command-runner.ts";
import { createBlockedQaReport, parseQaReport, type QaReport } from "./qa-report.ts";

export interface QaAgent {
  run(input: QaWorkerProcessInput): Promise<QaReport>;
}

export interface QaWorkerDependencies {
  readonly agent: QaAgent;
  readonly fetch: typeof fetch;
}

export async function runQaWorker(
  input: QaWorkerProcessInput,
  dependencies: QaWorkerDependencies,
): Promise<void> {
  let report: QaReport;

  try {
    report = await dependencies.agent.run(input);
  } catch {
    report = createBlockedQaReport("The QA agent failed before producing a valid report.");
  }

  const response = await dependencies.fetch(input.resultUrls[report.outcome], {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(report),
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

  async run(input: QaWorkerProcessInput): Promise<QaReport> {
    const output = await this.commandRunner.read(this.executable, this.args, JSON.stringify(input));

    try {
      return parseQaReport(output ?? "null");
    } catch {
      return createBlockedQaReport("The QA command did not return a valid report.");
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
