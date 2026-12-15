CREATE TABLE pull_requests (
  id INTEGER PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  attempt_id TEXT REFERENCES attempts(id),
  kind TEXT NOT NULL CHECK (kind IN ('reference', 'publication')),
  repository TEXT NOT NULL CHECK (repository IN (
    'client', 'server', 'parser', 'social-data-package', 'admin_pannel',
    'extension', 'signaling', 'lambdas', 'viral_scraper'
  )),
  branch TEXT NOT NULL,
  url TEXT NOT NULL,
  created_at TEXT NOT NULL
) STRICT;

CREATE UNIQUE INDEX one_publication_per_task_repository
ON pull_requests(task_id, repository)
WHERE kind = 'publication';

CREATE INDEX pull_requests_by_attempt
ON pull_requests(attempt_id);

INSERT INTO pull_requests (task_id, kind, repository, branch, url, created_at)
SELECT
  id,
  'reference',
  -- The repository is the second path segment of https://github.com/<owner>/<repository>/pull/<n>.
  substr(
    substr(
      substr(pull_request_url, length('https://github.com/') + 1),
      instr(substr(pull_request_url, length('https://github.com/') + 1), '/') + 1
    ),
    1,
    instr(
      substr(
        substr(pull_request_url, length('https://github.com/') + 1),
        instr(substr(pull_request_url, length('https://github.com/') + 1), '/') + 1
      ),
      '/'
    ) - 1
  ),
  pull_request_branch,
  pull_request_url,
  updated_at
FROM tasks
WHERE pull_request_branch IS NOT NULL
   OR pull_request_url IS NOT NULL;

ALTER TABLE tasks DROP COLUMN pull_request_branch;
ALTER TABLE tasks DROP COLUMN pull_request_url;
ALTER TABLE tasks DROP COLUMN side;
