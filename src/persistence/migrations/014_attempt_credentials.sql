CREATE TABLE attempts_with_credentials (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks (id),
  queue_entry_id TEXT NOT NULL UNIQUE REFERENCES queue_entries (id),
  work_type TEXT NOT NULL CHECK (work_type IN ('software', 'qa')),
  status TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'failed', 'blocked')),
  credential_digest TEXT NOT NULL CHECK (
    length(credential_digest) = 64
    AND credential_digest NOT GLOB '*[^0-9a-f]*'
  ),
  started_at TEXT NOT NULL,
  finished_at TEXT
) STRICT;

INSERT INTO attempts_with_credentials (
  id,
  task_id,
  queue_entry_id,
  work_type,
  status,
  credential_digest,
  started_at,
  finished_at
)
SELECT
  id,
  task_id,
  queue_entry_id,
  work_type,
  status,
  '0000000000000000000000000000000000000000000000000000000000000000',
  started_at,
  finished_at
FROM attempts;

DROP TABLE attempts;

ALTER TABLE attempts_with_credentials RENAME TO attempts;

CREATE UNIQUE INDEX one_running_attempt_per_task
  ON attempts (task_id)
  WHERE status = 'running';
