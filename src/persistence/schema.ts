import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  sqliteTable,
  text,
  uniqueIndex,
  type AnySQLiteColumn,
} from "drizzle-orm/sqlite-core";
import type { Complexity, TaskState, WorkType } from "../task.ts";
import { TASK_COMPLEXITIES, TASK_SOURCES, type TaskType } from "../tasks/task-input.ts";
import type { AttemptStatus, QueueEntryStatus } from "./types.ts";
import type { QaReport } from "../worker/qa-report.ts";
import { SOFTWARE_REPOSITORIES, type SoftwareRepositoryName } from "../tasks/repositories.ts";
import type { NotionQaTriggerStatus, NotionTriggerStatus } from "../notion/notion-task-source.ts";

const COMPLEXITIES = TASK_COMPLEXITIES satisfies readonly Complexity[];

export const cloudConversations = sqliteTable(
  "cloud_conversations",
  {
    id: text().primaryKey(),
    sourceRef: text("source_ref").notNull().unique(),
    agentName: text("agent_name").notNull(),
    configSnapshot: text("config_snapshot").notNull(),
    environmentId: text("environment_id").notNull(),
    authActor: text("auth_actor").notNull(),
    cloudThreadId: text("cloud_thread_id"),
    status: text({ enum: ["creating", "idle", "running", "blocked"] }).notNull(),
    version: integer().notNull(),
  },
  (table) => [
    uniqueIndex("unique_cloud_conversation_thread").on(table.authActor, table.cloudThreadId),
  ],
);

export const cloudConversationTurns = sqliteTable(
  "cloud_conversation_turns",
  {
    id: text().primaryKey(),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => cloudConversations.id),
    version: integer().notNull(),
    status: text({ enum: ["submitting", "accepted", "completed", "blocked"] }).notNull(),
    cloudTurnId: text("cloud_turn_id"),
    reply: text(),
  },
  (table) => [
    uniqueIndex("unique_cloud_conversation_turn_version").on(table.conversationId, table.version),
    uniqueIndex("unique_cloud_conversation_turn_receipt").on(
      table.conversationId,
      table.cloudTurnId,
    ),
    uniqueIndex("one_active_cloud_conversation_turn")
      .on(table.conversationId)
      .where(sql`${table.status} IN ('submitting', 'accepted')`),
  ],
);

export const slackThreads = sqliteTable(
  "slack_threads",
  {
    id: text().primaryKey(),
    workspaceId: text("workspace_id").notNull(),
    channelId: text("channel_id").notNull(),
    threadTs: text("thread_ts").notNull(),
    initialText: text("initial_text").notNull(),
    agentName: text("agent_name"),
    sessionRef: text("session_ref"),
    incorporatedTs: text("incorporated_ts"),
    state: text({ enum: ["idle", "selecting", "executing", "posting", "blocked"] }).notNull(),
    claimId: text("claim_id"),
    capturedTs: text("captured_ts"),
    issue: text(),
  },
  (table) => [
    uniqueIndex("unique_slack_thread").on(table.workspaceId, table.channelId, table.threadTs),
  ],
);

export const slackMessages = sqliteTable(
  "slack_messages",
  {
    threadId: text("thread_id")
      .notNull()
      .references(() => slackThreads.id),
    workspaceId: text("workspace_id").notNull(),
    eventId: text("event_id").notNull(),
    ts: text().notNull(),
    userId: text("user_id").notNull(),
    text: text().notNull(),
    initialMention: integer("initial_mention", { mode: "boolean" }).notNull(),
    incorporated: integer({ mode: "boolean" }).notNull().default(false),
  },
  (table) => [
    uniqueIndex("unique_slack_event").on(table.workspaceId, table.eventId),
    uniqueIndex("unique_slack_message").on(table.threadId, table.ts),
    index("slack_messages_by_thread").on(table.threadId),
  ],
);

export const slackPendingReceipts = sqliteTable(
  "slack_pending_receipts",
  {
    threadId: text("thread_id").notNull(),
    workspaceId: text("workspace_id").notNull(),
    eventId: text("event_id").notNull(),
    ts: text().notNull(),
    userId: text("user_id").notNull(),
    text: text().notNull(),
    receivedAt: integer("received_at").notNull(),
    expiresAt: integer("expires_at").notNull(),
  },
  (table) => [
    uniqueIndex("unique_slack_pending_event").on(table.workspaceId, table.eventId),
    uniqueIndex("unique_slack_pending_message").on(table.threadId, table.ts),
    index("slack_pending_receipts_by_thread").on(table.threadId),
  ],
);

