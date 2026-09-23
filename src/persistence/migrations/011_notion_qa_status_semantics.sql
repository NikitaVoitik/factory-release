ALTER TABLE queue_entries ADD COLUMN notion_trigger_status TEXT
  CHECK (notion_trigger_status IN ('Prepped', 'In QA'));

CREATE TABLE notion_trigger_events_new (
  id INTEGER PRIMARY KEY,
  page_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('Prepped', 'In QA')),
  edited_at TEXT NOT NULL,
  task_id TEXT REFERENCES tasks(id),
  outcome TEXT NOT NULL CHECK (
    outcome IN ('accepted', 'rejected_active', 'baseline', 'rejected_snapshot')
  ),
  created_at TEXT NOT NULL,
  UNIQUE (page_id, status, edited_at)
) STRICT;

INSERT INTO notion_trigger_events_new
SELECT * FROM notion_trigger_events;

DROP TABLE notion_trigger_events;
ALTER TABLE notion_trigger_events_new RENAME TO notion_trigger_events;

CREATE INDEX notion_trigger_events_by_page
  ON notion_trigger_events (page_id, created_at);
