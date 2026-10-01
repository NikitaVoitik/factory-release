-- Preserve task data and dependent foreign keys while widening the source constraint.
CREATE TABLE tasks_slack (
  id TEXT PRIMARY KEY,
  complexity TEXT NOT NULL CHECK (complexity IN ('XS', 'S', 'S+', 'M', 'L', 'XL')),
  state TEXT NOT NULL CHECK (state IN (
    'received', 'software_queued', 'implementing', 'prepped', 'qa_queued',
    'in_qa', 'qa_failed', 'qa_passed', 'blocked'
  )),
  version INTEGER NOT NULL CHECK (version > 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'cli' CHECK (source IN ('notion', 'cli', 'agent', 'slack')),
  source_id TEXT,
  title TEXT NOT NULL DEFAULT '',
  summary TEXT,
  description TEXT NOT NULL DEFAULT '',
  task_types TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(task_types) AND json_type(task_types) = 'array'),
  external_id TEXT
) STRICT;
INSERT INTO tasks_slack SELECT
  id, complexity, state, version, created_at, updated_at, source, source_id,
  title, summary, description, task_types, external_id FROM tasks;
DROP TABLE tasks;
ALTER TABLE tasks_slack RENAME TO tasks;
CREATE UNIQUE INDEX unique_task_source ON tasks(source, source_id) WHERE source_id IS NOT NULL;

CREATE TABLE slack_threads (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  thread_ts TEXT NOT NULL,
  initial_text TEXT NOT NULL,
  agent_name TEXT,
  session_ref TEXT,
  incorporated_ts TEXT,
  state TEXT NOT NULL CHECK (state IN ('idle', 'selecting', 'executing', 'posting', 'blocked')),
  claim_id TEXT,
  captured_ts TEXT,
  issue TEXT,
  UNIQUE(workspace_id, channel_id, thread_ts),
  CHECK (
    (state = 'idle' AND claim_id IS NULL AND captured_ts IS NULL)
    OR (state IN ('selecting', 'executing', 'posting') AND claim_id IS NOT NULL AND captured_ts IS NOT NULL)
    OR state = 'blocked'
  )
) STRICT;

CREATE TABLE slack_messages (
  thread_id TEXT NOT NULL REFERENCES slack_threads(id),
  workspace_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  ts TEXT NOT NULL,
  user_id TEXT NOT NULL,
  text TEXT NOT NULL,
  initial_mention INTEGER NOT NULL CHECK (initial_mention IN (0, 1)),
  incorporated INTEGER NOT NULL DEFAULT 0 CHECK (incorporated IN (0, 1)),
  PRIMARY KEY(workspace_id, event_id),
  UNIQUE(thread_id, ts)
) STRICT;
CREATE INDEX slack_messages_by_thread ON slack_messages(thread_id);

-- User receipts only: these do not bind a thread or authorize agent selection.
CREATE TABLE slack_pending_receipts (
  thread_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  ts TEXT NOT NULL,
  user_id TEXT NOT NULL,
  text TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY(workspace_id, event_id),
  UNIQUE(thread_id, ts)
) STRICT;
CREATE INDEX slack_pending_receipts_by_thread ON slack_pending_receipts(thread_id);
