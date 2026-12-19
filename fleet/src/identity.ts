import type { Env, StoredServer } from './index';
import { b64, pbkdf2, protectSecret, revealSecret, requestCookie, sha256Hex, unb64 } from './auth';
import { verifyTotpStep } from './totp';
import { getDeviceContext } from './device';
import { json } from './http';

export type FleetRole = 'owner' | 'member';
export type UserStatus = 'invited' | 'enrolling' | 'active' | 'disabled';
export interface Actor {
  userId: string;
  role: FleetRole;
  sessionId: string;
  authEpoch: number;
  scopeVersion: number;
  login?: string;
  displayName?: string;
  status?: UserStatus;
  recoveryRequired?: boolean;
}
export interface UserRecord {
  id: string;
  login_norm: string;
  display_name: string;
  role: FleetRole;
  status: UserStatus;
  password_record: string;
  totp_cipher: string;
  totp_last_step: number;
  recovery_required: number;
  auth_epoch: number;
  scope_version: number;
  created_at: number;
  updated_at: number;
}
export interface GrantRecord { serverId: string; allProjects: boolean; projectIds: string[]; }
export const MULTI_SESSION_COOKIE = 'fleet_session';
export const MULTI_SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;
export const MULTI_LOGIN_TTL_SECONDS = 120;

export const CAPABILITY_ROWS = [
  { id: 'view_servers', description: 'View servers, projects, health', owner: 'all', member: 'granted only', scope: 'Server/project scope' },
  { id: 'open_opencode', description: 'Open OpenCode and create/continue own session', owner: 'all projects; own sessions', member: 'granted projects; own sessions', scope: 'Project + ownership' },
  { id: 'personal', description: 'Recent projects, Inbox, devices, channels, security', owner: 'own', member: 'own', scope: 'Own user ID only' },
  { id: 'manage_servers', description: 'Manage servers, panel access, Cursor, proxy, global alerts', owner: 'yes', member: 'no', scope: 'Owner only' },
  { id: 'manage_settings', description: 'Copy settings/accounts, install/update, operation history', owner: 'yes', member: 'no', scope: 'Owner only' },
  { id: 'manage_people', description: 'Manage Members, grants, revoke/reset, audit, unassigned queue', owner: 'yes', member: 'no', scope: 'Owner only' },
  { id: 'read_private_inbox', description: "Read another person's private Inbox or act as them", owner: 'no', member: 'no', scope: 'Never' },
] as const;

export function roleGuide() {
  return {
    roles: [
      { id: 'owner', label: 'Owner' },
      { id: 'member', label: 'Member' },
    ],
    rows: CAPABILITY_ROWS.map((row) => ({ ...row })),
  };
}
export function capabilitiesFor(role: FleetRole): string[] {
  return CAPABILITY_ROWS.filter((row) => {
    if (row.id === 'read_private_inbox') return false;
    if (role === 'owner') return String(row.owner) !== 'no';
    return row.id === 'personal' || row.member === 'granted only' || row.member === 'granted projects; own sessions';
  }).map((row) => row.id);
}