const TASK_STATES = [
  "received",
  "software_queued",
  "implementing",
  "prepped",
  "qa_queued",
  "in_qa",
  "qa_failed",
  "qa_passed",
  "blocked",
] as const satisfies readonly TaskState[];

const WORK_TYPES = ["software", "qa"] as const satisfies readonly WorkType[];

const QUEUE_ENTRY_STATUSES = [
  "queued",
  "claimed",
  "consumed",
] as const satisfies readonly QueueEntryStatus[];

const ATTEMPT_STATUSES = [
  "running",
  "succeeded",
  "failed",
  "blocked",
] as const satisfies readonly AttemptStatus[];

export const tasks = sqliteTable(
  "tasks",
  {
    id: text().primaryKey(),
    source: text({ enum: TASK_SOURCES }).notNull(),
    sourceId: text("source_id"),
    externalId: text("external_id"),
    title: text().notNull(),
    summary: text(),
    description: text().notNull(),
    complexity: text({ enum: COMPLEXITIES }).notNull(),
    taskTypes: text("task_types", { mode: "json" }).$type<readonly TaskType[]>().notNull(),
    state: text({ enum: TASK_STATES }).notNull(),
    version: integer().notNull(),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("unique_task_source")
      .on(table.source, table.sourceId)
      .where(sql`${table.sourceId} IS NOT NULL`),
  ],
);

export const queueEntries = sqliteTable(
  "queue_entries",
  {
    id: text().primaryKey(),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id),
    workType: text("work_type", { enum: WORK_TYPES }).notNull(),
    status: text({ enum: QUEUE_ENTRY_STATUSES }).notNull(),
    claimId: text("claim_id"),
    createdAt: text("created_at").notNull(),
    claimedAt: text("claimed_at"),
    consumedAt: text("consumed_at"),
    notionTriggerStatus: text("notion_trigger_status", {
      enum: ["Prepped", "In QA"],
    }).$type<NotionQaTriggerStatus>(),
  },
  (table) => [
    check(
      "queue_claim_matches_status",
      sql`(
        (${table.status} = 'queued' AND ${table.claimId} IS NULL AND ${table.claimedAt} IS NULL)
        OR (
          ${table.status} IN ('claimed', 'consumed')
          AND ${table.claimId} IS NOT NULL
          AND ${table.claimedAt} IS NOT NULL
        )
      )`,
    ),
    uniqueIndex("one_active_queue_entry_per_task")
      .on(table.taskId)
      .where(sql`${table.status} IN ('queued', 'claimed')`),
    uniqueIndex("unique_queue_claim")
      .on(table.claimId)
      .where(sql`${table.claimId} IS NOT NULL`),
  ],
);

export const attempts = sqliteTable(
  "attempts",
  {
    id: text().primaryKey(),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id),
    queueEntryId: text("queue_entry_id")
      .notNull()
      .unique()
      .references(() => queueEntries.id),
    workType: text("work_type", { enum: WORK_TYPES }).notNull(),
    status: text({ enum: ATTEMPT_STATUSES }).notNull(),
    credentialDigest: text("credential_digest").notNull(),
    resultDigest: text("result_digest"),
    startedAt: text("started_at").notNull(),
    finishedAt: text("finished_at"),
  },
  (table) => [
    uniqueIndex("one_running_attempt_per_task")
      .on(table.taskId)
      .where(sql`${table.status} = 'running'`),
  ],
);

export const workOrders = sqliteTable(
  "work_orders",
  {
    attemptId: text("attempt_id")
      .primaryKey()
      .references(() => attempts.id),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id),
    snapshotJson: text("snapshot_json").notNull(),
    status: text({ enum: ["reserved", "quarantined"] }).notNull(),
    reservedAt: text("reserved_at").notNull(),
    quarantinedAt: text("quarantined_at"),
  },
  (table) => [index("work_orders_by_task").on(table.taskId, table.reservedAt)],
);

