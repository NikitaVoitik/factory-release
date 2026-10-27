import * as v from "valibot";

const text = v.string(),
  nullableText = v.nullable(text);

export const CONTROL_ACTION_SCHEMA = v.variant("action", [
  v.strictObject({ action: v.literal("pause") }),
  v.strictObject({ action: v.literal("resume") }),
  v.strictObject({ action: v.literal("sync-evidence") }),
  v.strictObject({
    action: v.literal("import-notion"),
    url: v.pipe(
      text,
      v.regex(
        /^https:\/\/(?:(?:www\.)?notion\.so\/|app\.notion\.com\/p\/)[A-Za-z0-9-]+(?:\?[A-Za-z0-9=&_-]+)?$/u,
      ),
    ),
  }),
  v.strictObject({
    action: v.literal("retry-software"),
    taskId: v.pipe(text, v.minLength(1), v.maxLength(128)),
    expectedVersion: v.pipe(v.number(), v.integer(), v.minValue(1)),
  }),
  v.strictObject({
    action: v.literal("retry-qa"),
    taskId: v.pipe(text, v.minLength(1), v.maxLength(128)),
    expectedVersion: v.pipe(v.number(), v.integer(), v.minValue(1)),
  }),
]);

export type ControlAction = v.InferOutput<typeof CONTROL_ACTION_SCHEMA>;

export const CONTROL_ATTEMPT_SCHEMA = v.object({
  id: text,
  workType: v.picklist(["software", "qa"]),
  status: text,
  startedAt: text,
  finishedAt: nullableText,
  quarantined: v.boolean(),
  quarantineReason: nullableText,
});

export const CONTROL_TASK_SCHEMA = v.object({
  canRetrySoftware: v.boolean(),
  canRetryQa: v.boolean(),
  id: text,
  externalId: nullableText,
  title: text,
  state: text,
  source: text,
  sourceUrl: nullableText,
  version: v.number(),
  createdAt: text,
  updatedAt: text,
  pullRequests: v.array(v.object({ repository: text, branch: text, url: text })),
  latestAttempt: v.nullable(CONTROL_ATTEMPT_SCHEMA),
  reportOutcome: nullableText,
});

export const CONTROL_AGENT_SCHEMA = v.object({
  name: text,
  label: text,
  description: text,
  available: v.boolean(),
  model: nullableText,
  reasoningEffort: nullableText,
  workspace: nullableText,
  invocations: v.array(text),
  mcps: v.array(text),
  plugins: v.array(text),
});

export const CONTROL_SNAPSHOT_SCHEMA = v.object({
  mode: v.picklist(["live", "preview"]),
  observedAt: text,
  totalTasks: v.number(),
  counts: v.object({
    active: v.number(),
    queued: v.number(),
    attention: v.number(),
    passed: v.number(),
  }),
  admission: v.object({
    draining: v.boolean(),
    ready: v.boolean(),
    activeAttempts: v.number(),
    activeConversations: v.number(),
    activeWorkers: v.nullable(v.number()),
  }),
  capabilities: v.object({ importNotion: v.boolean(), syncEvidence: v.boolean() }),
  connections: v.object({
    slack: v.boolean(),
    notion: v.boolean(),
    github: text,
    evidence: v.boolean(),
  }),
  tasks: v.array(CONTROL_TASK_SCHEMA),
  agents: v.array(CONTROL_AGENT_SCHEMA),
  workers: v.array(
    v.object({
      workerId: text,
      instanceId: text,
      state: text,
      generation: v.number(),
      updatedAt: text,
    }),
  ),
  conversations: v.array(
    v.object({ id: text, agentName: text, status: text, runtime: v.picklist(["cloud", "worker"]) }),
  ),
});

export type ControlSnapshot = v.InferOutput<typeof CONTROL_SNAPSHOT_SCHEMA>;

export type ControlTask = v.InferOutput<typeof CONTROL_TASK_SCHEMA>;

export type ControlAgent = v.InferOutput<typeof CONTROL_AGENT_SCHEMA>;

export const CONTROL_DETAIL_SCHEMA = v.object({
  task: CONTROL_TASK_SCHEMA,
  attempts: v.array(CONTROL_ATTEMPT_SCHEMA),
  transitions: v.array(
    v.object({ eventType: text, fromState: nullableText, toState: text, createdAt: text }),
  ),
  reports: v.array(
    v.object({
      attemptId: text,
      createdAt: text,
      outcome: text,
      summary: text,
      blockingReason: nullableText,
      packageStatus: text,
      warnings: v.array(text),
      deliveredAt: nullableText,
      checks: v.array(
        v.object({
          name: text,
          status: text,
          expected: text,
          observed: text,
          evidence: v.array(text),
        }),
      ),
      repositories: v.array(
        v.object({ repository: text, commit: nullableText, pullRequestUrl: nullableText }),
      ),
    }),
  ),
});

export type ControlDetail = v.InferOutput<typeof CONTROL_DETAIL_SCHEMA>;

const QA_STATUS = v.picklist(["passed", "failed", "blocked"]);

/** One accepted QA attempt, as shown on its public evidence page. */
export const CONTROL_EVIDENCE_SCHEMA = v.object({
  task: v.object({ id: text, externalId: nullableText, title: text }),
  attemptId: text,
  acceptedAt: text,
  outcome: QA_STATUS,
  summary: text,
  blockingReason: nullableText,
  packageStatus: v.picklist(["complete", "incomplete", "unavailable"]),
  warnings: v.array(text),
  checks: v.array(
    v.object({
      name: text,
      status: QA_STATUS,
      expected: text,
      observed: text,
      startedAt: text,
      completedAt: nullableText,
      evidence: v.array(text),
    }),
  ),
  repositories: v.array(
    v.object({
      repository: text,
      branch: nullableText,
      commit: text,
      pullRequestUrl: nullableText,
    }),
  ),
  // Null when the attempt uploaded no evidence package to the configured bucket.
  files: v.nullable(
    v.object({
      generatedAt: text,
      artifacts: v.array(
        v.object({
          id: text,
          kind: text,
          path: text,
          bytes: v.number(),
          // Only passive image and video formats are ever embedded in the page.
          media: v.nullable(v.picklist(["image", "video"])),
        }),
      ),
    }),
  ),
});

export type ControlEvidence = v.InferOutput<typeof CONTROL_EVIDENCE_SCHEMA>;
