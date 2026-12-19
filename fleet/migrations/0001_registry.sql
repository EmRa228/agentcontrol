CREATE TABLE IF NOT EXISTS servers(id TEXT PRIMARY KEY, metadata TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1);
CREATE UNIQUE INDEX IF NOT EXISTS server_name ON servers(lower(json_extract(metadata,'$.name')));
CREATE UNIQUE INDEX IF NOT EXISTS server_url ON servers(json_extract(metadata,'$.url'));
CREATE TABLE IF NOT EXISTS server_credentials(server_id TEXT PRIMARY KEY REFERENCES servers(id) ON DELETE CASCADE,ciphertext TEXT NOT NULL,key_version TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS activity(server_id TEXT PRIMARY KEY REFERENCES servers(id) ON DELETE CASCADE,last_accessed_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS registry_state(id INTEGER PRIMARY KEY CHECK(id=1), migrated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY, kind TEXT NOT NULL, request_key TEXT UNIQUE NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, stage TEXT NOT NULL, target TEXT NOT NULL, lease INTEGER DEFAULT 0,options TEXT NOT NULL DEFAULT '{}');
CREATE TABLE IF NOT EXISTS job_targets(job_id TEXT REFERENCES jobs(id) ON DELETE CASCADE, server_id TEXT, ordinal INTEGER, stage TEXT, detail TEXT, PRIMARY KEY(job_id,server_id));

CREATE UNIQUE INDEX IF NOT EXISTS one_active_rollout ON jobs(kind) WHERE kind='rollout' AND stage IN ('queued','running');
