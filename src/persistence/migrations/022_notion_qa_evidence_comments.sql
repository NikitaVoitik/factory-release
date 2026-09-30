CREATE TABLE notion_qa_evidence_comments (
  attempt_id TEXT PRIMARY KEY REFERENCES qa_reports(attempt_id),
  task_id TEXT NOT NULL REFERENCES tasks(id),
  page_id TEXT NOT NULL,
  url TEXT NOT NULL,
  post_intent_token TEXT,
  delivered_at TEXT
) STRICT;