export function multiUserEnabled(env: Env): boolean {
  return env.MULTIUSER === '1' || env.MULTIUSER === 'true' || env.MULTIUSER_ENABLED === '1' || env.MULTIUSER_ENABLED === 'true';
}
export function userDb(env: Env): D1Database | null {
  return env.DB || null;
}
export function failClosed(env: Env): Response | null {
  if (!multiUserEnabled(env)) return null;
  if (!env.DB) return json({ error: 'Multi-user storage unavailable', code: 'auth_unavailable' }, 503);
  return null;
}
function newId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replaceAll('-', '')}`;
}
function randomToken(bytes = 32): string {
  return [...crypto.getRandomValues(new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, '0')).join('');
}
async function quietly<T>(value: Promise<T> | T | void): Promise<void> {
  try { await value; } catch { /* best effort */ }
}
export function normalizeLogin(value: string): string {
  return String(value || '').trim().toLowerCase().slice(0, 254);
}
export function passwordHash(password: string): Promise<string> {
  return hashPasswordRecord(password);
}
async function hashPasswordRecord(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await pbkdf2(password, salt);
  return `pbkdf2$1$${b64(salt)}$${hash}`;
}
export async function verifyPasswordRecord(password: string, record: string): Promise<boolean> {
  if (!record || !password) return false;
  const parts = record.split('$');
  if (parts.length !== 4 || parts[0] !== 'pbkdf2') return false;
  try {
    const candidate = await pbkdf2(password, unb64(parts[2]));
    return candidate === parts[3];
  } catch { return false; }
}

async function rowByLogin(db: D1Database, login: string): Promise<UserRecord | null> {
  return db.prepare('SELECT * FROM users WHERE login_norm=?').bind(normalizeLogin(login)).first<UserRecord>();
}
export async function userById(db: D1Database, id: string): Promise<UserRecord | null> {
  return db.prepare('SELECT * FROM users WHERE id=?').bind(id).first<UserRecord>();
}
export async function getUserByLogin(env: Env, login: string): Promise<UserRecord | null> {
  const db = userDb(env);
  if (!db) return null;
  return rowByLogin(db, login);
}

export async function createUser(env: Env, input: {
  login: string; password: string; displayName?: string; role?: FleetRole; status?: UserStatus;
  totpSecret?: string; totpCipher?: string; recoveryRequired?: boolean;
}): Promise<{ ok: true; user: UserRecord } | { ok: false; error: string; status: number }> {
  const db = userDb(env);
  if (!db) return { ok: false, error: 'Multi-user storage unavailable', status: 503 };
  const login = normalizeLogin(input.login);
  if (!login || !/^[^@\s]+@[^@\s]+$|^[a-z0-9_.-]{2,120}$/.test(login)) return { ok: false, error: 'Invalid login', status: 400 };
  if (!input.password || input.password.length < 8) return { ok: false, error: 'Password must be at least 8 characters', status: 400 };
  const role: FleetRole = input.role === 'member' ? 'member' : 'owner';
  if (role === 'owner') {
    const existingOwner = await db.prepare("SELECT id FROM users WHERE role='owner' AND status IN ('active','enrolling') LIMIT 1").first<any>();
    if (existingOwner) return { ok: false, error: 'An active Owner already exists', status: 409 };
  }
  if (await rowByLogin(db, login)) return { ok: false, error: 'Login already exists', status: 409 };
  const now = Date.now();
  const id = newId('usr');
  let cipher = input.totpCipher || '';
  if (!cipher && input.totpSecret) {
    if (!env.FLEET_ENC_KEY) return { ok: false, error: 'Encryption key is required for TOTP', status: 503 };
    cipher = await protectSecret(input.totpSecret, env);
  }
  const status: UserStatus = input.status || (cipher ? 'active' : 'enrolling');
  const record: UserRecord = {
    id, login_norm: login, display_name: (input.displayName || login).slice(0, 120), role, status,
    password_record: await hashPasswordRecord(input.password), totp_cipher: cipher, totp_last_step: 0,
    recovery_required: input.recoveryRequired ? 1 : 0, auth_epoch: 1, scope_version: 1, created_at: now, updated_at: now,
  };
  await db.prepare(
    `INSERT INTO users(id,login_norm,display_name,role,status,password_record,totp_cipher,totp_last_step,recovery_required,auth_epoch,scope_version,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).bind(record.id, record.login_norm, record.display_name, record.role, record.status, record.password_record, record.totp_cipher, record.totp_last_step, record.recovery_required, record.auth_epoch, record.scope_version, record.created_at, record.updated_at).run();
  return { ok: true, user: record };
}

export async function listUsers(env: Env): Promise<UserRecord[]> {
  const db = userDb(env);
  if (!db) return [];
  const { results } = await db.prepare('SELECT * FROM users ORDER BY created_at, id').all<UserRecord>();
  return results || [];
}
export function publicUser(user: UserRecord, grants: GrantRecord[] = []) {
  return {
    id: user.id, login: user.login_norm, displayName: user.display_name, role: user.role, status: user.status,
    totpEnabled: Boolean(user.totp_cipher), recoveryRequired: Boolean(user.recovery_required),
    authEpoch: Number(user.auth_epoch), scopeVersion: Number(user.scope_version),
    createdAt: user.created_at, updatedAt: user.updated_at, grants,
  };
}

