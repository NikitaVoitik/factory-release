-- product-landing becomes a regular software repository. SQLite cannot alter a CHECK constraint,
-- so rebuild pull_requests with the widened repository list and preserve every row.
CREATE TABLE pull_requests_product_landing (
  id INTEGER PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  attempt_id TEXT REFERENCES attempts(id),
  kind TEXT NOT NULL CHECK (kind IN ('reference', 'publication')),
  repository TEXT NOT NULL CHECK (repository IN (
    'client', 'server', 'parser', 'social-data-package', 'admin_pannel',
    'extension', 'signaling', 'lambdas', 'viral_scraper', 'product-landing'
  )),
  branch TEXT NOT NULL,
  url TEXT NOT NULL,
  created_at TEXT NOT NULL
) STRICT;

INSERT INTO pull_requests_product_landing
  (id, task_id, attempt_id, kind, repository, branch, url, created_at)
SELECT id, task_id, attempt_id, kind, repository, branch, url, created_at
FROM pull_requests;

DROP TABLE pull_requests;
ALTER TABLE pull_requests_product_landing RENAME TO pull_requests;

CREATE UNIQUE INDEX one_publication_per_task_repository
ON pull_requests(task_id, repository)
WHERE kind = 'publication';

CREATE INDEX pull_requests_by_attempt
ON pull_requests(attempt_id);
