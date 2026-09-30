CREATE TABLE reusable_workers (
  worker_id TEXT PRIMARY KEY,
  instance_id TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL CHECK (state IN ('stopped', 'starting', 'running', 'stopping', 'quarantined')),
  generation INTEGER NOT NULL DEFAULT 0 CHECK (generation >= 0),
  attempt_id TEXT UNIQUE REFERENCES attempts(id),
  boot_id TEXT,
  last_boot_id TEXT,
  bootstrap_version INTEGER CHECK (bootstrap_version IS NULL OR bootstrap_version > 0),
  cleared_version INTEGER CHECK (cleared_version IS NULL OR cleared_version > 0),
  updated_at TEXT NOT NULL,
  CHECK (
    (state = 'stopped' AND attempt_id IS NULL AND boot_id IS NULL AND bootstrap_version IS NULL)
    OR (state = 'starting' AND attempt_id IS NOT NULL AND boot_id IS NULL)
    OR (state IN ('running', 'stopping') AND attempt_id IS NOT NULL AND boot_id IS NOT NULL)
    OR (state = 'quarantined' AND attempt_id IS NOT NULL)
  )
) STRICT;
