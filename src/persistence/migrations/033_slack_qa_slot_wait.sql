-- A Slack turn the QA slot cannot take yet waits durably with its input instead
-- of blocking. waiting_since is its place in the slot's first-come line: kept while
-- it waits and while it resumes, cleared when QA admits it or the turn ends.
CREATE TABLE slack_threads_waiting (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  thread_ts TEXT NOT NULL,
  initial_text TEXT NOT NULL,
  agent_name TEXT,
  session_ref TEXT,
  incorporated_ts TEXT,
  state TEXT NOT NULL CHECK (
    state IN ('idle', 'selecting', 'executing', 'waiting', 'posting', 'blocked')
  ),
  claim_id TEXT,
  captured_ts TEXT,
  issue TEXT,
  waiting_since TEXT,
  UNIQUE(workspace_id, channel_id, thread_ts),
  CHECK (
    (state = 'idle' AND claim_id IS NULL AND captured_ts IS NULL)
    OR (state IN ('selecting', 'executing', 'posting') AND claim_id IS NOT NULL AND captured_ts IS NOT NULL)
    OR (state = 'waiting' AND claim_id IS NULL AND captured_ts IS NULL
      AND agent_name IS NOT NULL AND waiting_since IS NOT NULL)
    OR state = 'blocked'
  ),
  CHECK (waiting_since IS NULL OR state IN ('waiting', 'executing'))
) STRICT;
INSERT INTO slack_threads_waiting (
  id, workspace_id, channel_id, thread_ts, initial_text, agent_name, session_ref,
  incorporated_ts, state, claim_id, captured_ts, issue
) SELECT
  id, workspace_id, channel_id, thread_ts, initial_text, agent_name, session_ref,
  incorporated_ts, state, claim_id, captured_ts, issue
FROM slack_threads;
DROP TABLE slack_threads;
ALTER TABLE slack_threads_waiting RENAME TO slack_threads;