export async function getGrants(env: Env, userId: string): Promise<GrantRecord[]> {
  const db = userDb(env);
  if (!db) return [];
  const { results } = await db.prepare('SELECT * FROM user_grants WHERE user_id=? ORDER BY server_id').bind(userId).all<any>();
  return (results || []).map((row) => ({
    serverId: String(row.server_id),
    allProjects: Boolean(row.all_projects),
    projectIds: (() => { try { const v = JSON.parse(row.project_ids || '[]'); return Array.isArray(v) ? v.map(String) : []; } catch { return []; } })(),
  }));
}
export async function setGrants(env: Env, userId: string, grants: Array<{ serverId: string; allProjects?: boolean; projectIds?: unknown }>): Promise<GrantRecord[]> {
  const db = userDb(env);
  if (!db) throw new Error('auth_unavailable');
  const now = Date.now();
  const statements: D1PreparedStatement[] = [db.prepare('DELETE FROM user_grants WHERE user_id=?').bind(userId)];
  for (const grant of grants) {
    const serverId = String(grant.serverId || '').trim();
    if (!serverId) continue;
    const rawIds = Array.isArray(grant.projectIds) ? grant.projectIds : [];
    const projectIds = [...new Set(rawIds.map((x) => String(x).trim()).filter(Boolean))];
    const all = grant.allProjects === true;
    if (!all && !projectIds.length) continue;
    statements.push(db.prepare('INSERT INTO user_grants(user_id,server_id,all_projects,project_ids,updated_at) VALUES(?,?,?,?,?)')
      .bind(userId, serverId, all ? 1 : 0, JSON.stringify(all ? [] : projectIds), now));
  }
  await db.batch(statements);
  return getGrants(env, userId);
}
export function canAccessProject(grants: GrantRecord[], serverId: string, projectId: string, canonicalPath = ''): boolean {
  const grant = grants.find((g) => g.serverId === serverId);
  if (!grant) return false;
  if (grant.allProjects) return true;
  if (!projectId) return false;
  return grant.projectIds.includes(projectId) || (canonicalPath ? grant.projectIds.includes(canonicalPath) : false);
}
export function canAccessServer(grants: GrantRecord[], serverId: string): boolean {
  return grants.some((g) => g.serverId === serverId);
}

export async function bumpAuthEpoch(env: Env, userId: string): Promise<void> {
  const db = userDb(env);
  if (!db) return;
  await db.batch([
    db.prepare('UPDATE users SET auth_epoch=auth_epoch+1, updated_at=? WHERE id=?').bind(Date.now(), userId),
    db.prepare('UPDATE user_sessions SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL').bind(Date.now(), userId),
  ]);
}
export async function bumpScopeVersion(env: Env, userId: string): Promise<void> {
  const db = userDb(env);
  if (!db) return;
  await db.batch([
    db.prepare('UPDATE users SET scope_version=scope_version+1, updated_at=? WHERE id=?').bind(Date.now(), userId),
    db.prepare('UPDATE user_sessions SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL').bind(Date.now(), userId),
  ]);
}
export async function revokeSessions(env: Env, userId: string): Promise<void> {
  const db = userDb(env);
  if (!db) return;
  await db.prepare('UPDATE user_sessions SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL').bind(Date.now(), userId).run();
}

export async function createSession(env: Env, request: Request, user: UserRecord): Promise<{ token: string; cookie: string; sessionId: string }> {
  const db = userDb(env);
  if (!db) throw new Error('auth_unavailable');
  const token = randomToken(32);
  const sessionId = newId('ses');
  const now = Date.now();
  await db.prepare(
    `INSERT INTO user_sessions(id,user_id,token_hash,auth_epoch,scope_version,expires_at,created_at,ip,user_agent)
     VALUES(?,?,?,?,?,?,?,?,?)`,
  ).bind(sessionId, user.id, await sha256Hex(token), user.auth_epoch, user.scope_version, now + MULTI_SESSION_TTL_SECONDS * 1000, now, String(request.headers.get('CF-Connecting-IP') || '').slice(0, 80), String(request.headers.get('User-Agent') || '').slice(0, 400)).run();
  const secure = new URL(request.url).protocol === 'https:' ? '; Secure' : '';
  return { token, sessionId, cookie: `${MULTI_SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${MULTI_SESSION_TTL_SECONDS}${secure}` };
}

