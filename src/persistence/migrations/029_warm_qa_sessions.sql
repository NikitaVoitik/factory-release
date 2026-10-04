-- Bind source identity before the first verified ConversationStore checkpoint.
CREATE TABLE qa_session_bindings (
  conversation_id TEXT PRIMARY KEY,
  source_ref TEXT NOT NULL UNIQUE,
  config_snapshot TEXT NOT NULL CHECK (json_valid(config_snapshot)),
  agent_name TEXT NOT NULL CHECK (agent_name = 'qa')
) STRICT;

CREATE TABLE qa_session_leases (
  id TEXT PRIMARY KEY,
  worker_id TEXT NOT NULL REFERENCES reusable_workers(worker_id),
  generation INTEGER NOT NULL CHECK (generation > 0),
  kind TEXT NOT NULL CHECK (kind IN ('conversation', 'structured-qa')),
  task_attempt_id TEXT UNIQUE REFERENCES attempts(id),
  conversation_id TEXT NOT NULL REFERENCES qa_session_bindings(conversation_id),
  source_ref TEXT NOT NULL,
  config_snapshot TEXT NOT NULL CHECK (json_valid(config_snapshot)),
  message TEXT,
  expected_version INTEGER NOT NULL CHECK (expected_version >= 0),
  expected_thread_id TEXT,
  expected_snapshot_json TEXT,
  credential_digest TEXT NOT NULL CHECK (length(credential_digest) = 64 AND credential_digest NOT GLOB '*[^0-9a-f]*'),
  status TEXT NOT NULL CHECK (status IN ('reserved', 'running', 'completed', 'blocked')),
  fetched INTEGER NOT NULL DEFAULT 0 CHECK (fetched IN (0, 1)),
  warm_boot INTEGER NOT NULL CHECK (warm_boot IN (0, 1)),
  reply TEXT,
  created_at TEXT NOT NULL,
  CHECK ((kind = 'conversation' AND task_attempt_id IS NULL AND message IS NOT NULL)
    OR (kind = 'structured-qa' AND task_attempt_id IS NOT NULL AND message IS NULL)),
  CHECK ((expected_version = 0 AND expected_thread_id IS NULL AND expected_snapshot_json IS NULL)
    OR (expected_version > 0 AND expected_thread_id IS NOT NULL AND expected_snapshot_json IS NOT NULL AND json_valid(expected_snapshot_json))),
  CHECK (status <> 'completed' OR reply IS NOT NULL),
  UNIQUE (worker_id, generation)
) STRICT;
CREATE UNIQUE INDEX one_active_qa_session ON qa_session_leases(conversation_id)
  WHERE status IN ('reserved', 'running', 'blocked');

-- Both protocols arbitrate the same physical slot. An idle slot is still running.
CREATE TABLE reusable_workers_warm (
  worker_id TEXT PRIMARY KEY,
  instance_id TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL CHECK (state IN ('stopped', 'idle', 'starting', 'running', 'stopping', 'releasing', 'quarantined')),
  generation INTEGER NOT NULL DEFAULT 0 CHECK (generation >= 0),
  attempt_id TEXT UNIQUE REFERENCES attempts(id),
  qa_session_lease_id TEXT UNIQUE REFERENCES qa_session_leases(id),
  boot_id TEXT,
  last_boot_id TEXT,
  bootstrap_version INTEGER CHECK (bootstrap_version IS NULL OR bootstrap_version > 0),
  cleared_version INTEGER CHECK (cleared_version IS NULL OR cleared_version > 0),
  updated_at TEXT NOT NULL,
  CHECK (attempt_id IS NULL OR qa_session_lease_id IS NULL),
  CHECK (
    (state = 'stopped' AND attempt_id IS NULL AND qa_session_lease_id IS NULL AND boot_id IS NULL AND bootstrap_version IS NULL)
    OR (state = 'idle' AND attempt_id IS NULL AND qa_session_lease_id IS NULL AND boot_id IS NULL AND bootstrap_version IS NULL AND last_boot_id IS NOT NULL AND cleared_version IS NOT NULL)
    OR (state = 'starting' AND (attempt_id IS NOT NULL OR qa_session_lease_id IS NOT NULL) AND boot_id IS NULL)
    OR (state IN ('running', 'stopping', 'releasing') AND (attempt_id IS NOT NULL OR qa_session_lease_id IS NOT NULL) AND boot_id IS NOT NULL)
    OR state = 'quarantined'
  )
) STRICT;
INSERT INTO reusable_workers_warm
  (worker_id, instance_id, state, generation, attempt_id, boot_id, last_boot_id, bootstrap_version, cleared_version, updated_at)
SELECT worker_id, instance_id, state, generation, attempt_id, boot_id, last_boot_id, bootstrap_version, cleared_version, updated_at
FROM reusable_workers;
DROP TABLE reusable_workers;
ALTER TABLE reusable_workers_warm RENAME TO reusable_workers;
