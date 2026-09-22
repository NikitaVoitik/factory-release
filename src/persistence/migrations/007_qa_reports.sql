CREATE TABLE qa_reports (
  attempt_id TEXT PRIMARY KEY REFERENCES attempts (id),
  task_id TEXT NOT NULL REFERENCES tasks (id),
  report_json TEXT NOT NULL CHECK (json_valid(report_json)),
  created_at TEXT NOT NULL
) STRICT;

CREATE INDEX qa_reports_by_task
  ON qa_reports (task_id, created_at);
