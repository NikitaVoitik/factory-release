-- Factory no longer reads, stores, or branches on task complexity.
ALTER TABLE tasks DROP COLUMN complexity;
