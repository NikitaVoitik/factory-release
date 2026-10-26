import * as v from "valibot";

export const CLOUD_TRACE_FILE = "cloud-trace.json";

export const MAX_CLOUD_STAGES = 128;

export const MAX_CLOUD_TRACE_BYTES = 64 * 1024;

const count = v.pipe(v.number(), v.safeInteger(), v.minValue(0));

const timestamp = v.pipe(v.string(), v.isoTimestamp());

const uuid = v.pipe(v.string(), v.uuid());

const remoteId = v.pipe(v.string(), v.regex(/^(?!-)(?!\.{1,2}$)[A-Za-z0-9_.~-]{1,512}$/u));

const category = v.picklist([
  "cli-spawn",
  "cli-nonzero",
  "cli-signal",
  "cli-timeout",
  "cli-output-limit",
  "json",
  "schema",
  "identity",
  "result",
  "provider-terminal",
  "wait-deadline",
  "database",
  "unknown",
]);

const stage = v.picklist([
  "create",
  "created",
  "corroborate",
  "claim",
  "accept",
  "accepted",
  "read",
  "wait",
  "complete",
  "block",
]);

const cliSchema = v.strictObject({
  exitCode: v.nullable(v.pipe(v.number(), v.safeInteger())),
  signal: v.nullable(v.pipe(v.string(), v.regex(/^SIG[A-Z0-9]{1,12}$/u))),
  spawnError: v.nullable(
    v.picklist([
      "ENOENT",
      "EACCES",
      "ENOEXEC",
      "ENOTDIR",
      "EAGAIN",
      "EMFILE",
      "ENFILE",
      "ENOMEM",
      "UNKNOWN",
    ]),
  ),
  timedOut: v.boolean(),
  outputLimited: v.boolean(),
});

const traceSchema = v.strictObject({
  version: v.literal(1),
  identity: v.strictObject({
    factoryConversationId: uuid,
    factoryTurnId: uuid,
    // Null only when creation failed before a receipt named the remote thread.
    remoteThreadId: v.nullable(remoteId),
    remoteTurnId: v.nullable(remoteId),
  }),
  startedAt: timestamp,
  finishedAt: timestamp,
  durationMs: count,
  providerStatus: v.nullable(
    v.picklist(["notVisible", "inProgress", "completed", "failed", "interrupted"]),
  ),
  outcome: v.picklist(["completed", "failed"]),
  cliSummaryMeaning: v.literal("last-command-not-remote-verdict"),
  droppedStages: count,
  stages: v.pipe(
    v.array(
      v.strictObject({
        stage,
        startedAt: timestamp,
        finishedAt: timestamp,
        durationMs: count,
        category: v.nullable(category),
        cli: v.nullable(cliSchema),
      }),
    ),
    v.maxLength(MAX_CLOUD_STAGES),
  ),
});

export type CloudDiagnosticTrace = v.InferOutput<typeof traceSchema>;

export type CloudDiagnosticIdentity = CloudDiagnosticTrace["identity"];

export type CloudDiagnosticStage = CloudDiagnosticTrace["stages"][number]["stage"];

export type CloudFailureCategory = v.InferOutput<typeof category>;

export type CloudCliOutcome = v.InferOutput<typeof cliSchema>;

/** Fixed whitelist only; parser errors cannot quote private input. */
export function parseCloudDiagnosticTrace(text: string): CloudDiagnosticTrace {
  try {
    if (Buffer.byteLength(text) > MAX_CLOUD_TRACE_BYTES) {
      throw new Error();
    }

    return v.parse(traceSchema, JSON.parse(text));
  } catch {
    throw new Error("Invalid Cloud diagnostic trace");
  }
}
