CREATE TABLE tasks (
  id TEXT PRIMARY KEY,
  complexity TEXT NOT NULL
    CHECK (complexity IN ('XS', 'S', 'S+', 'M', 'L', 'XL')),
  state TEXT NOT NULL
    CHECK (
      state IN (
        'received',
        'software_queued',
        'implementing',
        'prepped',
        'qa_queued',
        'in_qa',
        'qa_failed',
        'qa_passed',
        'blocked'
      )
    ),
  version INTEGER NOT NULL CHECK (version > 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE queue_entries (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks (id),
  work_type TEXT NOT NULL CHECK (work_type IN ('software', 'qa')),
  status TEXT NOT NULL CHECK (status IN ('queued', 'consumed')),
  created_at TEXT NOT NULL,
  consumed_at TEXT
) STRICT;

CREATE UNIQUE INDEX one_queued_entry_per_task
  ON queue_entries (task_id)
  WHERE status = 'queued';

CREATE TABLE attempts (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks (id),
  queue_entry_id TEXT NOT NULL UNIQUE REFERENCES queue_entries (id),
  work_type TEXT NOT NULL CHECK (work_type IN ('software', 'qa')),
  status TEXT NOT NULL
    CHECK (status IN ('running', 'succeeded', 'failed', 'blocked')),
  started_at TEXT NOT NULL,
  finished_at TEXT
) STRICT;

CREATE UNIQUE INDEX one_running_attempt_per_task
  ON attempts (task_id)
  WHERE status = 'running';

CREATE TABLE transitions (
  id INTEGER PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks (id),
  task_version INTEGER NOT NULL CHECK (task_version > 0),
  event_type TEXT NOT NULL,
  from_state TEXT,
  to_state TEXT NOT NULL,
  queue_entry_id TEXT REFERENCES queue_entries (id),
  attempt_id TEXT REFERENCES attempts (id),
  created_at TEXT NOT NULL,
  UNIQUE (task_id, task_version)
) STRICT;

CREATE INDEX transitions_by_task
  ON transitions (task_id, task_version);
