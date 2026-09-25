import { rm } from "node:fs/promises";
import { text } from "node:stream/consumers";
import * as v from "valibot";
import {
  QA_WORKER_PROCESS_INPUT_SCHEMA,
  type QaAgentInput,
  type QaWorkerProcessInput,
} from "../dispatcher/local-qa-process-launcher.ts";
import { SpawnCommandRunner, type OutputCommandRunner } from "./command-runner.ts";
import {
  createBlockedQaReport,
  parseQaAgentReport,
  type QaAgentReport,
  type QaReport,
} from "./qa-report.ts";
import type { FinalizedQaArtifacts } from "./qa-artifacts.ts";
import { stopQaProcessGroupMembers } from "./qa-process-cleanup.ts";

export interface QaAgent {
  run(input: QaAgentInput): Promise<QaAgentReport>;
}

export interface QaWorkerDependencies {
  readonly agent: QaAgent;
  readonly fetch: typeof fetch;
  readonly finalizeArtifacts: (
    input: QaWorkerProcessInput,
    verdict: QaAgentReport,
  ) => Promise<FinalizedQaArtifacts>;
  readonly quiesce?: () => Promise<void>;
  readonly removeArtifacts?: (artifactDirectory: string) => Promise<void>;
}

export async function runQaWorker(
  input: QaWorkerProcessInput,
  dependencies: QaWorkerDependencies,
): Promise<void> {
  let verdict: QaAgentReport;

  try {
    const { authorization: _authorization, ...agentInput } = input;
    verdict = await dependencies.agent.run(agentInput);
  } catch {
    verdict = createBlockedQaReport("The QA agent failed before producing a valid report.");
  }

  let deliveryReport: QaReport | undefined;

  try {
    await (dependencies.quiesce ?? stopQaProcessGroupMembers)();
  } catch {
    await (dependencies.removeArtifacts ?? removeArtifactDirectory)(input.artifactDirectory).catch(
      () => undefined,
    );

    deliveryReport = {
      ...createBlockedQaReport(
        "QA evidence is unavailable because the factory could not establish a stable artifact boundary.",
        verdict.repositories,
      ),
      evidencePackage: {
        status: "unavailable",
        warnings: ["The factory could not safely finalize the QA evidence package."],
      },
    };
  }

  if (deliveryReport === undefined) {
    try {
      const finalized = await dependencies.finalizeArtifacts(input, verdict);

      deliveryReport = finalized.deliveryReport;
    } catch {
      const warning = "The factory could not finalize the QA evidence package.";

      const publishableReport =
        verdict.outcome === "passed"
          ? createBlockedQaReport(
              "QA produced a passing verdict, but the factory could not finalize its evidence package.",
            )
          : verdict;

      deliveryReport = {
        ...publishableReport,
        evidencePackage: {
          status: "incomplete",
          warnings: [warning],
          directory: input.artifactDirectory,
          report: "report.json",
          manifest: "manifest.json",
        },
      };
    }
  }

  const response = await dependencies.fetch(input.resultUrls[deliveryReport.outcome], {
    method: "POST",
    headers: {
      authorization: `Bearer ${input.authorization.bearerToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(deliveryReport),
  });

  if (!response.ok) {
    throw new Error(`Coordinator rejected QA worker result with status ${response.status}`);
  }
}

async function removeArtifactDirectory(artifactDirectory: string): Promise<void> {
  await rm(artifactDirectory, { recursive: true, force: true });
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

  async run(input: QaAgentInput): Promise<QaAgentReport> {
    const output = await this.commandRunner.read(this.executable, this.args, JSON.stringify(input));

    try {
      return parseQaAgentReport(output ?? "null");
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
