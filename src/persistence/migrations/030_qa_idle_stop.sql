-- Idle shutdown owns no invocation, but must fence admission until EC2 is stopped.
-- Preserve every row; only the permitted shape of "stopping" changes.
CREATE TABLE reusable_workers_idle_stop (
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
    OR (state = 'stopping' AND attempt_id IS NULL AND qa_session_lease_id IS NULL AND boot_id IS NULL AND bootstrap_version IS NULL AND last_boot_id IS NOT NULL AND cleared_version IS NOT NULL)
    OR (state = 'starting' AND (attempt_id IS NOT NULL OR qa_session_lease_id IS NOT NULL) AND boot_id IS NULL)
    OR (state IN ('running', 'stopping', 'releasing') AND (attempt_id IS NOT NULL OR qa_session_lease_id IS NOT NULL) AND boot_id IS NOT NULL)
    OR state = 'quarantined'
  )
) STRICT;
INSERT INTO reusable_workers_idle_stop
  (worker_id, instance_id, state, generation, attempt_id, qa_session_lease_id, boot_id, last_boot_id, bootstrap_version, cleared_version, updated_at)
SELECT worker_id, instance_id, state, generation, attempt_id, qa_session_lease_id, boot_id, last_boot_id, bootstrap_version, cleared_version, updated_at
FROM reusable_workers;
DROP TABLE reusable_workers;
ALTER TABLE reusable_workers_idle_stop RENAME TO reusable_workers;
