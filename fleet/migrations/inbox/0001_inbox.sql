-- Agent Inbox: independent D1 schema. Never reuse the registry tables.
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
INSERT OR IGNORE INTO meta(key,value) VALUES('change_seq','0');
INSERT OR IGNORE INTO meta(key,value) VALUES('auth_epoch','1');

CREATE TABLE IF NOT EXISTS sources (
  server_id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL UNIQUE,
  generation INTEGER NOT NULL DEFAULT 1,
  key_id TEXT NOT NULL UNIQUE,
  encrypted_key TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  paused INTEGER NOT NULL DEFAULT 0,
  last_seq INTEGER NOT NULL DEFAULT 0,
  last_contact INTEGER,
  compat TEXT NOT NULL DEFAULT '{}',
  last_error TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS ingest_nonces (
  key_id TEXT NOT NULL,
  nonce TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY(key_id, nonce)
);
CREATE INDEX IF NOT EXISTS idx_ingest_nonces_expiry ON ingest_nonces(expires_at);

CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  owner_user_id TEXT NOT NULL DEFAULT '',
  task_id TEXT,
  run_id TEXT,
  kind TEXT NOT NULL,
  occurred_at INTEGER NOT NULL,
  safe_json TEXT NOT NULL,
  hash TEXT NOT NULL DEFAULT '',
  received_at INTEGER NOT NULL,
  UNIQUE(source_id, generation, seq)
);
CREATE INDEX IF NOT EXISTS idx_events_task ON events(task_id, occurred_at DESC);
CREATE TRIGGER IF NOT EXISTS events_seq_guard
BEFORE INSERT ON events
WHEN NEW.seq != COALESCE((SELECT last_seq FROM sources WHERE source_id=NEW.source_id AND generation=NEW.generation), -1) + 1
BEGIN
  SELECT RAISE(ABORT, 'seq_gap');
END;

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  server_id TEXT NOT NULL,
  owner_user_id TEXT NOT NULL DEFAULT '',
  provider TEXT NOT NULL DEFAULT 'opencode',
  session_id TEXT NOT NULL,
  project_ref TEXT NOT NULL DEFAULT '',
  location_ref TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL DEFAULT 'running',
  run_id TEXT NOT NULL DEFAULT '',
  revision INTEGER NOT NULL DEFAULT 1,
  attention_rev INTEGER NOT NULL DEFAULT 0,
  seen_rev INTEGER NOT NULL DEFAULT 0,
  done_rev INTEGER NOT NULL DEFAULT 0,
  pinned INTEGER NOT NULL DEFAULT 0,
  snooze_until INTEGER,
  snoozed_at INTEGER,
  muted INTEGER NOT NULL DEFAULT 0,
  parent_task_id TEXT,
  started_at INTEGER,
  changed_at INTEGER NOT NULL,
  last_progress_at INTEGER,
  reason_code TEXT NOT NULL DEFAULT '',
  reason TEXT NOT NULL DEFAULT '',
  last_request_id TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(server_id, provider, session_id)
);
CREATE INDEX IF NOT EXISTS idx_tasks_list ON tasks(pinned DESC, changed_at DESC, id);
CREATE INDEX IF NOT EXISTS idx_tasks_open ON tasks(done_rev, attention_rev, changed_at);
CREATE INDEX IF NOT EXISTS idx_tasks_server ON tasks(server_id, changed_at DESC);

CREATE TABLE IF NOT EXISTS task_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  owner_user_id TEXT NOT NULL DEFAULT '',
  provider TEXT NOT NULL DEFAULT 'opencode',
  state TEXT NOT NULL,
  started_at INTEGER,
  changed_at INTEGER NOT NULL,
  reason_code TEXT NOT NULL DEFAULT '',
  reason TEXT NOT NULL DEFAULT '',
  UNIQUE(task_id, run_id)
);
CREATE INDEX IF NOT EXISTS idx_task_runs_task ON task_runs(task_id, changed_at DESC);