export const codexCloudAttempts = sqliteTable(
  "codex_cloud_attempts",
  {
    attemptId: text("attempt_id")
      .primaryKey()
      .references(() => attempts.id),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id),
    environmentId: text("environment_id").notNull(),
    branch: text().notNull().unique(),
    snapshotDigest: text("snapshot_digest").notNull(),
    status: text({ enum: ["submitting", "submitted", "quarantined"] }).notNull(),
    cloudTaskId: text("cloud_task_id").unique(),
    cloudTaskUrl: text("cloud_task_url").unique(),
    backend: text({ enum: ["legacy", "codex-new-cloud"] })
      .notNull()
      .default("legacy"),
    cloudTurnId: text("cloud_turn_id"),
    authActor: text("auth_actor"),
    environmentCorroborated: integer("environment_corroborated", { mode: "boolean" })
      .notNull()
      .default(false),
    createdAt: text("created_at").notNull(),
    submittedAt: text("submitted_at"),
    publicationDeadlineAt: text("publication_deadline_at"),
    publicationNextReadAt: text("publication_next_read_at"),
    quarantineReason: text("quarantine_reason"),
  },
  (table) => [index("codex_cloud_attempts_by_status").on(table.status, table.createdAt)],
);

export const qaSessionBindings = sqliteTable("qa_session_bindings", {
  conversationId: text("conversation_id").primaryKey(),
  sourceRef: text("source_ref").notNull().unique(),
  configSnapshot: text("config_snapshot").notNull(),
  agentName: text("agent_name", { enum: ["qa"] }).notNull(),
});

export const qaSessionLeases = sqliteTable(
  "qa_session_leases",
  {
    id: text().primaryKey(),
    workerId: text("worker_id")
      .notNull()
      .references((): AnySQLiteColumn => reusableWorkers.workerId),
    generation: integer().notNull(),
    kind: text({ enum: ["conversation", "structured-qa"] }).notNull(),
    taskAttemptId: text("task_attempt_id")
      .unique()
      .references(() => attempts.id),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => qaSessionBindings.conversationId),
    sourceRef: text("source_ref").notNull(),
    configSnapshot: text("config_snapshot").notNull(),
    message: text(),
    expectedVersion: integer("expected_version").notNull(),
    expectedThreadId: text("expected_thread_id"),
    expectedSnapshotJson: text("expected_snapshot_json"),
    credentialDigest: text("credential_digest").notNull(),
    status: text({ enum: ["reserved", "running", "completed", "blocked"] }).notNull(),
    fetched: integer({ mode: "boolean" }).notNull().default(false),
    warmBoot: integer("warm_boot", { mode: "boolean" }).notNull(),
    reply: text(),
    createdAt: text("created_at").notNull(),
  },
  (table) => [
    uniqueIndex("one_active_qa_session")
      .on(table.conversationId)
      .where(sql`${table.status} IN ('reserved', 'running', 'blocked')`),
    uniqueIndex("unique_qa_worker_generation").on(table.workerId, table.generation),
    check("qa_session_generation", sql`${table.generation} > 0 AND ${table.expectedVersion} >= 0`),
    check("qa_session_config", sql`json_valid(${table.configSnapshot})`),
    check(
      "qa_session_mode",
      sql`(
      (${table.kind} = 'conversation' AND ${table.taskAttemptId} IS NULL AND ${table.message} IS NOT NULL)
      OR (${table.kind} = 'structured-qa' AND ${table.taskAttemptId} IS NOT NULL AND ${table.message} IS NULL)
    )`,
    ),
    check(
      "qa_session_checkpoint",
      sql`(
      (${table.expectedVersion} = 0 AND ${table.expectedThreadId} IS NULL AND ${table.expectedSnapshotJson} IS NULL)
      OR (${table.expectedVersion} > 0 AND ${table.expectedThreadId} IS NOT NULL AND ${table.expectedSnapshotJson} IS NOT NULL AND json_valid(${table.expectedSnapshotJson}))
    )`,
    ),
    check("qa_session_reply", sql`${table.status} <> 'completed' OR ${table.reply} IS NOT NULL`),
    check(
      "qa_session_digest",
      sql`length(${table.credentialDigest}) = 64 AND ${table.credentialDigest} NOT GLOB '*[^0-9a-f]*'`,
    ),
  ],
);

