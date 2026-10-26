import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import {
  AgentInvocationDiagnostics,
  type InvocationDiagnosticContext,
  type InvocationOutcome,
} from "./agent-invocation-diagnostics.ts";
import {
  CLOUD_TRACE_FILE,
  MAX_CLOUD_STAGES,
  parseCloudDiagnosticTrace,
  type CloudCliOutcome,
  type CloudDiagnosticIdentity,
  type CloudDiagnosticStage,
  type CloudDiagnosticTrace,
  type CloudFailureCategory,
} from "./cloud-diagnostic-schema.ts";

/**
 * One bounded result-handling trace per logical turn, not a remote transcript.
 * Core capture owns credential sources, fail-closed redaction and stream bounds.
 * The caller owns state transitions and cleanup; diagnostics never do either.
 */
export class CloudInvocationDiagnostics {
  private readonly context: InvocationDiagnosticContext;
  private readonly identity: CloudDiagnosticIdentity;
  private readonly capture: AgentInvocationDiagnostics;
  private readonly started = Date.now();
  private readonly stages: CloudDiagnosticTrace["stages"] = [];
  private droppedStages = 0;
  private category: CloudFailureCategory | null = null;
  private cli: CloudCliOutcome | null = null;
  private providerStatus: CloudDiagnosticTrace["providerStatus"] = null;
  private lastOutcome: InvocationOutcome = {
    exitCode: null,
    signal: null,
    spawnError: null,
    stdinError: false,
    timedOut: false,
    interrupted: false,
  };

  private constructor(
    context: InvocationDiagnosticContext,
    identity: CloudDiagnosticIdentity,
    capture: AgentInvocationDiagnostics,
  ) {
    this.context = context;
    this.identity = identity;
    this.capture = capture;
  }

  static async create(
    context: InvocationDiagnosticContext,
    identity: CloudDiagnosticIdentity,
    environment: NodeJS.ProcessEnv,
  ): Promise<CloudInvocationDiagnostics> {
    return new CloudInvocationDiagnostics(
      context,
      identity,
      await AgentInvocationDiagnostics.create(context, environment),
    );
  }

  stdout(part: Buffer): void {
    this.capture.stdout.add(part);
  }
  stderr(part: Buffer): void {
    this.capture.stderr.add(part);
  }

  stderrIncomplete(): void {
    this.capture.stderr.incomplete = true;
  }

  commandFinished(outcome: InvocationOutcome, outputLimited: boolean): void {
    this.lastOutcome = outcome;
    const spawnError = outcome.spawnError === null ? null : safeSpawnCode(outcome.spawnError);
    this.cli = {
      exitCode: outcome.exitCode,
      signal: outcome.signal,
      spawnError,
      timedOut: outcome.timedOut,
      outputLimited,
    };
    this.category = spawnError
      ? "cli-spawn"
      : outputLimited
        ? "cli-output-limit"
        : outcome.timedOut
          ? "cli-timeout"
          : outcome.signal
            ? "cli-signal"
            : outcome.exitCode !== 0
              ? "cli-nonzero"
              : null;
  }

  failure(category: CloudFailureCategory): void {
    this.category ??= category;
  }
  created(threadId: string): void {
    this.identity.remoteThreadId = threadId;
  }
  accepted(turnId: string): void {
    this.identity.remoteTurnId = turnId;
  }
  observed(status: CloudDiagnosticTrace["providerStatus"]): void {
    this.providerStatus = status;
  }

  async step<Result>(
    stage: CloudDiagnosticStage,
    fallback: CloudFailureCategory,
    run: () => Promise<Result> | Result,
  ): Promise<Result> {
    const started = Date.now();
    this.category = null;
    this.cli = null;
    let failed = false;

    try {
      return await run();
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      try {
        // Head + tail retain admission and the final failing boundary after polls.
        if (this.stages.length === MAX_CLOUD_STAGES) {
          this.stages.splice(MAX_CLOUD_STAGES / 2, 1);
          this.droppedStages += 1;
        }

        const finished = Date.now();
        this.stages.push({
          stage,
          startedAt: new Date(started).toISOString(),
          finishedAt: new Date(finished).toISOString(),
          durationMs: Math.max(0, finished - started),
          category: failed ? (this.category ?? fallback) : null,
          cli: this.cli,
        });
      } catch {
        // Trace allocation must not replace the stage's original result/error.
      }
    }
  }

  async finish(outcome: CloudDiagnosticTrace["outcome"]): Promise<void> {
    try {
      await this.capture.finish(this.lastOutcome);
      const finished = Date.now();

      const trace = parseCloudDiagnosticTrace(
        JSON.stringify({
          version: 1,
          identity: this.identity,
          startedAt: new Date(this.started).toISOString(),
          finishedAt: new Date(finished).toISOString(),
          durationMs: Math.max(0, finished - this.started),
          providerStatus: this.providerStatus,
          outcome,
          cliSummaryMeaning: "last-command-not-remote-verdict",
          droppedStages: this.droppedStages,
          stages: this.stages,
        }),
      );

      const file = await open(
        join(this.context.directory, CLOUD_TRACE_FILE),
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o600,
      );

      try {
        await file.writeFile(JSON.stringify(trace));
      } finally {
        await file.close();
      }
    } catch {
      // Auxiliary failures cannot change the original invocation/error.
    }
  }
}

// eslint-disable-next-line anti-slop/no-unknown-parameters -- native spawn errors are untrusted and only fixed codes may become metadata
function safeSpawnCode(error: unknown): CloudCliOutcome["spawnError"] {
  for (const code of [
    "ENOENT",
    "EACCES",
    "ENOEXEC",
    "ENOTDIR",
    "EAGAIN",
    "EMFILE",
    "ENFILE",
    "ENOMEM",
  ] as const) {
    if (error instanceof Error && "code" in error && error.code === code) {
      return code;
    }
  }

  return "UNKNOWN";
}
