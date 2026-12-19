import type { Env } from './index';
import { json } from './http';
import {
  actorSummary, capabilitiesFor, consumeLoginChallenge, createLoginChallenge, createSession as createMultiSession,
  createUser, getGrants, getUserByLogin, issueRecoveryCodes, listAudit, listUsers, normalizeLogin, publicUser,
  recordAudit, recordRateFailure, resetRateLimit, revokeSessionByRequest, clearSessionCookie, roleGuide, setGrants,
  bumpAuthEpoch, bumpScopeVersion, verifyPasswordRecord, verifyRecoveryCode, verifyUserTotp, userById, auditCsv,
  checkRateLimit, type Actor, type UserRecord, type FleetRole,
} from './identity';
import { sha256Hex } from './auth';
import { generateTotpSecret, provisioningUri } from './totp';
import { protectSecret } from './auth';
import { createDeviceSession, revokeCurrentDevice, clearDeviceCookies } from './device';

const ipOf = (request: Request) => String(request.headers.get('CF-Connecting-IP') || 'unknown').slice(0, 80);
function findCookie(request: Request, name: string) {
  for (const part of (request.headers.get('Cookie') || '').split(';')) {
    const [k, ...rest] = part.trim().split('=');
    if (k === name) return rest.join('=');
  }
  return '';
}
function randomToken(bytes = 24) {
  return [...crypto.getRandomValues(new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function multiLogin(request: Request, env: Env, body: any): Promise<Response> {
  if (!env.DB) return json({ error: 'Multi-user storage unavailable', code: 'auth_unavailable' }, 503);
  const ip = ipOf(request);
  const login = normalizeLogin(String(body?.username || body?.login || ''));
  if (!(await checkRateLimit(env, `login:${ip}`))) return json({ error: 'Too many attempts — try again later', code: 'rate_limited' }, 429);
  if (!login || typeof body?.password !== 'string' || !body.password) {
    await recordRateFailure(env, `login:${ip}`);
    return json({ error: 'Invalid credentials', code: 'invalid_credentials' }, 401);
  }
  const user = await getUserByLogin(env, login);
  const valid = user ? await verifyPasswordRecord(String(body.password), user.password_record) : false;
  if (!user || !valid || user.status !== 'active' || !user.totp_cipher || user.recovery_required) {
    await recordRateFailure(env, `login:${ip}`);
    await recordAudit(env, user?.id || 'unknown', 'auth.login', { result: 'failed', ip, detailCode: 'invalid_credentials' });
    return json({ error: 'Invalid credentials', code: 'invalid_credentials' }, 401);
  }
  const token = await createLoginChallenge(env, user, 'login');
  await recordAudit(env, user.id, 'auth.login.challenge', { result: 'ok', ip });
  return json({ ok: true, totp_required: true, login_token: token, expires_in: 120 });
}

export async function multiLoginTotp(request: Request, env: Env, body: any): Promise<Response> {
  if (!env.DB) return json({ error: 'Multi-user storage unavailable', code: 'auth_unavailable' }, 503);
  const ip = ipOf(request);
  if (!(await checkRateLimit(env, `totp:${ip}`))) return json({ error: 'Too many attempts — try again later', code: 'rate_limited' }, 429);
  const consumed = await consumeLoginChallenge(env, String(body?.login_token || ''), 'login');
  if (!consumed) return json({ error: 'Login expired — start again with your password', code: 'login_expired' }, 401);
  const user = await userById(env.DB, consumed.userId);
  if (!user || user.status !== 'active' || Number(user.auth_epoch) !== Number(consumed.epoch)) {
    await recordRateFailure(env, `totp:${ip}`);
    return json({ error: 'Invalid credentials', code: 'invalid_credentials' }, 401);
  }
  let recovery = false;
  if (typeof body?.recovery_code === 'string' && body.recovery_code.trim()) {
    recovery = await verifyRecoveryCode(env, user.id, body.recovery_code);
    if (!recovery) {
      await recordRateFailure(env, `totp:${ip}`);
      await recordAudit(env, user.id, 'auth.recovery', { result: 'failed', ip });
      return json({ error: 'Invalid recovery code', code: 'invalid_credentials' }, 401);
    }
  } else if (!(await verifyUserTotp(env, user, String(body?.totp || '')))) {
    await recordRateFailure(env, `totp:${ip}`);
    await recordAudit(env, user.id, 'auth.login', { result: 'failed', ip, detailCode: 'invalid_totp' });
    return json({ error: 'Invalid authenticator code', totp_required: true }, 401);
  }
  await resetRateLimit(env, `totp:${ip}`);
  await revokeSessionByRequest(request, env);
  const session = await createMultiSession(env, request, user);
  await recordAudit(env, user.id, recovery ? 'auth.recovery_login' : 'auth.login', { result: 'ok', ip });
  const fresh = await userById(env.DB, user.id);
  const response = json({ ok: true, ...actorSummary({ userId: user.id, role: user.role, sessionId: session.sessionId, authEpoch: user.auth_epoch, scopeVersion: user.scope_version, login: user.login_norm, displayName: user.display_name, status: user.status }), user: publicUser(fresh || user, await getGrants(env, user.id)), recovery_required: recovery || Boolean(user.recovery_required) });
  response.headers.append('Set-Cookie', session.cookie);
  if (body?.remember_device === true && !recovery) {
    const device = await createDeviceSession(env, request, String(body?.device_label || 'Personal device'), user.id).catch(() => null);
    if (device) for (const cookie of device.cookies) response.headers.append('Set-Cookie', cookie);
  }
  return response;
}

export async function multiLogout(request: Request, env: Env, actor: Actor | null): Promise<Response> {
  await revokeSessionByRequest(request, env);
  try { await revokeCurrentDevice(request, env); } catch { /* best effort */ }
  if (actor?.userId) await recordAudit(env, actor.userId, 'auth.logout', { result: 'ok', ip: ipOf(request) });
  const response = json({ ok: true });
  response.headers.append('Set-Cookie', clearSessionCookie(request));
  for (const cookie of clearDeviceCookies(request)) response.headers.append('Set-Cookie', cookie);
  return response;
}

export async function multiMe(env: Env, actor: Actor, user: UserRecord): Promise<Response> {
  const grants = await getGrants(env, actor.userId);
  return json({
    ...actorSummary(actor),
    user: publicUser(user, grants),
    recovery_required: Boolean(user.recovery_required),
    grants: actor.role === 'owner' ? grants : grants,
  });
}

export async function multiChangePassword(request: Request, env: Env, actor: Actor, user: UserRecord, body: any): Promise<Response> {
  if (!(await verifyPasswordRecord(String(body?.current_password || ''), user.password_record))) return json({ error: 'Wrong current password' }, 401);
  if (!(await verifyUserTotp(env, user, String(body?.totp || '')))) return json({ error: 'Invalid authenticator code', totp_required: true }, 401);
  const next = String(body?.new_password || '');
  if (next.length < 8) return json({ error: 'Password must be at least 8 characters' }, 400);
  const { passwordHash } = await import('./identity');
  await env.DB!.prepare('UPDATE users SET password_record=?, recovery_required=0, updated_at=? WHERE id=?').bind(await passwordHash(next), Date.now(), user.id).run();
  await bumpAuthEpoch(env, user.id);
  await recordAudit(env, actor.userId, 'auth.password_change', { result: 'ok', ip: ipOf(request) });
  const response = json({ ok: true, relogin_required: true });
  response.headers.append('Set-Cookie', clearSessionCookie(request));
  return response;
}

export async function multiUsersApi(env: Env, request: Request, url: URL, actor: Actor, revokePanel?: (userId: string) => Promise<void>): Promise<Response> {
  if (!env.DB) return json({ error: 'Multi-user storage unavailable', code: 'auth_unavailable' }, 503);
  const path = url.pathname;
  if (path === '/api/fleet/roles' && request.method === 'GET') return json(roleGuide());
  if (path === '/api/fleet/audit' && request.method === 'GET') {
    const page = await listAudit(env, url);
    if (url.searchParams.get('format') === 'csv') {
      return new Response(auditCsv(page.rows), { headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': 'attachment; filename="fleet-audit.csv"', 'cache-control': 'no-store' } });
    }
    return json({ events: page.rows, nextCursor: page.nextCursor });
  }
  if (path === '/api/fleet/users' && request.method === 'GET') {
    const users = await listUsers(env);
    const out = [];
    for (const user of users) out.push(publicUser(user, await getGrants(env, user.id)));
    return json({ users: out });
  }
  if (path === '/api/fleet/users' && request.method === 'POST') {
    const data = await request.json().catch(() => ({})) as any;
    if (data.role && data.role !== 'member') return json({ error: 'Only Members can be invited; Owner is fixed' }, 400);
    const secret = randomToken(24);
    const tempPassword = randomToken(24);
    const created = await createUser(env, {
      login: String(data.login || data.username || ''), password: tempPassword,
      displayName: String(data.displayName || data.display_name || data.login || ''), role: 'member', status: 'invited',
    });
    if (!created.ok) return json({ error: created.error }, created.status as any);
    if (Array.isArray(data.grants)) await setGrants(env, created.user.id, data.grants);
    const token = randomToken(32);
    const now = Date.now();
    await env.DB.prepare('INSERT INTO invitations(token_hash,user_id,purpose,expires_at,created_at) VALUES(?,?,?,?,?)')
      .bind(await sha256Hex(token), created.user.id, 'invite', now + 7 * 86400 * 1000, now).run();
    await recordAudit(env, actor.userId, 'user.invite', { result: 'ok', detailCode: 'invited' });
    return json({ ok: true, user: publicUser(created.user, await getGrants(env, created.user.id)), invite_token: token, invite_path: `/?invite=${token}` }, 201);
  }
  const userMatch = path.match(/^\/api\/fleet\/users\/([^/]+)(?:\/(invite|reset-password|reset-totp|revoke-sessions|disable|enable))?$/);
  if (userMatch) {
    const id = decodeURIComponent(userMatch[1]);
    const action = userMatch[2] || '';
    const target = await userById(env.DB, id);
    if (!target) return json({ error: 'User not found' }, 404);
    if (!action && (request.method === 'PATCH' || request.method === 'PUT')) {
      const data = await request.json().catch(() => ({})) as any;
      if (data.role && data.role !== target.role) return json({ error: 'Role changes are not allowed', code: 'role_fixed' }, 400);
      if (data.displayName !== undefined) {
        await env.DB.prepare('UPDATE users SET display_name=?, updated_at=? WHERE id=?').bind(String(data.displayName).slice(0, 120), Date.now(), id).run();
      }
      if (Array.isArray(data.grants)) await setGrants(env, id, data.grants);
      if (Array.isArray(data.grants) || data.displayName !== undefined) await bumpScopeVersion(env, id);
      await recordAudit(env, actor.userId, 'user.update', { result: 'ok', detailCode: 'updated' });
      const fresh = await userById(env.DB, id);
      return json({ ok: true, user: publicUser(fresh || target, await getGrants(env, id)) });
    }
    if (action === 'revoke-sessions' && request.method === 'POST') {
      await bumpAuthEpoch(env, id);
      if (revokePanel) await revokePanel(id).catch(() => {});
      await recordAudit(env, actor.userId, 'user.revoke_sessions', { result: 'ok' });
      return json({ ok: true });
    }
    if ((action === 'disable' || action === 'enable') && request.method === 'POST') {
      if (target.role === 'owner' && action === 'disable') {
        const owners = await env.DB.prepare("SELECT COUNT(*) AS n FROM users WHERE role='owner' AND status='active'").first<{ n: number }>();
        if (Number(owners?.n || 0) <= 1) return json({ error: 'Cannot disable the only Owner' }, 409);
      }
      if (target.role === 'owner' && action === 'enable' && target.status === 'disabled') {
        const owners = await env.DB.prepare("SELECT COUNT(*) AS n FROM users WHERE role='owner' AND status='active' AND id<>?").bind(id).first<{ n: number }>();
        if (Number(owners?.n || 0) >= 1) return json({ error: 'Only one active Owner is allowed' }, 409);
      }
      const status = action === 'disable' ? 'disabled' : (target.totp_cipher ? 'active' : 'enrolling');
      await env.DB.prepare('UPDATE users SET status=?, updated_at=? WHERE id=?').bind(status, Date.now(), id).run();
      if (action === 'disable') {
        await bumpAuthEpoch(env, id);
        if (revokePanel) await revokePanel(id).catch(() => {});
      }
      await recordAudit(env, actor.userId, action === 'disable' ? 'user.disable' : 'user.enable', { result: 'ok' });
      return json({ ok: true, user: publicUser({ ...target, status: status as any }, await getGrants(env, id)) });
    }
    if ((action === 'reset-password' || action === 'reset-totp' || action === 'invite') && request.method === 'POST') {
      if (target.role === 'owner') return json({ error: 'Owner changes require the verified owner flow' }, 403);
      const patch = action === 'reset-password' ? 'password_record=\'\', totp_cipher=\'\', status=\'enrolling\''
        : action === 'reset-totp' ? "totp_cipher='', recovery_required=1, status='enrolling'" : '';
      if (patch) await env.DB.prepare(`UPDATE users SET ${patch}, updated_at=? WHERE id=?`).bind(Date.now(), id).run();
      await bumpAuthEpoch(env, id);
      if (revokePanel) await revokePanel(id).catch(() => {});
      const token = randomToken(32);
      const now = Date.now();
      await env.DB.prepare('INSERT INTO invitations(token_hash,user_id,purpose,expires_at,created_at) VALUES(?,?,?,?,?)')
        .bind(await sha256Hex(token), id, action === 'invite' ? 'invite' : 'reset', now + 3600 * 1000, now).run();
      await recordAudit(env, actor.userId, `user.${action.replace('-', '_')}`, { result: 'ok' });
      return json({ ok: true, invite_token: token, invite_path: `/?invite=${token}` });
    }
    return json({ error: 'not found' }, 404);
  }
  return json({ error: 'not found' }, 404);
}

export async function multiInvite(request: Request, env: Env): Promise<Response> {
  if (!env.DB) return json({ error: 'Multi-user storage unavailable', code: 'auth_unavailable' }, 503);
  const data = await request.json().catch(() => ({})) as any;
  const token = String(data.token || '');
  if (!token) return json({ error: 'Invitation required' }, 400);
  const row = await env.DB.prepare('SELECT * FROM invitations WHERE token_hash=? AND consumed_at IS NULL AND expires_at>?').bind(await sha256Hex(token), Date.now()).first<any>();
  if (!row) return json({ error: 'Invitation expired or invalid', code: 'invite_invalid' }, 400);
  const user = await userById(env.DB, row.user_id);
  if (!user) return json({ error: 'Invitation invalid', code: 'invite_invalid' }, 400);
  const password = String(data.password || '');
  if (password.length < 8) return json({ error: 'Password must be at least 8 characters' }, 400);
  const secret = generateTotpSecret();
  if (!env.FLEET_ENC_KEY) return json({ error: 'Encryption key is required for TOTP', code: 'auth_unavailable' }, 503);
  const cipher = await protectSecret(secret, env);
  const { passwordHash } = await import('./identity');
  const now = Date.now();
  const updated = await env.DB.prepare(
    `UPDATE invitations SET consumed_at=? WHERE token_hash=? AND consumed_at IS NULL AND expires_at>?`,
  ).bind(now, await sha256Hex(token), now).run();
  if (!Number(updated.meta.changes || 0)) return json({ error: 'Invitation expired or invalid', code: 'invite_invalid' }, 400);
  await env.DB.prepare("UPDATE users SET password_record=?, totp_cipher=?, status='enrolling', recovery_required=0, updated_at=? WHERE id=?")
    .bind(await passwordHash(password), cipher, now, user.id).run();
  const codes = await issueRecoveryCodes(env, user.id);
  const challenge = await createLoginChallenge(env, { ...user, status: 'enrolling' }, 'enroll');
  const host = new URL(request.url).hostname;
  return json({ ok: true, enrollment_token: challenge, totp_secret: secret, otpauth_uri: provisioningUri(secret, user.login_norm), recovery_codes: codes, provisioning_uri: provisioningUri(secret, user.login_norm), host });
}

export async function multiInviteTotp(request: Request, env: Env, body: any): Promise<Response> {
  if (!env.DB) return json({ error: 'Multi-user storage unavailable', code: 'auth_unavailable' }, 503);
  const consumed = await consumeLoginChallenge(env, String(body?.enrollment_token || body?.login_token || ''), 'enroll');
  if (!consumed) return json({ error: 'Enrollment expired', code: 'enroll_expired' }, 401);
  const user = await userById(env.DB, consumed.userId);
  if (!user || user.status !== 'enrolling') return json({ error: 'Enrollment invalid' }, 400);
  if (!(await verifyUserTotp(env, user, String(body?.totp || body?.code || '')))) return json({ error: 'Invalid authenticator code', totp_required: true }, 401);
  await env.DB.prepare("UPDATE users SET status='active', recovery_required=0, updated_at=? WHERE id=?").bind(Date.now(), user.id).run();
  const fresh = await userById(env.DB, user.id);
  const session = await createMultiSession(env, request, fresh!);
  await recordAudit(env, user.id, 'auth.enroll', { result: 'ok' });
  const response = json({ ok: true, ...actorSummary({ userId: fresh!.id, role: fresh!.role, sessionId: session.sessionId, authEpoch: fresh!.auth_epoch, scopeVersion: fresh!.scope_version, login: fresh!.login_norm, displayName: fresh!.display_name, status: fresh!.status }) });
  response.headers.append('Set-Cookie', session.cookie);
  return response;
}

export async function bootstrapOwner(env: Env, request: Request): Promise<Response> {
  if (!env.DB) return json({ error: 'Multi-user storage unavailable', code: 'auth_unavailable' }, 503);
  const expected = String(env.FLEET_BOOTSTRAP_TOKEN || '');
  const supplied = String(request.headers.get('X-Fleet-Bootstrap-Token') || '');
  if (!expected || supplied !== expected) return json({ error: 'Operator bootstrap token required', code: 'bootstrap_required' }, 403);
  const existing = await env.DB.prepare('SELECT id FROM users WHERE role=\'owner\' LIMIT 1').first<any>();
  if (existing) return json({ error: 'Owner already configured' }, 409);
  const data = await request.json().catch(() => ({})) as any;
  const secret = generateTotpSecret();
  const created = await createUser(env, {
    login: String(data.login || data.username || ''), password: String(data.password || ''),
    displayName: String(data.displayName || data.login || 'Owner'), role: 'owner', status: 'active', totpSecret: secret,
  });
  if (!created.ok) return json({ error: created.error }, created.status as any);
  const codes = await issueRecoveryCodes(env, created.user.id);
  await env.DB.prepare("UPDATE auth_state SET migration_stage='bootstrap', initial_owner_id=?, updated_at=? WHERE id=1").bind(created.user.id, Date.now()).run();
  return json({ ok: true, user: publicUser(created.user), totp_secret: secret, otpauth_uri: provisioningUri(secret, created.user.login_norm), recovery_codes: codes });
}

export async function multiMeSessions(env: Env, actor: Actor): Promise<Response> {
  const { listUserSessions } = await import('./identity');
  return json({ sessions: await listUserSessions(env, actor.userId, actor.sessionId) });
}
export async function multiMeRevokeSession(env: Env, actor: Actor, sessionId: string): Promise<Response> {
  const { revokeUserSession } = await import('./identity');
  if (sessionId === actor.sessionId) return json({ error: 'Cannot revoke the current session here; sign out instead' }, 409);
  const ok = await revokeUserSession(env, actor.userId, sessionId);
  if (!ok) return json({ error: 'Session not found' }, 404);
  await recordAudit(env, actor.userId, 'auth.session_revoke', { result: 'ok', detailCode: 'self' });
  return json({ ok: true });
}
export async function multiTotpBegin(env: Env, actor: Actor, user: UserRecord, body: any): Promise<Response> {
  if (!env.DB) return json({ error: 'Multi-user storage unavailable' }, 503);
  if (!(await verifyPasswordRecord(String(body?.current_password || ''), user.password_record))) return json({ error: 'Wrong current password' }, 401);
  if (user.totp_cipher && !user.recovery_required && !(await verifyUserTotp(env, user, String(body?.totp || '')))) return json({ error: 'Current authenticator code is required', totp_required: true }, 401);
  const secret = generateTotpSecret();
  const pendingToken = randomToken(24);
  const hash = await sha256Hex(pendingToken);
  await Promise.resolve(env.DB.prepare("INSERT OR REPLACE INTO auth_rate_limits(key,attempts,reset_at,updated_at) VALUES(?,?,?,?)")
    .bind(`totp_enroll:${actor.userId}`, 0, Date.now() + 10 * 60 * 1000, Date.now()).run()).catch(() => {});
  // Pending secret is stored encrypted in a signed short-lived token response; enabling requires the token.
  const pending = JSON.stringify({ userId: user.id, secret, exp: Date.now() + 10 * 60 * 1000 });
  const response = json({ ok: true, secret, provisioning_uri: provisioningUri(secret, user.login_norm), pending_token: pendingToken });
  // Keep the pending secret encrypted in the server-side auth_rate_limits table under a non-secret key.
  const { protectSecret } = await import('./auth');
  const encrypted = await protectSecret(pending, env);
  await env.DB.prepare("INSERT OR REPLACE INTO invitations(token_hash,user_id,purpose,expires_at,created_at) VALUES(?,?,?,?,?)")
    .bind(hash, user.id, 'totp_enroll', Date.now() + 10 * 60 * 1000, Date.now()).run();
  // store encrypted payload in login_challenges with token_hash = hash of pendingToken + suffix
  await env.DB.prepare("INSERT OR REPLACE INTO login_challenges(token_hash,user_id,purpose,epoch,expires_at,created_at) VALUES(?,?,?,?,?,?)")
    .bind(await sha256Hex(pendingToken + ':payload'), user.id, encrypted, Number(user.auth_epoch), Date.now() + 10 * 60 * 1000, Date.now()).run();
  return response;
}
export async function multiTotpEnable(env: Env, actor: Actor, user: UserRecord, body: any): Promise<Response> {
  if (!env.DB) return json({ error: 'Multi-user storage unavailable' }, 503);
  const token = String(body?.pending_token || '');
  if (!token) return json({ error: 'Start authenticator setup first' }, 400);
  const row = await env.DB.prepare("SELECT * FROM login_challenges WHERE token_hash=? AND user_id=? AND consumed_at IS NULL AND expires_at>?")
    .bind(await sha256Hex(token + ':payload'), user.id, Date.now()).first<any>();
  if (!row || row.purpose === '') return json({ error: 'Setup expired; start again' }, 400);
  let secret = '';
  try {
    const { revealSecret } = await import('./auth');
    const parsed = JSON.parse(await revealSecret(String(row.purpose), env));
    if (String(parsed.userId || '') !== String(user.id)) return json({ error: 'Invalid setup' }, 400);
    secret = String(parsed.secret || '');
  } catch { return json({ error: 'Could not verify setup' }, 400); }
  // Secret is encrypted; verify with its plain value.
  const { verifyTotpStep } = await import('./totp');
  const step = await verifyTotpStep(secret, String(body?.code || body?.totp || ''));
  if (step === null) return json({ error: 'Invalid authenticator code', totp_required: true }, 401);
  const { setUserTotp, issueRecoveryCodes } = await import('./identity');
  await setUserTotp(env, user.id, secret);
  const codes = await issueRecoveryCodes(env, user.id);
  await env.DB.prepare('UPDATE login_challenges SET consumed_at=? WHERE token_hash=?').bind(Date.now(), row.token_hash).run();
  await recordAudit(env, actor.userId, 'auth.totp_enroll', { result: 'ok' });
  return json({ ok: true, recovery_codes: codes });
}
