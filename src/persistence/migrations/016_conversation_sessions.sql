CREATE TABLE conversation_sessions (
  id TEXT PRIMARY KEY NOT NULL,
  agent_name TEXT NOT NULL,
  thread_id TEXT NOT NULL UNIQUE,
  config_snapshot TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version >= 1),
  status TEXT NOT NULL CHECK (status IN ('idle', 'running', 'blocked')),
  snapshot_key TEXT NOT NULL,
  snapshot_relative_path TEXT NOT NULL,
  snapshot_sha256 TEXT NOT NULL,
  snapshot_bytes INTEGER NOT NULL CHECK (snapshot_bytes BETWEEN 1 AND 67108864),
  claim_id TEXT,
  CONSTRAINT conversation_status_claim CHECK (
    (status = 'idle' AND claim_id IS NULL)
    OR (status IN ('running', 'blocked') AND claim_id IS NOT NULL)
  )
) STRICT;
