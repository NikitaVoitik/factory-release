-- Rebuild rather than editing migration 016: existing databases need the new
-- constraint too. Preserve session identity, state, claim and credential.
CREATE TABLE conversation_sessions_larger (
  id TEXT PRIMARY KEY NOT NULL,
  agent_name TEXT NOT NULL,
  thread_id TEXT NOT NULL UNIQUE,
  config_snapshot TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version >= 1),
  status TEXT NOT NULL CHECK (status IN ('idle', 'running', 'blocked')),
  snapshot_key TEXT NOT NULL,
  snapshot_relative_path TEXT NOT NULL,
  snapshot_sha256 TEXT NOT NULL,
  snapshot_bytes INTEGER NOT NULL CHECK (snapshot_bytes BETWEEN 1 AND 268435456),
  claim_id TEXT,
  credential_digest TEXT CHECK (
    credential_digest IS NULL OR (
      status = 'running' AND length(credential_digest) = 64
      AND credential_digest NOT GLOB '*[^0-9a-f]*'
    )
  ),
  CONSTRAINT conversation_status_claim CHECK (
    (status = 'idle' AND claim_id IS NULL)
    OR (status IN ('running', 'blocked') AND claim_id IS NOT NULL)
  )
) STRICT;
INSERT INTO conversation_sessions_larger SELECT * FROM conversation_sessions;
DROP TABLE conversation_sessions;
ALTER TABLE conversation_sessions_larger RENAME TO conversation_sessions;
