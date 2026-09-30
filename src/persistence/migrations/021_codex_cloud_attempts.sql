CREATE TABLE codex_cloud_attempts (
  attempt_id TEXT PRIMARY KEY REFERENCES attempts(id),
  task_id TEXT NOT NULL REFERENCES tasks(id),
  environment_id TEXT NOT NULL,
  branch TEXT NOT NULL UNIQUE,
  snapshot_digest TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('submitting', 'submitted', 'quarantined')),
  cloud_task_id TEXT UNIQUE,
  cloud_task_url TEXT UNIQUE,
  created_at TEXT NOT NULL,
  submitted_at TEXT,
  CHECK (
    (status = 'submitting' AND cloud_task_id IS NULL AND cloud_task_url IS NULL)
    OR (status = 'submitted' AND cloud_task_id IS NOT NULL AND cloud_task_url IS NOT NULL)
    OR status = 'quarantined'
  )
) STRICT;

CREATE INDEX codex_cloud_attempts_by_status ON codex_cloud_attempts(status, created_at);
