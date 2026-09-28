CREATE TABLE work_orders (
  attempt_id TEXT PRIMARY KEY REFERENCES attempts(id),
  task_id TEXT NOT NULL REFERENCES tasks(id),
  snapshot_json TEXT NOT NULL CHECK (json_valid(snapshot_json)),
  status TEXT NOT NULL DEFAULT 'reserved' CHECK (status IN ('reserved', 'quarantined')),
  reserved_at TEXT NOT NULL,
  quarantined_at TEXT
) STRICT;

CREATE TRIGGER work_order_snapshot_immutable
BEFORE UPDATE OF snapshot_json ON work_orders
BEGIN
  SELECT RAISE(ABORT, 'work order snapshots cannot be updated');
END;

CREATE INDEX work_orders_by_task ON work_orders(task_id, reserved_at);
