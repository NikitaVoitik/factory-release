CREATE TABLE notion_trigger_events (
  id INTEGER PRIMARY KEY,
  page_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status = 'In QA'),
  edited_at TEXT NOT NULL,
  task_id TEXT REFERENCES tasks(id),
  outcome TEXT NOT NULL CHECK (
    outcome IN ('accepted', 'rejected_active', 'baseline', 'rejected_snapshot')
  ),
  created_at TEXT NOT NULL,
  UNIQUE (page_id, status, edited_at)
) STRICT;

CREATE INDEX notion_trigger_events_by_page
  ON notion_trigger_events (page_id, created_at);

CREATE TABLE notion_poll_state (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  initialized_at TEXT NOT NULL
) STRICT;