CREATE TABLE IF NOT EXISTS task_changes (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL,
  server_id TEXT NOT NULL,
  owner_user_id TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0,
  attention_rev INTEGER NOT NULL DEFAULT 0,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_task_changes_task ON task_changes(task_id, seq DESC);

CREATE TABLE IF NOT EXISTS deliveries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL,
  owner_user_id TEXT NOT NULL DEFAULT '',
  attention_rev INTEGER NOT NULL DEFAULT 0,
  target_id TEXT NOT NULL,
  channel TEXT NOT NULL,
  purpose TEXT NOT NULL DEFAULT 'notify',
  due_at INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'queued',
  lease_until INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error_code TEXT NOT NULL DEFAULT '',
  sent_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(task_id, attention_rev, target_id, channel, purpose)
);
CREATE INDEX IF NOT EXISTS idx_deliveries_due ON deliveries(state, due_at, id);
CREATE INDEX IF NOT EXISTS idx_deliveries_task ON deliveries(task_id, attention_rev);

CREATE TABLE IF NOT EXISTS devices (
  id TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL DEFAULT '',
  label TEXT NOT NULL DEFAULT '',
  user_agent TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  last_used INTEGER,
  last_seen INTEGER,
  revoked_at INTEGER,
  auth_epoch INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS device_sessions (
  token_hash TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL DEFAULT '',
  device_id TEXT NOT NULL,
  family_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  last_seen INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_device_sessions_device ON device_sessions(device_id);
CREATE INDEX IF NOT EXISTS idx_device_sessions_expiry ON device_sessions(expires_at);
CREATE TABLE IF NOT EXISTS refresh_tokens (
  token_hash TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL DEFAULT '',
  device_id TEXT NOT NULL,
  family_id TEXT NOT NULL,
  generation INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  revoked_at INTEGER,
  grace_until INTEGER,
  replacement_hash TEXT,
  replacement_token_enc TEXT
);
CREATE INDEX IF NOT EXISTS idx_refresh_family ON refresh_tokens(family_id);
CREATE INDEX IF NOT EXISTS idx_refresh_device ON refresh_tokens(device_id);

CREATE TABLE IF NOT EXISTS preferences (
  owner_user_id TEXT NOT NULL DEFAULT '',
  scope TEXT NOT NULL,
  scope_id TEXT NOT NULL DEFAULT '',
  channel TEXT NOT NULL DEFAULT 'global',
  settings_json TEXT NOT NULL DEFAULT '{}',
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(owner_user_id, scope, scope_id, channel)
);

CREATE TABLE IF NOT EXISTS presence (
  presence_id TEXT NOT NULL,
  owner_user_id TEXT NOT NULL DEFAULT '',
  task_id TEXT NOT NULL DEFAULT '',
  client_id TEXT NOT NULL DEFAULT '',
  device_id TEXT,
  visible INTEGER NOT NULL DEFAULT 0,
  focused INTEGER NOT NULL DEFAULT 0,
  visible_until INTEGER NOT NULL,
  active_until INTEGER NOT NULL,
  last_interaction_at INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(presence_id, task_id)
);
CREATE INDEX IF NOT EXISTS idx_presence_active ON presence(active_until, visible_until);

CREATE TABLE IF NOT EXISTS subscriptions (
  endpoint_hash TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL DEFAULT '',
  device_id TEXT NOT NULL,
  ciphertext TEXT NOT NULL,
  vapid_kid TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_ok INTEGER,
  disabled_at INTEGER,
  last_error TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_subscriptions_device ON subscriptions(device_id, disabled_at);

CREATE TABLE IF NOT EXISTS action_tokens (
  token_hash TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL DEFAULT '',
  task_id TEXT NOT NULL,
  attention_rev INTEGER NOT NULL,
  action TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  created_at INTEGER NOT NULL
);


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

CREATE TABLE IF NOT EXISTS audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  actor TEXT NOT NULL DEFAULT 'fleet',
  action TEXT NOT NULL,
  target TEXT NOT NULL DEFAULT '',
  detail TEXT NOT NULL DEFAULT '',
  ip TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_inbox_audit_ts ON audit(ts DESC);

CREATE TABLE IF NOT EXISTS idempotency (
  key TEXT PRIMARY KEY,
  response_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_idempotency_created ON idempotency(created_at);