export const reusableWorkers = sqliteTable(
  "reusable_workers",
  {
    workerId: text("worker_id").primaryKey(),
    instanceId: text("instance_id").notNull().unique(),
    state: text({
      enum: ["stopped", "idle", "starting", "running", "stopping", "releasing", "quarantined"],
    }).notNull(),
    generation: integer().notNull(),
    attemptId: text("attempt_id")
      .unique()
      .references(() => attempts.id),
    qaSessionLeaseId: text("qa_session_lease_id")
      .unique()
      .references((): AnySQLiteColumn => qaSessionLeases.id),
    bootId: text("boot_id"),
    lastBootId: text("last_boot_id"),
    bootstrapVersion: integer("bootstrap_version"),
    clearedVersion: integer("cleared_version"),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    check("nonnegative_worker_generation", sql`${table.generation} >= 0`),
    check(
      "positive_bootstrap_versions",
      sql`(${table.bootstrapVersion} IS NULL OR ${table.bootstrapVersion} > 0)
          AND (${table.clearedVersion} IS NULL OR ${table.clearedVersion} > 0)`,
    ),
    check(
      "worker_lease_matches_state",
      sql`(
        (${table.state} = 'stopped' AND ${table.attemptId} IS NULL AND ${table.qaSessionLeaseId} IS NULL AND ${table.bootId} IS NULL AND ${table.bootstrapVersion} IS NULL)
        OR (${table.state} = 'idle' AND ${table.attemptId} IS NULL AND ${table.qaSessionLeaseId} IS NULL AND ${table.bootId} IS NULL AND ${table.bootstrapVersion} IS NULL AND ${table.lastBootId} IS NOT NULL AND ${table.clearedVersion} IS NOT NULL)
        OR (${table.state} = 'stopping' AND ${table.attemptId} IS NULL AND ${table.qaSessionLeaseId} IS NULL AND ${table.bootId} IS NULL AND ${table.bootstrapVersion} IS NULL AND ${table.lastBootId} IS NOT NULL AND ${table.clearedVersion} IS NOT NULL)
        OR (${table.state} = 'starting' AND (${table.attemptId} IS NOT NULL OR ${table.qaSessionLeaseId} IS NOT NULL) AND ${table.bootId} IS NULL)
        OR (${table.state} IN ('running', 'stopping', 'releasing') AND (${table.attemptId} IS NOT NULL OR ${table.qaSessionLeaseId} IS NOT NULL) AND ${table.bootId} IS NOT NULL)
        OR ${table.state} = 'quarantined'
      )`,
    ),
    check(
      "one_worker_lease_protocol",
      sql`${table.attemptId} IS NULL OR ${table.qaSessionLeaseId} IS NULL`,
    ),
  ],
);

export const pullRequests = sqliteTable(
  "pull_requests",
  {
    id: integer().primaryKey(),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id),
    attemptId: text("attempt_id").references(() => attempts.id),
    kind: text({ enum: ["reference", "publication"] }).notNull(),
    repository: text({ enum: SOFTWARE_REPOSITORIES }).$type<SoftwareRepositoryName>().notNull(),
    branch: text().notNull(),
    url: text().notNull(),
    createdAt: text("created_at").notNull(),
  },
  (table) => [
    uniqueIndex("one_publication_per_task_repository")
      .on(table.taskId, table.repository)
      .where(sql`${table.kind} = 'publication'`),
    index("pull_requests_by_attempt").on(table.attemptId),
    check(
      "approved_pull_request_repository",
      sql`${table.repository} IN (${sql.join(
        SOFTWARE_REPOSITORIES.map((repository) => sql`${repository}`),
        sql`, `,
      )})`,
    ),
  ],
);

export const notionStatusUpdates = sqliteTable(
  "notion_status_updates",
  {
    id: integer().primaryKey(),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id),
    pageId: text("page_id").notNull(),
    status: text({ enum: ["Prepped", "In review", "QA Passed", "QA Failed"] }).notNull(),
    createdAt: text("created_at").notNull(),
    deliveredAt: text("delivered_at"),
  },
  (table) => [
    index("pending_notion_status_updates")
      .on(table.id)
      .where(sql`${table.deliveredAt} IS NULL`),
  ],
);

