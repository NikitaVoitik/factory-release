import { rm } from "node:fs/promises";
import { resolve as resolvePath } from "node:path";
import { text } from "node:stream/consumers";
import * as v from "valibot";
import {
  QA_WORKER_PROCESS_INPUT_SCHEMA,
  qaArtifactDirectory,
  qaRuntimeSelection,
  type QaAgentInput,
  type QaWorkerProcessInput,
} from "../dispatcher/local-qa-process-launcher.ts";
import { parseRuntimeSelection } from "../runtime-selection.ts";
import { SpawnCommandRunner, type OutputCommandRunner } from "./command-runner.ts";
import {
  createBlockedQaReport,
  parseQaAgentReport,
  type QaAgentReport,
  type QaReport,
} from "./qa-report.ts";
import { knownSensitiveValues, redactReport, type FinalizedQaArtifacts } from "./qa-artifacts.ts";
import { stopQaProcessGroupMembers } from "./qa-process-cleanup.ts";
import { verifyQaAppRuntimeCleanup } from "./qa-app-runtime.ts";
import { uploadQaS3Evidence } from "./qa-s3-evidence.ts";
import { fetchWorkOrder, WORK_ORDER_BOOTSTRAP_SCHEMA } from "./work-order-input.ts";

export interface QaAgent {
  run(input: QaAgentInput): Promise<QaAgentReport>;
}

/** Only fixed, code-owned descriptions may cross the report boundary. */
export class QaAgentFailure extends Error {
  constructor(stage: "invocation" | "report") {
    super(
      stage === "invocation"
        ? "The QA agent invocation failed before producing a reply. Check the Codex configuration and execution environment."
        : "The QA agent reply or check journal could not be validated.",
    );
  }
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
  } catch (error) {
    verdict = createBlockedQaReport(
      error instanceof QaAgentFailure
        ? error.message
        : "The QA agent failed before producing a valid report.",
    );
  }

  let deliveryReport: QaReport | undefined;
  let quiescenceFailed = false;
  let remoteEvidenceFailure: string | undefined;
  const remoteEvidence = process.env.FACTORY_QA_EVIDENCE_MODE === "s3";

  try {
    await (dependencies.quiesce ?? stopQaProcessGroupMembers)();
    await verifyQaAppRuntimeCleanup();
  } catch {
    quiescenceFailed = true;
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
    let evidenceStage: "finalization" | "upload" = "finalization";

    try {
      const finalized = await dependencies.finalizeArtifacts(input, verdict);

      if (remoteEvidence) {
        evidenceStage = "upload";
        deliveryReport = await uploadQaS3Evidence(input, finalized);
      } else {
        deliveryReport = finalized.deliveryReport;
      }
    } catch (error) {
      if (remoteEvidence) {
        remoteEvidenceFailure = evidenceFailureReason(evidenceStage, error);
        const safeVerdict = redactReport(verdict, knownSensitiveValues(process.env));
        // A failed check stays a failure: the fix needs it more than the files.
        // A pass cannot stand without its evidence.
        const failed = safeVerdict.outcome === "failed";

        deliveryReport = {
          ...safeVerdict,
          outcome: failed ? "failed" : "blocked",
          blockingReason: failed ? safeVerdict.blockingReason : remoteEvidenceFailure,
          evidencePackage: {
            status: "unavailable",
            warnings: [remoteEvidenceFailure],
          },
        };
      } else {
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

  // Deliver the blocked verdict, but never signal a clean child exit when
  // descendants may still be running. Reusable hosts must retain their lease.
  if (quiescenceFailed) {
    throw new Error("QA process group could not be quiesced");
  }

  if (remoteEvidenceFailure) {
    throw new Error(remoteEvidenceFailure);
  }
}

// Exception messages may include credentials, paths or provider response bodies.
// Publish only the failed stage and the error's code or built-in class name.
// eslint-disable-next-line anti-slop/no-unknown-parameters -- exceptions are an untyped I/O boundary
function evidenceFailureReason(stage: "finalization" | "upload", error: unknown): string {
  const parsed = v.safeParse(
    v.object({ code: v.pipe(v.string(), v.regex(/^(?:E[A-Z]{2,15}|ERR_[A-Z_]{2,60})$/u)) }),
    error,
  );

  const name =
    error instanceof Error &&
    /^(?:Range|Type|Syntax|Reference|Eval|URI|Vali)Error$/u.test(error.name)
      ? error.name
      : null;

  return `QA evidence ${stage} failed (${parsed.success ? parsed.output.code : (name ?? "unexpected_error")}).`;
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
  const input: unknown = JSON.parse(await text(process.stdin));
  const workOrder = v.safeParse(WORK_ORDER_BOOTSTRAP_SCHEMA, input);

  if (workOrder.success) {
    const bootstrap = workOrder.output;
    const { request, base } = await fetchWorkOrder(bootstrap);

    if (request.claim.workType !== "qa") {
      throw new Error("Expected a QA work order");
    }

    const path = `/tasks/${encodeURIComponent(request.task.id)}/qa-attempts/${encodeURIComponent(request.attemptId)}`;

    return {
      request,
      authorization: bootstrap.authorization,
      runtimeSelection: qaRuntimeSelection(
        request,
        parseRuntimeSelection(
          process.env.FACTORY_QA_CLIENT_TARGET,
          process.env.FACTORY_QA_BACKEND_TARGET,
        ),
      ),
      artifactDirectory: qaArtifactDirectory(
        resolvePath(process.env.FACTORY_QA_ARTIFACT_ROOT ?? "artifacts"),
        request.task.id,
        request.attemptId,
      ),
      resultUrls: {
        passed: `${base}${path}/passed`,
        failed: `${base}${path}/failed`,
        blocked: `${base}${path}/blocked`,
      },
    };
  }

  return v.parse(QA_WORKER_PROCESS_INPUT_SCHEMA, input);
}
