CREATE TABLE notion_status_updates_new (
  id INTEGER PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks (id),
  page_id TEXT NOT NULL,
  status TEXT NOT NULL
    CHECK (status IN ('Prepped', 'In review', 'QA Passed', 'QA Failed')),
  created_at TEXT NOT NULL,
  delivered_at TEXT
) STRICT;

INSERT INTO notion_status_updates_new (id, task_id, page_id, status, created_at, delivered_at)
SELECT id, task_id, page_id, status, created_at, delivered_at
FROM notion_status_updates;

DROP TABLE notion_status_updates;
ALTER TABLE notion_status_updates_new RENAME TO notion_status_updates;

CREATE INDEX pending_notion_status_updates
  ON notion_status_updates (id)
  WHERE delivered_at IS NULL;