export async function resolveActor(request: Request, env: Env): Promise<{ actor: Actor; user: UserRecord } | { error: Response }> {
  if (!multiUserEnabled(env)) return { error: json({ error: 'unauthorized' }, 401) };
  const db = userDb(env);
  if (!db) return { error: json({ error: 'Multi-user storage unavailable', code: 'auth_unavailable' }, 503) };
  const token = requestCookie(request, MULTI_SESSION_COOKIE);
  if (!token) {
    try {
      const device = await getDeviceContext(request, env);
      if (device && device.ownerUserId) {
        const deviceUser = await userById(db, device.ownerUserId);
        if (deviceUser && deviceUser.status === 'active' && Number(device.authEpoch) === Number(deviceUser.auth_epoch)) {
          const actor: Actor = {
            userId: deviceUser.id, role: deviceUser.role, sessionId: `device:${device.deviceId}`, authEpoch: Number(deviceUser.auth_epoch),
            scopeVersion: Number(deviceUser.scope_version), login: deviceUser.login_norm, displayName: deviceUser.display_name,
            status: deviceUser.status, recoveryRequired: Boolean(deviceUser.recovery_required),
          };
          return { actor, user: deviceUser };
        }
      }
    } catch { /* fall through to unauthorized */ }
    return { error: json({ error: 'unauthorized' }, 401) };
  }
  const now = Date.now();
  const row = await db.prepare(
    `SELECT s.id AS session_id, s.user_id, s.auth_epoch AS session_epoch, s.scope_version AS session_scope, s.expires_at, s.revoked_at,
            u.* FROM user_sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=?`,
  ).bind(await sha256Hex(token)).first<any>();
  if (!row) return { error: json({ error: 'unauthorized' }, 401) };
  if (row.revoked_at || Number(row.expires_at) <= now || row.status !== 'active') {
    await quietly(db.prepare('UPDATE user_sessions SET revoked_at=? WHERE id=?').bind(now, row.session_id).run());
    return { error: json({ error: 'unauthorized' }, 401) };
  }
  if (Number(row.session_epoch) !== Number(row.auth_epoch) || Number(row.session_scope) !== Number(row.scope_version)) {
    await quietly(db.prepare('UPDATE user_sessions SET revoked_at=? WHERE id=?').bind(now, row.session_id).run());
    return { error: json({ error: 'session expired', code: 'session_invalidated' }, 401) };
  }
  const user = row as UserRecord;
  const actor: Actor = {
    userId: user.id, role: user.role, sessionId: String(row.session_id), authEpoch: Number(row.auth_epoch), scopeVersion: Number(row.scope_version),
    login: user.login_norm, displayName: user.display_name, status: user.status, recoveryRequired: Boolean(user.recovery_required),
  };
  return { actor, user };
}
export async function revokeSessionByRequest(request: Request, env: Env): Promise<void> {
  const db = userDb(env);
  if (!db) return;
  const token = requestCookie(request, MULTI_SESSION_COOKIE);
  if (!token) return;
  await quietly(db.prepare('UPDATE user_sessions SET revoked_at=? WHERE token_hash=? AND revoked_at IS NULL').bind(Date.now(), await sha256Hex(token)).run());
}
export function clearSessionCookie(request: Request): string {
  const secure = new URL(request.url).protocol === 'https:' ? '; Secure' : '';
  return `${MULTI_SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`;
}

export async function checkRateLimit(env: Env, key: string): Promise<boolean> {
  const db = userDb(env);
  if (!db) return false;
  const now = Date.now();
  const row = await db.prepare('SELECT attempts,reset_at FROM auth_rate_limits WHERE key=?').bind(key).first<{ attempts: number; reset_at: number }>();
  if (!row) return true;
  if (Number(row.reset_at) <= now) {
    await quietly(db.prepare('DELETE FROM auth_rate_limits WHERE key=?').bind(key).run());
    return true;
  }
  return Number(row.attempts) < 10;
}
export async function recordRateFailure(env: Env, key: string): Promise<void> {
  const db = userDb(env);
  if (!db) return;
  const now = Date.now();
  const row = await db.prepare('SELECT attempts,reset_at FROM auth_rate_limits WHERE key=?').bind(key).first<{ attempts: number; reset_at: number }>();
  if (!row || Number(row.reset_at) <= now) {
    await quietly(db.prepare('INSERT INTO auth_rate_limits(key,attempts,reset_at,updated_at) VALUES(?,?,?,?) ON CONFLICT(key) DO UPDATE SET attempts=excluded.attempts,reset_at=excluded.reset_at,updated_at=excluded.updated_at')
      .bind(key, 1, now + 5 * 60 * 1000, now).run());
  } else {
    await quietly(db.prepare('UPDATE auth_rate_limits SET attempts=attempts+1, updated_at=? WHERE key=?').bind(now, key).run());
  }
}
export async function resetRateLimit(env: Env, key: string): Promise<void> {
  const db = userDb(env);
  if (db) await quietly(db.prepare('DELETE FROM auth_rate_limits WHERE key=?').bind(key).run());
}

