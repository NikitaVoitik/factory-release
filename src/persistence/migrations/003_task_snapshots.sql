ALTER TABLE tasks
  ADD COLUMN source TEXT NOT NULL DEFAULT 'cli'
  CHECK (source IN ('notion', 'cli'));

ALTER TABLE tasks
  ADD COLUMN source_id TEXT;

ALTER TABLE tasks
  ADD COLUMN title TEXT NOT NULL DEFAULT '';

ALTER TABLE tasks
  ADD COLUMN summary TEXT;

ALTER TABLE tasks
  ADD COLUMN description TEXT NOT NULL DEFAULT '';

ALTER TABLE tasks
  ADD COLUMN side TEXT
  CHECK (side IS NULL OR side IN ('Parser', 'Back', 'Front', 'Product', 'Design'));

ALTER TABLE tasks
  ADD COLUMN task_types TEXT NOT NULL DEFAULT '[]'
  CHECK (json_valid(task_types) AND json_type(task_types) = 'array');

CREATE UNIQUE INDEX unique_task_source
  ON tasks (source, source_id)
  WHERE source_id IS NOT NULL;
