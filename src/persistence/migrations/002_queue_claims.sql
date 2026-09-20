CREATE TABLE queue_entries_with_claims (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks (id),
  work_type TEXT NOT NULL CHECK (work_type IN ('software', 'qa')),
  status TEXT NOT NULL CHECK (status IN ('queued', 'claimed', 'consumed')),
  claim_id TEXT,
  created_at TEXT NOT NULL,
  claimed_at TEXT,
  consumed_at TEXT,
  CHECK (
    (status = 'queued' AND claim_id IS NULL AND claimed_at IS NULL)
    OR (status IN ('claimed', 'consumed') AND claim_id IS NOT NULL AND claimed_at IS NOT NULL)
  )
) STRICT;

INSERT INTO queue_entries_with_claims (
  id,
  task_id,
  work_type,
  status,
  claim_id,
  created_at,
  claimed_at,
  consumed_at
)
SELECT
  id,
  task_id,
  work_type,
  status,
  CASE WHEN status = 'consumed' THEN 'migrated:' || id ELSE NULL END,
  created_at,
  CASE WHEN status = 'consumed' THEN consumed_at ELSE NULL END,
  consumed_at
FROM queue_entries;

DROP TABLE queue_entries;

ALTER TABLE queue_entries_with_claims RENAME TO queue_entries;

CREATE UNIQUE INDEX one_active_queue_entry_per_task
  ON queue_entries (task_id)
  WHERE status IN ('queued', 'claimed');

CREATE UNIQUE INDEX unique_queue_claim
  ON queue_entries (claim_id)
  WHERE claim_id IS NOT NULL;