export async function createLoginChallenge(env: Env, user: UserRecord, purpose = 'login'): Promise<string> {
  const db = userDb(env);
  if (!db) throw new Error('auth_unavailable');
  const token = randomToken(32);
  const now = Date.now();
  await quietly(db.prepare('DELETE FROM login_challenges WHERE expires_at<?').bind(now).run());
  await db.prepare('INSERT INTO login_challenges(token_hash,user_id,purpose,epoch,expires_at,created_at) VALUES(?,?,?,?,?,?)')
    .bind(await sha256Hex(token), user.id, purpose, user.auth_epoch, now + MULTI_LOGIN_TTL_SECONDS * 1000, now).run();
  return token;
}
export async function consumeLoginChallenge(env: Env, token: string, purpose = 'login'): Promise<{ userId: string; epoch: number } | null> {
  const db = userDb(env);
  if (!db || !token) return null;
  const now = Date.now();
  const hash = await sha256Hex(token);
  let row: { user_id: string; epoch: number } | null = null;
  try { row = await db.prepare(
    `UPDATE login_challenges SET consumed_at=?, attempts=attempts+1
     WHERE token_hash=? AND purpose=? AND consumed_at IS NULL AND expires_at>?
     RETURNING user_id, epoch`,
  ).bind(now, hash, purpose, now).first<{ user_id: string; epoch: number }>(); } catch { row = null; }
  if (!row) return null;
  return { userId: row.user_id, epoch: Number(row.epoch) };
}
export async function verifyUserTotp(env: Env, user: UserRecord, code: string): Promise<boolean> {
  if (!user.totp_cipher || user.recovery_required) return false;
  if (!env.FLEET_ENC_KEY) return false;
  let secret = '';
  try { secret = await revealSecret(user.totp_cipher, env); } catch { return false; }
  const step = await verifyTotpStep(secret, code);
  if (step === null) return false;
  const db = userDb(env);
  if (!db) return false;
  const result = await db.prepare('UPDATE users SET totp_last_step=?, updated_at=? WHERE id=? AND totp_last_step<?').bind(step, Date.now(), user.id, step).run();
  return Number(result.meta.changes || 0) > 0;
}
export async function verifyRecoveryCode(env: Env, userId: string, code: string): Promise<boolean> {
  const db = userDb(env);
  if (!db || !code) return false;
  const hash = await sha256Hex(code.trim().toUpperCase());
  const now = Date.now();
  const result = await db.prepare('UPDATE recovery_codes SET used_at=? WHERE user_id=? AND code_hash=? AND used_at IS NULL').bind(now, userId, hash).run();
  if (!Number(result.meta.changes || 0)) return false;
  await db.prepare('UPDATE users SET recovery_required=1, updated_at=? WHERE id=?').bind(now, userId).run();
  return true;
}
export async function issueRecoveryCodes(env: Env, userId: string, count = 8): Promise<string[]> {
  const db = userDb(env);
  if (!db) throw new Error('auth_unavailable');
  const codes: string[] = [];
  const now = Date.now();
  const statements: D1PreparedStatement[] = [db.prepare('DELETE FROM recovery_codes WHERE user_id=?').bind(userId)];
  for (let i = 0; i < count; i += 1) {
    const raw = randomToken(6).toUpperCase();
    const code = `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`;
    codes.push(code);
    statements.push(db.prepare('INSERT INTO recovery_codes(user_id,code_hash,created_at) VALUES(?,?,?)').bind(userId, await sha256Hex(code), now));
  }
  await db.batch(statements);
  return codes;
}

