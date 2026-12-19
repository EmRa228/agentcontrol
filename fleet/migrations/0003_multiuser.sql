-- Mission 06-12: Fleet multi-user identity, grants, roles and audit.
-- Idempotent; safe to rerun after 0001/0002 on an existing registry D1.
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  login_norm TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  role TEXT NOT NULL CHECK(role IN ('owner','member')),
  status TEXT NOT NULL DEFAULT 'invited' CHECK(status IN ('invited','enrolling','active','disabled')),
  password_record TEXT NOT NULL DEFAULT '',
  totp_cipher TEXT NOT NULL DEFAULT '',
  totp_last_step INTEGER NOT NULL DEFAULT 0,
  recovery_required INTEGER NOT NULL DEFAULT 0,
  auth_epoch INTEGER NOT NULL DEFAULT 1,
  scope_version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS one_active_owner
  ON users(role) WHERE role='owner' AND status IN ('active','enrolling');

CREATE TABLE IF NOT EXISTS user_sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  auth_epoch INTEGER NOT NULL,
  scope_version INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  created_at INTEGER NOT NULL,
  ip TEXT NOT NULL DEFAULT '',
  user_agent TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_user_sessions_user ON user_sessions(user_id, expires_at DESC);

CREATE TABLE IF NOT EXISTS login_challenges (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  purpose TEXT NOT NULL,
  epoch INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_login_challenges_expiry ON login_challenges(expires_at);

CREATE TABLE IF NOT EXISTS recovery_codes (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_hash TEXT NOT NULL,
  used_at INTEGER,
  created_at INTEGER NOT NULL,
  PRIMARY KEY(user_id, code_hash)
);

CREATE TABLE IF NOT EXISTS auth_state (
  id INTEGER PRIMARY KEY CHECK(id=1),
  migration_stage TEXT NOT NULL DEFAULT 'legacy',
  initial_owner_id TEXT,
  updated_at INTEGER NOT NULL
);
INSERT OR IGNORE INTO auth_state(id,migration_stage,updated_at) VALUES(1,'legacy',0);

CREATE TABLE IF NOT EXISTS auth_rate_limits (
  key TEXT PRIMARY KEY,
  attempts INTEGER NOT NULL DEFAULT 0,
  reset_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS invitations (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  purpose TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS user_grants (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  server_id TEXT NOT NULL,
  all_projects INTEGER NOT NULL DEFAULT 0,
  project_ids TEXT NOT NULL DEFAULT '[]',
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(user_id, server_id)
);
CREATE INDEX IF NOT EXISTS idx_user_grants_server ON user_grants(server_id);

CREATE TABLE IF NOT EXISTS recent_projects (
  user_id TEXT NOT NULL,
  server_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  touched_at INTEGER NOT NULL,
  PRIMARY KEY(user_id, server_id, project_id)
);
CREATE INDEX IF NOT EXISTS idx_user_recent ON recent_projects(user_id, touched_at DESC);

CREATE TABLE IF NOT EXISTS audit_events (
  id TEXT PRIMARY KEY,
  ts INTEGER NOT NULL,
  actor_id TEXT NOT NULL,
  action TEXT NOT NULL,
  server_id TEXT,
  project_id TEXT,
  oc_session_id TEXT,
  result TEXT NOT NULL,
  request_id TEXT,
  device_id TEXT,
  ip TEXT,
  detail_code TEXT
);
CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit_events(ts DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_audit_actor ON audit_events(actor_id, ts DESC);
CREATE INDEX IF NOT EXISTS idx_audit_action ON audit_events(action, ts DESC);

CREATE TABLE IF NOT EXISTS launch_grants (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  auth_epoch INTEGER NOT NULL,
  scope_version INTEGER NOT NULL,
  server_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  oc_session_id TEXT NOT NULL DEFAULT '',
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_launch_grants_user ON launch_grants(user_id, expires_at);
