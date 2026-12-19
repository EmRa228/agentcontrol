#!/usr/bin/env node
// Operator-only local inventory/checkpoint helper for multi-user cutover rehearsal.
// This script never exposes an HTTP route and never prints credentials/secrets.
// Remote D1/DO application is performed by the operator with the documented
// wrangler/SQL steps after a verified encrypted backup and write freeze.
import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';

const args = process.argv.slice(2);
const arg = (name, fallback = '') => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const mode = arg('--mode', 'dry-run');
if (args.includes('--help') || !['dry-run', 'verify', 'apply', 'resume'].includes(mode)) {
  console.log(`Usage: node scripts/migrate-multiuser.mjs --mode dry-run|verify|apply|resume [--state-dir DIR] [--operation-id ID]\n\nOperator-only local rehearsal/inventory. Never enters secrets in checkpoints.`);
  process.exit(args.includes('--help') ? 0 : 2);
}
const stateDir = path.resolve(arg('--state-dir', process.env.STATE_DIR || '/var/lib/agentcontrol'));
const operationId = String(arg('--operation-id', '')).replace(/[^A-Za-z0-9._:-]/g, '');
if ((mode === 'apply' || mode === 'resume') && !openingId(operationId)) {
  console.error('--operation-id is required for apply/resume');
  process.exit(2);
}
function openingId(value) { return /^[A-Za-z0-9._:-]{1,128}$/.test(value); }
const checkpointPath = operationId ? path.join(stateDir, `multiuser-migration-${operationId}.json`) : '';
const lockPath = path.join(stateDir, 'multiuser-migration.lock');

function inventory() {
  const counts = {state_dir: stateDir, files: {}, sqlite: {}, secrets_printed: false};
  for (const name of ['panel.db', 'sessions.db', 'opencode-serve.json', 'opencode-job.json']) {
    const file = path.join(stateDir, name);
    counts.files[name] = fs.existsSync(file) ? {present: true, bytes: fs.statSync(file).size} : {present: false};
  }
  const panelDb = path.join(stateDir, 'panel.db');
  if (fs.existsSync(panelDb)) {
    try {
      const db = new DatabaseSync(panelDb, {readOnly: true});
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => String(r.name));
      for (const table of ['agent_sources', 'agent_runs', 'agent_outbox', 'workers', 'tokens', 'sessions', 'backup_runs']) {
        if (!tables.includes(table)) continue;
        try { counts.sqlite[`panel.${table}`] = Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n); } catch { /* schema variant */ }
      }
      db.close();
    } catch { counts.sqlite['panel.db'] = 'unreadable'; }
  }
  return counts;
}

try {
  fs.mkdirSync(stateDir, {recursive: true});
  let lock;
  if (mode !== 'dry-run') {
    lock = fs.openSync(lockPath, 'wx');
    fs.writeFileSync(lock, JSON.stringify({mode, operation_id: operationId, at: new Date().toISOString(), pid: process.pid}));
  }
  let prior = null;
  if (checkpointPath && fs.existsSync(checkpointPath)) {
    try { prior = JSON.parse(fs.readFileSync(checkpointPath, 'utf8')); } catch { prior = null; }
  }
  if ((mode === 'resume' || mode === 'verify') && !prior) {
    console.error('Checkpoint is missing; run dry-run/apply first');
    process.exit(1);
  }
  if (prior && prior.operation_id !== operationId) {
    console.error('Checkpoint operation ID mismatch');
    process.exit(1);
  }
  const current = inventory();
  if (mode === 'verify') {
    const ok = JSON.stringify(prior.inventory || {}) === JSON.stringify(current);
    console.log(JSON.stringify({mode, operation_id: operationId, counts_match: ok, inventory: current}, null, 2));
    process.exit(ok ? 0 : 1);
  }
  const next = {
    operation_id: operationId || null,
    mode,
    updated_at: new Date().toISOString(),
    lock: {acquired: mode !== 'dry-run'},
    stages: prior?.stages || [
      {name: 'freeze-and-backup', status: 'operator_required', notes: 'freeze writes/delivery; encrypted backup verified'},
      {name: 'registry-schema', status: 'operator_required', notes: 'apply 0003_multiuser.sql; verify counts/FKs'},
      {name: 'owner-bootstrap', status: 'operator_required', notes: 'verify initial Owner password+TOTP/recovery before disabling legacy'},
      {name: 'inbox-upgrade', status: 'operator_required', notes: 'apply Inbox 0002; backfill only to initial Owner; verify quarantine'},
      {name: 'activate-multiuser', status: 'operator_required', notes: 'set MULTIUSER=1; verify Owner and scoped panel launch'},
    ],
    inventory: current,
  };
  if (checkpointPath) fs.writeFileSync(checkpointPath, JSON.stringify(next, null, 2) + '\n', {mode: 0o600});
  console.log(JSON.stringify(next, null, 2));
  if (lock !== undefined) { fs.closeSync(lock); try { fs.unlinkSync(lockPath); } catch { /* ignore */ } }
} catch (error) {
  if (String(error).includes('EEXIST')) console.error('Migration lock already held; another operator may be running');
  else console.error(String(error?.message || error));
  process.exit(1);
}
