#!/usr/bin/env node
// Operator-only local cutover rehearsal and migration helper.
// Modes: dry-run | verify | apply | resume.
// It operates on a local state snapshot (legacy KV JSON + optional local SQLite
// copies of registry D1, Inbox storage and panel.db), never exposes HTTP routes,
// prints no secrets, and writes/restores encrypted backups when FLEET_ENC_KEY is
// supplied (protected 0600 files otherwise for local rehearsal).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';

const args = process.argv.slice(2);
const arg = (name, fallback = '') => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : fallback;
};
const usage = `Usage: node scripts/migrate-multiuser.mjs --mode dry-run|verify|apply|resume --state-dir DIR --login LOGIN --operation-id ID [--registry-db PATH] [--inbox-db PATH] [--panel-db PATH]`;
const mode = arg('--mode', 'dry-run');
if (args.includes('--help') || !['dry-run', 'verify', 'apply', 'resume'].includes(mode)) {
  console.log(usage);
  process.exit(args.includes('--help') ? 0 : 2);
}
const stateDir = path.resolve(arg('--state-dir', process.env.STATE_DIR || '/var/lib/agentcontrol'));
const operationId = String(arg('--operation-id', '')).trim();
const login = String(arg('--login', '')).trim().toLowerCase();
const registryPath = path.resolve(arg('--registry-db', path.join(stateDir, 'registry.db')));
const inboxPath = path.resolve(arg('--inbox-db', path.join(stateDir, 'inbox.db')));
const panelPath = path.resolve(arg('--panel-db', path.join(stateDir, 'panel.db')));
const legacyPath = path.resolve(arg('--legacy-file', path.join(stateDir, 'fleet-state.json')));
const checkpointPath = operationId && /^[A-Za-z0-9._:-]{1,128}$/.test(operationId) ? path.join(stateDir, `multiuser-migration-${operationId}.json`) : '';
const lockPath = path.join(stateDir, 'multiuser-migration.lock');
const migrationsDir = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../migrations');

function fail(message, code = 1) { console.error(message); process.exit(code); }
function safeReadJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}
function sha256File(file) {
  if (!fs.existsSync(file)) return null;
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}
function sanitize(value, depth = 0) {
  if (depth > 4) return '[truncated]';
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.slice(0, 50).map((item) => sanitize(item, depth + 1));
  if (typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      if (/secret|token|password|seed|key|cookie|auth/i.test(key) && typeof item === 'string') out[key] = '[redacted]';
      else out[key] = sanitize(item, depth + 1);
    }
    return out;
  }
  return value;
}
function openDb(file) { return new DatabaseSync(file); }
function tableExists(db, table) {
  return Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table));
}
function tableCount(db, table) {
  try { return tableExists(db, table) ? Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n) : null; } catch { return null; }
}
function tableColumns(db, table) {
  try { return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((row) => String(row.name))); } catch { return new Set(); }
}
function runSqlFile(db, file) {
  const sql = fs.readFileSync(file, 'utf8');
  db.exec(sql);
}