export const notionTriggerEvents = sqliteTable(
  "notion_trigger_events",
  {
    id: integer().primaryKey(),
    pageId: text("page_id").notNull(),
    status: text({ enum: ["Prepped", "In QA", "QA Failed"] })
      .$type<NotionTriggerStatus>()
      .notNull(),
    editedAt: text("edited_at").notNull(),
    taskId: text("task_id").references(() => tasks.id),
    outcome: text({
      enum: ["accepted", "rejected_active", "baseline", "rejected_snapshot"],
    }).notNull(),
    createdAt: text("created_at").notNull(),
  },
  (table) => [
    check("notion_trigger_status", sql`${table.status} IN ('Prepped', 'In QA', 'QA Failed')`),
    check(
      "notion_trigger_outcome",
      sql`${table.outcome} IN ('accepted', 'rejected_active', 'baseline', 'rejected_snapshot')`,
    ),
    uniqueIndex("unique_notion_trigger_event").on(table.pageId, table.status, table.editedAt),
    index("notion_trigger_events_by_page").on(table.pageId, table.createdAt),
  ],
);

export const notionPollState = sqliteTable(
  "notion_poll_state",
  {
    singleton: integer().primaryKey(),
    watermarkAt: text("watermark_at").notNull(),
  },
  (table) => [check("notion_poll_state_singleton", sql`${table.singleton} = 1`)],
);

export const qaReports = sqliteTable(
  "qa_reports",
  {
    attemptId: text("attempt_id")
      .primaryKey()
      .references(() => attempts.id),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id),
    report: text("report_json", { mode: "json" }).$type<QaReport>().notNull(),
    createdAt: text("created_at").notNull(),
  },
  (table) => [index("qa_reports_by_task").on(table.taskId, table.createdAt)],
);

export const notionQaEvidenceComments = sqliteTable("notion_qa_evidence_comments", {
  attemptId: text("attempt_id")
    .primaryKey()
    .references(() => qaReports.attemptId),
  taskId: text("task_id")
    .notNull()
    .references(() => tasks.id),
  pageId: text("page_id").notNull(),
  url: text().notNull(),
  postIntentToken: text("post_intent_token"),
  deliveredAt: text("delivered_at"),
});

export const transitions = sqliteTable(
  "transitions",
  {
    id: integer().primaryKey(),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id),
    taskVersion: integer("task_version").notNull(),
    eventType: text("event_type").notNull(),
    fromState: text("from_state", { enum: TASK_STATES }),
    toState: text("to_state", { enum: TASK_STATES }).notNull(),
    queueEntryId: text("queue_entry_id").references(() => queueEntries.id),
    attemptId: text("attempt_id").references(() => attempts.id),
    createdAt: text("created_at").notNull(),
  },
  (table) => [
    uniqueIndex("unique_task_version").on(table.taskId, table.taskVersion),
    index("transitions_by_task").on(table.taskId, table.taskVersion),
  ],
);

export const conversationSessions = sqliteTable(
  "conversation_sessions",
  {
    id: text().primaryKey(),
    agentName: text("agent_name").notNull(),
    threadId: text("thread_id").notNull().unique(),
    configSnapshot: text("config_snapshot").notNull(),
    version: integer().notNull(),
    status: text({ enum: ["idle", "running", "blocked"] }).notNull(),
    snapshotKey: text("snapshot_key").notNull(),
    snapshotRelativePath: text("snapshot_relative_path").notNull(),
    snapshotSha256: text("snapshot_sha256").notNull(),
    snapshotBytes: integer("snapshot_bytes").notNull(),
    claimId: text("claim_id"),
    credentialDigest: text("credential_digest"),
  },
  (table) => [
    check("conversation_version", sql`${table.version} >= 1`),
    check(
      "conversation_status_claim",
      sql`(${table.status} = 'idle' AND ${table.claimId} IS NULL) OR (${table.status} IN ('running', 'blocked') AND ${table.claimId} IS NOT NULL)`,
    ),
    check("conversation_snapshot_bytes", sql`${table.snapshotBytes} BETWEEN 1 AND 268435456`),
    check("conversation_status", sql`${table.status} IN ('idle', 'running', 'blocked')`),
    check(
      "conversation_credential_digest",
      sql`${table.credentialDigest} IS NULL OR (${table.status} = 'running' AND length(${table.credentialDigest}) = 64 AND ${table.credentialDigest} NOT GLOB '*[^0-9a-f]*')`,
    ),
  ],
);