export async function recordAudit(env: Env, actorId: string, action: string, details: {
  serverId?: string; projectId?: string; ocSessionId?: string; result?: string; requestId?: string; deviceId?: string; ip?: string; detailCode?: string;
} = {}): Promise<void> {
  const db = userDb(env);
  if (!db) return;
  const safe = (v: unknown, max = 120) => String(v ?? '').replace(/[^\w.:@/-]/g, '').slice(0, max);
  const safeAction = safe(action, 80) || 'audit';
  try {
    await db.prepare(
      `INSERT INTO audit_events(id,ts,actor_id,action,server_id,project_id,oc_session_id,result,request_id,device_id,ip,detail_code)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).bind(
      newId('aud'), Date.now(), safe(actorId, 80) || 'unknown', safeAction, safe(details.serverId), safe(details.projectId),
      safe(details.ocSessionId), safe(details.result || 'ok', 30), safe(details.requestId), safe(details.deviceId), safe(details.ip, 64), safe(details.detailCode, 80),
    ).run();
  } catch { /* audit is best effort for non-critical events; high-impact paths use durable checks elsewhere */ }
}
export async function listAudit(env: Env, url: URL): Promise<{ rows: any[]; nextCursor: string | null }> {
  const db = userDb(env);
  if (!db) throw new Error('auth_unavailable');
  const where: string[] = [];
  const params: unknown[] = [];
  const filters: Array<[string, string]> = [['actor', 'actor_id'], ['server', 'server_id'], ['project', 'project_id'], ['action', 'action'], ['result', 'result']];
  for (const [query, column] of filters) {
    const value = url.searchParams.get(query);
    if (value) { where.push(`${column}=?`); params.push(value.slice(0, 120)); }
  }
  const from = Number(url.searchParams.get('from') || 0);
  const to = Number(url.searchParams.get('to') || 0);
  if (Number.isFinite(from) && from > 0) { where.push('ts>=?'); params.push(from); }
  if (Number.isFinite(to) && to > 0) { where.push('ts<=?'); params.push(to); }
  const cursor = url.searchParams.get('cursor') || '';
  if (cursor) {
    try {
      const [ts, id] = JSON.parse(atob(cursor));
      where.push('(ts<? OR (ts=? AND id<?))');
      params.push(Number(ts), Number(ts), String(id));
    } catch { /* ignore invalid cursor */ }
  }
  const limit = Math.max(1, Math.min(200, Number(url.searchParams.get('limit') || 50) || 50));
  const { results } = await db.prepare(
    `SELECT id,ts,actor_id,action,server_id,project_id,oc_session_id,result,request_id,device_id,ip,detail_code FROM audit_events ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY ts DESC,id DESC LIMIT ?`,
  ).bind(...params, limit + 1).all<any>();
  const rows = (results || []).slice(0, limit);
  const hasMore = (results || []).length > limit;
  const last = rows[rows.length - 1];
  const nextCursor = hasMore && last ? btoa(JSON.stringify([last.ts, last.id])) : null;
  return { rows, nextCursor };
}
export function auditCsv(rows: any[]): string {
  const columns = ['id', 'ts', 'actor_id', 'action', 'server_id', 'project_id', 'oc_session_id', 'result', 'request_id', 'device_id', 'ip', 'detail_code'];
  const cell = (value: unknown) => {
    let text = String(value ?? '');
    if (/^[=+\-@]/.test(text)) text = "'" + text;
    return `"${text.replaceAll('"', '""')}"`;
  };
  return [columns.join(','), ...rows.map((row) => columns.map((column) => cell(row[column])).join(','))].join('\n') + '\n';
}

export async function readRecentProjectsForUser(env: Env, userId: string): Promise<Array<{ serverId: string; project: string; touchedAt: number }>> {
  const db = userDb(env);
  if (!db) return [];
  const { results } = await db.prepare('SELECT server_id,project_id,touched_at FROM recent_projects WHERE user_id=? ORDER BY touched_at DESC LIMIT 200').bind(userId).all<any>();
  return (results || []).map((row) => ({ serverId: row.server_id, project: row.project_id, touchedAt: Number(row.touched_at) }));
}
export async function touchRecentProjectForUser(env: Env, userId: string, serverId: string, project: string, touchedAt = Date.now()): Promise<void> {
  const db = userDb(env);
  if (!db) return;
  await quietly(db.prepare(
    `INSERT INTO recent_projects(user_id,server_id,project_id,touched_at) VALUES(?,?,?,?)
     ON CONFLICT(user_id,server_id,project_id) DO UPDATE SET touched_at=excluded.touched_at`,
  ).bind(userId, serverId, project, touchedAt).run());
}

export type RouteAction = 'roles'|'me'|'logout'|'snapshot_view'|'server_view'|'servers_view'|'manage_servers'|'opencode_project'|'project_touch'|'manage_cursor'|'manage_inbox_sources'|'inbox_personal'|'manage_settings'|'manage_jobs'|'manage_users'|'manage_audit'|'manage_alerts'|'manage_auth'|'device_auth';
export function actionForRoute(method: string, path: string): RouteAction | null {
  const m = method.toUpperCase();
  const p = path.replace(/^\/api\/v1\//, '/api/');
  if (p === '/api/fleet/roles' && m === 'GET') return 'roles';
  if (p === '/api/me' || p.startsWith('/api/me/')) return 'me';
  if (p === '/api/logout' && m === 'POST') return 'logout';
  if (p.startsWith('/api/auth/device/')) return 'device_auth';
  if (p === '/api/fleet/snapshot' && m === 'GET') return 'snapshot_view';
  if (p === '/api/fleet/cache' && m === 'GET') return 'snapshot_view';
  if (/^\/api\/fleet\/server\/[^/]+$/.test(p) && m === 'GET') return 'server_view';
  if (/^\/api\/fleet\/health\/[^/]+$/.test(p) && m === 'GET') return 'server_view';
  if (p === '/api/servers' && m === 'GET') return 'servers_view';
  if (p === '/api/servers' && m === 'POST') return 'manage_servers';
  if (/^\/api\/servers\/[^/]+$/.test(p) || /^\/api\/servers\/[^/]+\/(auth|pause)$/.test(p) || p === '/api/servers/touch') return 'manage_servers';
  if (/^\/api\/fleet\/[^/]+\/opencode-install$/.test(p)) return 'manage_servers';
  if (/^\/api\/fleet\/[^/]+\/opencode\/[^/]+$/.test(p) && m === 'POST') return 'opencode_project';
  if (/^\/api\/fleet\/[^/]+\/(start|stop|restart|ready)\//.test(p)) return 'manage_cursor';
  if (/^\/api\/fleet\/[^/]+\/touch\//.test(p)) return 'project_touch';
  if (p.startsWith('/api/fleet/inbox/sources')) return 'manage_inbox_sources';
  if (p.startsWith('/api/fleet/inbox/diagnostics')) return 'manage_inbox_sources';
  if (p.startsWith('/api/fleet/inbox')) return 'inbox_personal';
  if (p.startsWith('/api/fleet/settings')) return 'manage_settings';
  if (p.startsWith('/api/fleet/users')) return 'manage_users';
  if (p.startsWith('/api/fleet/audit')) return 'manage_audit';
  if (p.startsWith('/api/fleet/jobs') || p === '/api/fleet/update-all' || p.startsWith('/api/fleet/rollout')) return 'manage_jobs';
  if (p.startsWith('/api/fleet/config') || p.startsWith('/api/fleet/proxy')) return 'manage_settings';
  if (p.startsWith('/api/notifications')) return 'manage_alerts';
  if (p.startsWith('/api/settings')) return 'manage_settings';
  if (p.startsWith('/api/auth') || p.startsWith('/api/setup')) return 'manage_auth';
  if (p === '/api/update/check' || p.startsWith('/api/update/')) return 'manage_servers';
  if (p.startsWith('/api/fleet/')) return null;
  return null;
}
const MEMBER_ACTIONS = new Set<RouteAction>(['roles', 'me', 'logout', 'snapshot_view', 'server_view', 'servers_view', 'opencode_project', 'project_touch', 'inbox_personal', 'device_auth']);
export function authorizeAction(actor: Actor, action: RouteAction | null): boolean {
  if (!action) return false;
  if (actor.role === 'owner') return true;
  return MEMBER_ACTIONS.has(action);
}
export async function actorForRequest(request: Request, env: Env): Promise<{ actor: Actor; user: UserRecord } | { error: Response }> {
  return resolveActor(request, env);
}
export function actorSummary(actor: Actor, capabilities: string[] = capabilitiesFor(actor.role)) {
  return {
    actor: { userId: actor.userId, role: actor.role, sessionId: actor.sessionId, authEpoch: actor.authEpoch, scopeVersion: actor.scopeVersion },
    userId: actor.userId, id: actor.userId, role: actor.role, login: actor.login || '', displayName: actor.displayName || '',
    authEpoch: actor.authEpoch, scopeVersion: actor.scopeVersion, capabilities,
  };
}
// Read-only access helpers for shared snapshots; server-level checks happen before response.
export function canSeeServer(actor: Actor, grants: GrantRecord[], serverId: string): boolean {
  return actor.role === 'owner' || canAccessServer(grants, serverId);
}
export function canSeeProject(actor: Actor, grants: GrantRecord[], serverId: string, projectId: string, canonicalPath = ''): boolean {
  if (actor.role === 'owner') return true;
  return canAccessProject(grants, serverId, projectId, canonicalPath);
}


export async function createLaunchGrant(env: Env, actor: Actor, serverId: string, projectId: string, sessionId = ''): Promise<{ id: string; expiresAt: number } | null> {
  const db = userDb(env);
  if (!db) return null;
  const id = newId('lg');
  const now = Date.now();
  const expiresAt = now + 60 * 1000;
  await db.prepare(
    `INSERT INTO launch_grants(id,user_id,session_id,auth_epoch,scope_version,server_id,project_id,oc_session_id,expires_at,created_at)
     VALUES(?,?,?,?,?,?,?,?,?,?)`,
  ).bind(id, actor.userId, actor.sessionId, actor.authEpoch, actor.scopeVersion, serverId, projectId, sessionId, expiresAt, now).run();
  return { id, expiresAt };
}
export async function revokeLaunchGrants(env: Env, userId: string): Promise<void> {
  const db = userDb(env);
  if (db) await quietly(db.prepare('UPDATE launch_grants SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL').bind(Date.now(), userId).run());
}

export async function listUserSessions(env: Env, userId: string, currentSessionId = ''): Promise<Array<Record<string, unknown>>> {
  const db = userDb(env);
  if (!db) return [];
  const { results } = await db.prepare('SELECT id,created_at,expires_at,revoked_at,ip,user_agent FROM user_sessions WHERE user_id=? ORDER BY created_at DESC LIMIT 50').bind(userId).all<any>();
  return (results || []).map((row) => ({
    id: row.id, current: row.id === currentSessionId, createdAt: row.created_at, expiresAt: row.expires_at,
    revokedAt: row.revoked_at || null, ip: row.ip || '', userAgent: row.user_agent || '',
  }));
}
export async function revokeUserSession(env: Env, userId: string, sessionId: string): Promise<boolean> {
  const db = userDb(env);
  if (!db) return false;
  const result = await db.prepare('UPDATE user_sessions SET revoked_at=? WHERE id=? AND user_id=? AND revoked_at IS NULL').bind(Date.now(), sessionId, userId).run();
  return Number(result.meta.changes || 0) > 0;
}
export async function setUserTotp(env: Env, userId: string, secret: string): Promise<void> {
  const db = userDb(env);
  if (!db) throw new Error('auth_unavailable');
  if (!env.FLEET_ENC_KEY) throw new Error('encryption_key_required');
  const cipher = await protectSecret(secret, env);
  await db.prepare("UPDATE users SET totp_cipher=?, totp_last_step=0, recovery_required=0, status='active', updated_at=? WHERE id=?")
    .bind(cipher, Date.now(), userId).run();
}
export async function clearUserTotp(env: Env, userId: string): Promise<void> {
  const db = userDb(env);
  if (!db) return;
  await db.prepare("UPDATE users SET totp_cipher='', recovery_required=1, updated_at=? WHERE id=?").bind(Date.now(), userId).run();
  await bumpAuthEpoch(env, userId);
}

export async function pruneAudit(env: Env, retentionDays = 90): Promise<void> {
  const db = userDb(env);
  if (!db) return;
  const cutoff = Date.now() - Math.max(1, retentionDays) * 86400 * 1000;
  await quietly(db.prepare('DELETE FROM audit_events WHERE ts<?').bind(cutoff).run());
  await quietly(db.prepare('DELETE FROM login_challenges WHERE expires_at<?').bind(Date.now() - 86400_000).run());
  await quietly(db.prepare('DELETE FROM invitations WHERE expires_at<?').bind(Date.now() - 86400_000).run());
  await quietly(db.prepare('DELETE FROM user_sessions WHERE expires_at<? OR revoked_at IS NOT NULL AND revoked_at<?').bind(Date.now(), Date.now() - 30 * 86400_000).run());
}

export async function isOwnerEligible(env: Env, ownerId: string, serverId: string, projectId: string): Promise<boolean> {
  if (!multiUserEnabled(env)) return true;
  const db = userDb(env);
  if (!db || !ownerId) return false;
  const user = await db.prepare('SELECT role,status FROM users WHERE id=?').bind(ownerId).first<{ role: string; status: string }>();
  if (!user || user.status !== 'active') return false;
  if (user.role === 'owner') return true;
  const grant = await db.prepare('SELECT all_projects,project_ids FROM user_grants WHERE user_id=? AND server_id=?').bind(ownerId, serverId).first<{ all_projects: number; project_ids: string }>();
  if (!grant) return false;
  if (Number(grant.all_projects) === 1) return true;
  try {
    const ids = JSON.parse(grant.project_ids || '[]') as string[];
    return Boolean(projectId && ids.includes(projectId));
  } catch { return false; }
}
