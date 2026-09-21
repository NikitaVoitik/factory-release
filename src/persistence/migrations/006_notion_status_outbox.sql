CREATE TABLE notion_status_updates (
  id INTEGER PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks (id),
  page_id TEXT NOT NULL,
  status TEXT NOT NULL
    CHECK (status IN ('Prepped', 'QA Passed', 'QA Failed')),
  created_at TEXT NOT NULL,
  delivered_at TEXT
) STRICT;

CREATE INDEX pending_notion_status_updates
  ON notion_status_updates (id)
  WHERE delivered_at IS NULL;
