ALTER TABLE codex_cloud_attempts ADD COLUMN backend TEXT NOT NULL DEFAULT 'legacy'
  CHECK (backend IN ('legacy', 'codex-new-cloud'));
ALTER TABLE codex_cloud_attempts ADD COLUMN cloud_turn_id TEXT;
ALTER TABLE codex_cloud_attempts ADD COLUMN environment_corroborated INTEGER NOT NULL DEFAULT 0
  CHECK (environment_corroborated IN (0, 1));
