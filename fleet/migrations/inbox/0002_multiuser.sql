-- Mission 10: additive multi-user columns for existing Inbox stores.
-- The Worker also performs idempotent schema inspection/upgrade at startup.
-- Existing tasks with empty owner_user_id are backfilled to initial Owner by mission 12.
ALTER TABLE tasks ADD COLUMN owner_user_id TEXT NOT NULL DEFAULT '';
ALTER TABLE task_runs ADD COLUMN owner_user_id TEXT NOT NULL DEFAULT '';
ALTER TABLE task_changes ADD COLUMN owner_user_id TEXT NOT NULL DEFAULT '';
ALTER TABLE deliveries ADD COLUMN owner_user_id TEXT NOT NULL DEFAULT '';
ALTER TABLE devices ADD COLUMN owner_user_id TEXT NOT NULL DEFAULT '';
ALTER TABLE device_sessions ADD COLUMN owner_user_id TEXT NOT NULL DEFAULT '';
ALTER TABLE refresh_tokens ADD COLUMN owner_user_id TEXT NOT NULL DEFAULT '';
ALTER TABLE presence ADD COLUMN owner_user_id TEXT NOT NULL DEFAULT '';
ALTER TABLE subscriptions ADD COLUMN owner_user_id TEXT NOT NULL DEFAULT '';
ALTER TABLE action_tokens ADD COLUMN owner_user_id TEXT NOT NULL DEFAULT '';
ALTER TABLE events ADD COLUMN owner_user_id TEXT NOT NULL DEFAULT '';
CREATE TABLE IF NOT EXISTS unassigned_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  event_id TEXT NOT NULL,
  session_id TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT '',
  reason TEXT NOT NULL DEFAULT '',
  safe_json TEXT NOT NULL DEFAULT '{}',
  received_at INTEGER NOT NULL,
  resolved_at INTEGER,
  UNIQUE(source_id, generation, seq)
);