const encryptionKey = (() => {
  const raw = process.env.FLEET_ENC_KEY || '';
  if (!raw) return null;
  try { const key = Buffer.from(raw, 'base64'); return key.length === 32 ? key : null; } catch { return null; }
})();
function encryptBackup(data) {
  if (!encryptionKey) return {encrypted: false, data};
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', encryptionKey, iv);
  const ciphertext = Buffer.concat([cipher.update(data), cipher.final()]);
  return {encrypted: true, iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: ciphertext};
}
function decryptBackup(entry, raw) {
  if (!entry.encrypted) return raw;
  if (!encryptionKey) throw new Error('FLEET_ENC_KEY is required to verify encrypted backups');
  const decipher = crypto.createDecipheriv('aes-256-gcm', encryptionKey, Buffer.from(entry.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(entry.tag, 'base64'));
  return Buffer.concat([decipher.update(raw), decipher.final()]);
}

function inventory() {
  const out = {operation_id: operationId || null, files: {}, legacy: {}, registry: {}, inbox: {}, panel: {}};
  for (const [name, file] of [['legacy', legacyPath], ['registry', registryPath], ['inbox', inboxPath], ['panel', panelPath]]) {
    out.files[name] = fs.existsSync(file) ? {present: true, bytes: fs.statSync(file).size, sha256: sha256File(file)} : {present: false};
  }
  const legacy = safeReadJson(legacyPath);
  if (legacy) {
    out.legacy = {
      has_auth: Boolean(legacy.fleet_auth && legacy.fleet_auth.salt && legacy.fleet_auth.hash),
      has_totp: Boolean(legacy.fleet_totp && legacy.fleet_totp.enabled && legacy.fleet_totp.secret),
      recent_projects: Array.isArray(legacy.recent_projects) ? legacy.recent_projects.length : 0,
      servers: Array.isArray(legacy.servers) ? legacy.servers.length : 0,
    };
  }
  if (fs.existsSync(registryPath)) {
    const db = openDb(registryPath);
    try {
      out.registry = {
        users: tableCount(db, 'users'),
        owners: tableExists(db, 'users') ? Number(db.prepare("SELECT COUNT(*) AS n FROM users WHERE role='owner' AND status IN ('active','enrolling')").get().n) : null,
        user_sessions: tableCount(db, 'user_sessions'),
        recent_projects: tableCount(db, 'recent_projects'),
        audit_events: tableCount(db, 'audit_events'),
        jobs: tableCount(db, 'jobs'),
        state: tableExists(db, 'auth_state') ? (db.prepare('SELECT migration_stage,initial_owner_id FROM auth_state WHERE id=1').get() || null) : null,
      };
    } catch { out.registry = {unreadable: true}; } finally { db.close(); }
  }
  if (fs.existsSync(inboxPath)) {
    const db = openDb(inboxPath);
    try {
      const tasks = tableExists(db, 'tasks');
      const ownerCol = tableColumns(db, 'tasks').has('owner_user_id');
      out.inbox = {
        tasks: tableCount(db, 'tasks'),
        assigned_tasks: tasks && ownerCol ? Number(db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE owner_user_id<>''").get().n) : null,
        unowned_tasks: tasks && ownerCol ? Number(db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE owner_user_id=''").get().n) : null,
        unassigned_events: tableCount(db, 'unassigned_events'),
        devices: tableCount(db, 'devices'),
        subscriptions: tableCount(db, 'subscriptions'),
        preferences: tableCount(db, 'preferences'),
        channels_owner: tableExists(db, 'meta') && tableColumns(db, 'meta').has('key')
          ? Number(db.prepare("SELECT COUNT(*) AS n FROM meta WHERE key LIKE 'channels:%'").get().n) : 0,
      };
    } catch { out.inbox = {unreadable: true}; } finally { db.close(); }
  }
  if (fs.existsSync(panelPath)) {
    const db = openDb(panelPath);
    try {
      out.panel = {tables: tableExists(db, 'agent_sources') ? db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().length : 0};
    } catch { out.panel = {unreadable: true}; } finally { db.close(); }
  }
  return out;
}

function normalizeLogin(value) { return String(value || '').trim().toLowerCase().slice(0, 254); }
function legacyPasswordRecord(legacy) {
  const auth = legacy?.fleet_auth;
  if (auth && typeof auth.salt === 'string' && typeof auth.hash === 'string' && auth.salt && auth.hash) return `pbkdf2$1$${auth.salt}$${auth.hash}`;
  return '';
}
function legacyTotpCipher(legacy) {
  const totp = legacy?.fleet_totp;
  if (!totp || !totp.enabled || typeof totp.secret !== 'string' || !totp.secret) return '';
  if (totp.secret.startsWith('enc:')) return totp.secret;
  if (!encryptionKey) return '';
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', encryptionKey, iv);
  const encrypted = Buffer.concat([cipher.update(totp.secret, 'utf8'), cipher.final()]);
  return `enc:${iv.toString('base64')}.${Buffer.concat([encrypted, cipher.getAuthTag()]).toString('base64')}`;
}

function migrateRegistry(legacy, ownerId) {
  const db = openDb(registryPath);
  try {
    db.exec('PRAGMA foreign_keys=ON');
    runSqlFile(db, path.join(migrationsDir, '0001_registry.sql'));
    runSqlFile(db, path.join(migrationsDir, '0002_rollout_guard.sql'));
    runSqlFile(db, path.join(migrationsDir, '0003_multiuser.sql'));
    const now = Date.now();
    const norm = normalizeLogin(login);
    if (!norm) throw new Error('--login is required for the initial Owner');
    let existingOwner = db.prepare("SELECT * FROM users WHERE role='owner' ORDER BY created_at LIMIT 1").get();
    if (existingOwner && existingOwner.login_norm !== norm) throw new Error('A different Owner already exists; refusing to create a second Owner');
    if (!existingOwner) {
      const record = legacyPasswordRecord(legacy);
      if (!record) throw new Error('Verified legacy fleet_auth password record is required; refusing to keep a shared password fallback');
      const cipher = legacyTotpCipher(legacy);
      const status = cipher ? 'active' : 'enrolling';
      db.prepare(
        `INSERT INTO users(id,login_norm,display_name,role,status,password_record,totp_cipher,auth_epoch,scope_version,created_at,updated_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
      ).run(ownerId, norm, norm, 'owner', status, record, cipher, 1, 1, now, now);
      existingOwner = db.prepare('SELECT * FROM users WHERE id=?').get(ownerId);
    }
    const owner = existingOwner;
    db.prepare(
      "INSERT INTO auth_state(id,migration_stage,initial_owner_id,updated_at) VALUES(1,'cutover',?,?) ON CONFLICT(id) DO UPDATE SET migration_stage='cutover', initial_owner_id=COALESCE(initial_owner_id,excluded.initial_owner_id), updated_at=excluded.updated_at",
    ).run(owner.id, now);
    const recent = Array.isArray(legacy?.recent_projects) ? legacy.recent_projects : [];
    let migratedRecent = 0;
    for (const item of recent) {
      if (!item || typeof item !== 'object') continue;
      const serverId = String(item.serverId || item.server_id || '').slice(0, 120);
      const project = String(item.project || item.project_id || '').slice(0, 200);
      if (!serverId || !project) continue;
      const touched = Number(item.touchedAt || item.touched_at || now) || now;
      const stamp = touched < 1e12 ? touched * 1000 : touched;
      db.prepare(
        `INSERT INTO recent_projects(user_id,server_id,project_id,touched_at) VALUES(?,?,?,?)
         ON CONFLICT(user_id,server_id,project_id) DO UPDATE SET touched_at=max(touched_at,excluded.touched_at)`,
      ).run(owner.id, serverId, project, stamp);
      migratedRecent += 1;
    }
    return {owner_id: owner.id, owner_login: owner.login_norm, owner_status: owner.status, recent_migrated: migratedRecent, users: tableCount(db, 'users')};
  } finally { db.close(); }
}

function ensureInboxSchema(db) {
  if (!tableExists(db, 'tasks')) runSqlFile(db, path.join(migrationsDir, 'inbox/0001_inbox.sql'));
  const columns = (table) => tableColumns(db, table);
  const ensure = (table, column, ddl) => {
    const cols = columns(table);
    if (cols.size && !cols.has(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
  };
  for (const table of ['tasks', 'task_runs', 'task_changes', 'deliveries', 'devices', 'device_sessions', 'refresh_tokens', 'presence', 'subscriptions', 'action_tokens', 'events']) {
    ensure(table, 'owner_user_id', "owner_user_id TEXT NOT NULL DEFAULT ''");
  }
  const prefCols = columns('preferences');
  if (prefCols.size && !prefCols.has('owner_user_id')) {
    db.exec('BEGIN');
    try {
      db.exec('ALTER TABLE preferences RENAME TO preferences_old');
      db.exec("CREATE TABLE preferences (owner_user_id TEXT NOT NULL DEFAULT '', scope TEXT NOT NULL, scope_id TEXT NOT NULL DEFAULT '', channel TEXT NOT NULL DEFAULT 'global', settings_json TEXT NOT NULL DEFAULT '{}', revision INTEGER NOT NULL DEFAULT 1, updated_at INTEGER NOT NULL, PRIMARY KEY(owner_user_id, scope, scope_id, channel))");
      db.exec("INSERT OR IGNORE INTO preferences(owner_user_id,scope,scope_id,channel,settings_json,revision,updated_at) SELECT '',scope,scope_id,channel,settings_json,revision,updated_at FROM preferences_old");
      db.exec('DROP TABLE preferences_old');
      db.exec('COMMIT');
    } catch (error) { try { db.exec('ROLLBACK'); } catch { /* ignore */ } throw error; }
  }
  db.exec("CREATE TABLE IF NOT EXISTS unassigned_events (id INTEGER PRIMARY KEY AUTOINCREMENT,source_id TEXT NOT NULL,generation INTEGER NOT NULL,seq INTEGER NOT NULL,event_id TEXT NOT NULL,session_id TEXT NOT NULL DEFAULT '',kind TEXT NOT NULL DEFAULT '',reason TEXT NOT NULL DEFAULT '',safe_json TEXT NOT NULL DEFAULT '{}',received_at INTEGER NOT NULL,resolved_at INTEGER,UNIQUE(source_id,generation,seq))");
  db.prepare("INSERT OR IGNORE INTO meta(key,value) VALUES('schema_version','2')").run();
}

function migrateInbox(ownerId) {
  const db = openDb(inboxPath);
  try {
    db.exec('PRAGMA foreign_keys=ON');
    ensureInboxSchema(db);
    const now = Date.now();
    const tx = () => {
      db.exec('BEGIN');
      try {
        for (const table of ['tasks', 'task_runs', 'task_changes', 'preferences', 'action_tokens', 'presence']) {
          if (tableColumns(db, table).has('owner_user_id')) db.prepare(`UPDATE ${table} SET owner_user_id=? WHERE owner_user_id=''`).run(ownerId);
        }
        if (tableColumns(db, 'events').has('owner_user_id')) {
          db.prepare("UPDATE events SET owner_user_id=COALESCE((SELECT owner_user_id FROM tasks WHERE tasks.id=events.task_id),'') WHERE owner_user_id='' AND task_id IN (SELECT id FROM tasks)").run();
        }
        // Existing deliveries/devices/subscriptions are not re-bound automatically.
        db.prepare("UPDATE deliveries SET state='cancelled', updated_at=? WHERE owner_user_id='' AND state IN ('queued','sending')").run(now);
        if (tableColumns(db, 'devices').has('owner_user_id')) db.prepare("UPDATE devices SET revoked_at=COALESCE(revoked_at,?) WHERE owner_user_id=''").run(now);
        if (tableColumns(db, 'subscriptions').has('owner_user_id')) db.prepare("UPDATE subscriptions SET disabled_at=COALESCE(disabled_at,?), last_error=CASE WHEN last_error='' THEN 'reverify_required' ELSE last_error END WHERE owner_user_id=''").run(now);
        if (tableColumns(db, 'action_tokens').has('used_at')) db.prepare("UPDATE action_tokens SET used_at=COALESCE(used_at,?)").run(now);
        // Move legacy global encrypted channel config to the initial Owner.
        const oldChannels = db.prepare("SELECT value FROM meta WHERE key='channels'").get();
        if (oldChannels?.value) {
          db.prepare("INSERT OR IGNORE INTO meta(key,value) VALUES(?,?)").run(`channels:${ownerId}`, oldChannels.value);
          db.prepare("DELETE FROM meta WHERE key='channels'").run();
        }
        db.exec('COMMIT');
      } catch (error) { try { db.exec('ROLLBACK'); } catch { /* ignore */ } throw error; }
    };
    tx();
    return {
      owner_id: ownerId,
      tasks: tableCount(db, 'tasks'),
      assigned_tasks: Number(db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE owner_user_id=?").get(ownerId).n),
      unowned_tasks: Number(db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE owner_user_id=''").get().n),
      unassigned_events: tableCount(db, 'unassigned_events'),
      devices_inactive: tableColumns(db, 'devices').has('owner_user_id') ? Number(db.prepare("SELECT COUNT(*) AS n FROM devices WHERE owner_user_id=''").get().n) : 0,
      channels_owner: Number(db.prepare("SELECT COUNT(*) AS n FROM meta WHERE key LIKE 'channels:%'").get().n),
    };
  } finally { db.close(); }
}

function migratePanel() {
  if (!fs.existsSync(panelPath)) return {present: false, ownership_tables: 0};
  const db = openDb(panelPath);
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((row) => String(row.name));
    return {present: true, tables: tables.length, ownership_tables: tables.filter((name) => /ownership|scoped_session|launch_grant/i.test(name)).length};
  } finally { db.close(); }
}

function backupState() {
  const backupDir = path.join(stateDir, 'backups', operationId || 'dry-run');
  fs.mkdirSync(backupDir, {recursive: true, mode: 0o700});
  const manifest = {operation_id: operationId, at: new Date().toISOString(), files: {}};
  for (const [name, file] of [['legacy', legacyPath], ['registry', registryPath], ['inbox', inboxPath], ['panel', panelPath]]) {
    if (!fs.existsSync(file)) continue;
    const raw = fs.readFileSync(file);
    const wrapped = encryptBackup(raw);
    const target = path.join(backupDir, `${name}.bak`);
    fs.writeFileSync(target, wrapped.encrypted ? Buffer.from(JSON.stringify({iv: wrapped.iv, tag: wrapped.tag, data: wrapped.data.toString('base64')})) : raw, {mode: 0o600});
    manifest.files[name] = {path: target, encrypted: wrapped.encrypted, sha256: crypto.createHash('sha256').update(raw).digest('hex'), bytes: raw.length};
  }
  fs.writeFileSync(path.join(backupDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', {mode: 0o600});
  return manifest;
}

function verifyBackups() {
  if (!operationId) throw new Error('operation-id is required');
  const backupDir = path.join(stateDir, 'backups', operationId);
  const manifest = safeReadJson(path.join(backupDir, 'manifest.json'));
  if (!manifest || !manifest.files) throw new Error('backup manifest missing');
  const results = {};
  for (const [name, entry] of Object.entries(manifest.files)) {
    const raw = fs.readFileSync(entry.path);
    const payload = entry.encrypted ? decryptBackup({encrypted: true, ...JSON.parse(raw.toString('utf8'))}, Buffer.from(JSON.parse(raw.toString('utf8')).data, 'base64')) : raw;
    const digest = crypto.createHash('sha256').update(payload).digest('hex');
    if (digest !== entry.sha256) throw new Error(`backup checksum mismatch: ${name}`);
    results[name] = {encrypted: Boolean(entry.encrypted), bytes: payload.length, sha256_ok: true};
  }
  return results;
}

function acquireLock() {
  try {
    const fd = fs.openSync(lockPath, 'wx');
    fs.writeFileSync(fd, JSON.stringify({pid: process.pid, operation_id: operationId, at: new Date().toISOString()}));
    return fd;
  } catch (error) {
    const existing = safeReadJson(lockPath);
    if (existing?.pid) {
      try { process.kill(Number(existing.pid), 0); } catch { fs.unlinkSync(lockPath); return acquireLock(); }
    }
    throw new Error('migration lock already held');
  }
}
function releaseLock(fd) {
  try { if (fd !== undefined) fs.closeSync(fd); } catch { /* ignore */ }
  try { fs.unlinkSync(lockPath); } catch { /* ignore */ }
}

if (!fs.existsSync(stateDir)) fail(`state directory does not exist: ${stateDir}`);
if ((mode === 'apply' || mode === 'resume' || mode === 'verify') && !checkpointPath) fail('--operation-id with allowed characters is required');
if (mode === 'apply' && !login) fail('--login is required for apply');

let checkpoint = checkpointPath ? safeReadJson(checkpointPath) : null;
if ((mode === 'resume' || mode === 'verify') && !checkpoint) fail('checkpoint is missing; run apply first');
if (checkpoint && checkpoint.operation_id && checkpoint.operation_id !== operationId) fail('checkpoint operation ID mismatch');

if (mode === 'dry-run') {
  console.log(JSON.stringify({mode, operation_id: operationId || null, lock_acquired: false, inventory: inventory()}, null, 2));
  process.exit(0);
}

let lockFd;
try {
  lockFd = acquireLock();
  if (mode === 'verify') {
    const inv = inventory();
    const backups = verifyBackups();
    const stage = checkpoint.stages || {};
    const checks = {
      registry_owner: Number(inv.registry?.owners || 0) === 1 && inv.registry?.state?.migration_stage === 'cutover',
      owner_matches: !checkpoint.owner_id || inv.registry?.state?.initial_owner_id === checkpoint.owner_id,
      inbox_backfilled: Number(inv.inbox?.unowned_tasks || 0) === 0,
      backup_decryptable: Object.values(backups).every((item) => item.sha256_ok),
      stages_complete: ['registry', 'inbox', 'panel'].every((name) => stage[name]?.status === 'done'),
    };
    const ok = Object.values(checks).every(Boolean);
    console.log(JSON.stringify({mode, operation_id: operationId, ok, checks, inventory: inv, backups}, null, 2));
    releaseLock(lockFd);
    process.exit(ok ? 0 : 1);
  }

  if (!checkpoint) {
    const now = new Date().toISOString();
    checkpoint = {operation_id: operationId, created_at: now, updated_at: now, owner_id: null, stages: {}};
  }
  if (!checkpoint.backups) checkpoint.backups = backupState();
  const legacy = safeReadJson(legacyPath) || {};
  const newOwnerId = checkpoint.owner_id || `usr_${crypto.randomUUID().replaceAll('-', '')}`;
  checkpoint.owner_id = newOwnerId;

  const runStage = (name, fn) => {
    const existing = checkpoint.stages[name];
    if (existing?.status === 'done') return existing.result;
    checkpoint.stages[name] = {status: 'in_progress', started_at: new Date().toISOString()};
    fs.writeFileSync(checkpointPath, JSON.stringify(checkpoint, null, 2) + '\n', {mode: 0o600});
    const result = fn();
    checkpoint.stages[name] = {status: 'done', completed_at: new Date().toISOString(), result};
    checkpoint.updated_at = new Date().toISOString();
    fs.writeFileSync(checkpointPath, JSON.stringify(checkpoint, null, 2) + '\n', {mode: 0o600});
    return result;
  };

  const scope = checkpoint.scope || (checkpoint.scope = legacy.scope || {});
  if (!scope.registry) scope.registry = 'legacy fleet_auth/TOTP + recent_projects -> initial Owner';
  if (!scope.inbox) scope.inbox = 'legacy task/run/preference/action/presence ownership backfill; old devices/subscriptions inactive; channels moved to Owner';
  if (!scope.panel) scope.panel = 'panel ownership inventory retained';
  const registry = runStage('registry', () => migrateRegistry(legacy, newOwnerId));
  const inbox = runStage('inbox', () => migrateInbox(newOwnerId));
  const panel = runStage('panel', () => migratePanel());
  checkpoint.updated_at = new Date().toISOString();
  fs.writeFileSync(checkpointPath, JSON.stringify(checkpoint, null, 2) + '\n', {mode: 0o600});
  console.log(JSON.stringify(sanitize({mode, operation_id: operationId, ok: true, owner_id: checkpoint.owner_id, stages: checkpoint.stages, backups: checkpoint.backups, inventory: inventory()}), null, 2));
  releaseLock(lockFd);
} catch (error) {
  releaseLock(lockFd);
  fail(String(error?.message || error));
}
