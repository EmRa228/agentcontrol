// Per-device short-lived sessions + rotating opaque refresh tokens stored in D1.
import type { Env } from "./index";
import { databaseFor, ensureInboxSchema } from "./inbox_store";

export const DEVICE_SESSION_COOKIE = "__Host-fleet_device_session";
export const DEVICE_REFRESH_COOKIE = "__Host-fleet_device_refresh";
export const DEVICE_SESSION_TTL_SECONDS = 12 * 60 * 60;
export const DEVICE_REFRESH_TTL_SECONDS = 365 * 24 * 60 * 60;
export const DEVICE_REFRESH_GRACE_MS = 10_000;

export interface DeviceAuthResult {
  ownerUserId: string;
  deviceId: string;
  familyId: string;
  sessionToken: string;
  refreshToken: string;
  cookies: string[];
}

export interface DeviceContext {
  kind: "device";
  deviceId: string;
  familyId: string;
  sessionToken: string;
  ownerUserId: string;
  authEpoch: number;
}

function b64url(bytes: Uint8Array): string {
  let s = "";
  for (const byte of bytes) s += String.fromCharCode(byte);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function unb64u(value: string): Uint8Array {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(normalized + "=".repeat((4 - (normalized.length % 4)) % 4));
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}
function randomToken(bytes = 32): string {
  return b64url(crypto.getRandomValues(new Uint8Array(bytes)));
}
async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function cookieValue(request: Request, name: string): string {
  const header = request.headers.get("Cookie") || "";
  for (const part of header.split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return rest.join("=");
  }
  return "";
}
function cookieString(request: Request, name: string, value: string, maxAge: number): string {
  // __Host- requires Secure, no Domain, Path=/. It is only emitted for HTTPS;
  // local HTTP dev should use a staging HTTPS hostname to test device cookies.
  const secure = new URL(request.url).protocol === "https:" ? "; Secure" : "";
  return `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}
export function deviceSessionCookie(request: Request, token: string): string {
  return cookieString(request, DEVICE_SESSION_COOKIE, token, DEVICE_REFRESH_TTL_SECONDS);
}
export function deviceRefreshCookie(request: Request, token: string): string {
  return cookieString(request, DEVICE_REFRESH_COOKIE, token, DEVICE_REFRESH_TTL_SECONDS);
}
export function clearDeviceCookies(request: Request): string[] {
  return [
    cookieString(request, DEVICE_SESSION_COOKIE, "", 0),
    cookieString(request, DEVICE_REFRESH_COOKIE, "", 0),
  ];
}
function inboxDb(env: Env): D1Database | null {
  return databaseFor(env);
}
async function encryptSmall(value: string, env: Env): Promise<string> {
  const raw = env.FLEET_ENC_KEY ? unb64u(env.FLEET_ENC_KEY) : null;
  if (!raw || raw.length !== 32) throw new Error("encryption_key_required");
  const key = await crypto.subtle.importKey("raw", raw.buffer as ArrayBuffer, "AES-GCM", false, ["encrypt", "decrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv: iv.buffer as ArrayBuffer }, key, new TextEncoder().encode(value)),
  );
  return `enc:${b64url(iv)}.${b64url(cipher)}`;
}
async function decryptSmall(value: string, env: Env): Promise<string> {
  if (!value.startsWith("enc:")) return value;
  const raw = env.FLEET_ENC_KEY ? unb64u(env.FLEET_ENC_KEY) : null;
  if (!raw || raw.length !== 32) throw new Error("encryption_key_required");
  const [ivPart, dataPart] = value.slice(4).split(".");
  const key = await crypto.subtle.importKey("raw", raw.buffer as ArrayBuffer, "AES-GCM", false, ["encrypt", "decrypt"]);
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: unb64u(ivPart).buffer as ArrayBuffer },
    key,
    unb64u(dataPart).buffer as ArrayBuffer,
  );
  return new TextDecoder().decode(plain);
}

export async function createDeviceSession(
  env: Env,
  request: Request,
  label: string,
  ownerUserId = "",
): Promise<DeviceAuthResult | null> {
  const db = inboxDb(env);
  if (!db) return null;
  await ensureInboxSchema(db);
  const now = Date.now();
  const deviceId = "dev_" + randomToken(12);
  const familyId = "fam_" + randomToken(12);
  const sessionToken = randomToken(32);
  const refreshToken = randomToken(32);
  const deviceLabel = (label || "Personal device").trim().slice(0, 120) || "Personal device";
  const ua = (request.headers.get("User-Agent") || "").slice(0, 400);
  await db.batch([
    db.prepare("INSERT INTO devices(id,owner_user_id,label,user_agent,created_at,last_used,last_seen) VALUES(?,?,?,?,?,?,?)")
      .bind(deviceId, ownerUserId, deviceLabel, ua, now, now, now),
    db.prepare("INSERT INTO device_sessions(token_hash,owner_user_id,device_id,family_id,created_at,expires_at,last_seen) VALUES(?,?,?,?,?,?,?)")
      .bind(await sha256Hex(sessionToken), ownerUserId, deviceId, familyId, now, now + DEVICE_SESSION_TTL_SECONDS * 1000, now),
    db.prepare("INSERT INTO refresh_tokens(token_hash,owner_user_id,device_id,family_id,generation,created_at,expires_at) VALUES(?,?,?,?,?,?,?)")
      .bind(await sha256Hex(refreshToken), ownerUserId, deviceId, familyId, 1, now, now + DEVICE_REFRESH_TTL_SECONDS * 1000),
  ]);
  return {
    ownerUserId,
    deviceId,
    familyId,
    sessionToken,
    refreshToken,
    cookies: [deviceSessionCookie(request, sessionToken), deviceRefreshCookie(request, refreshToken)],
  };
}

export async function getDeviceContext(request: Request, env: Env): Promise<DeviceContext | null> {
  const db = inboxDb(env);
  if (!db) return null;
  await ensureInboxSchema(db);
  const token = cookieValue(request, DEVICE_SESSION_COOKIE);
  if (!token) return null;
  const hash = await sha256Hex(token);
  const row = await db
    .prepare(
      `SELECT s.device_id, s.family_id, s.expires_at, s.owner_user_id, d.owner_user_id AS device_owner, d.auth_epoch, d.revoked_at
       FROM device_sessions s JOIN devices d ON d.id=s.device_id WHERE s.token_hash=?`,
    )
    .bind(hash)
    .first<{ device_id: string; family_id: string; expires_at: number; owner_user_id: string; device_owner: string; auth_epoch: number; revoked_at: number | null }>();
  const now = Date.now();
  if (!row) return null;
  if (row.revoked_at || row.expires_at <= now) {
    await db.prepare("DELETE FROM device_sessions WHERE token_hash=?").bind(hash).run();
    return null;
  }
  await db
    .prepare("UPDATE devices SET last_used=?, last_seen=? WHERE id=? AND (last_seen IS NULL OR last_seen<?)")
    .bind(now, now, row.device_id, now - 5 * 60 * 1000)
    .run();
  return { kind: "device", deviceId: row.device_id, familyId: row.family_id, sessionToken: token, ownerUserId: String(row.owner_user_id || row.device_owner || ''), authEpoch: Number(row.auth_epoch || 1) };
}

async function revokeFamily(env: Env, familyId: string, revokeDevice = false): Promise<void> {
  const db = inboxDb(env);
  if (!db) return;
  const now = Date.now();
  const device = await db.prepare("SELECT device_id FROM refresh_tokens WHERE family_id=? LIMIT 1").bind(familyId).first<{ device_id: string }>();
  const stmts = [
    db.prepare("UPDATE refresh_tokens SET revoked_at=? WHERE family_id=? AND revoked_at IS NULL").bind(now, familyId),
    db.prepare("DELETE FROM device_sessions WHERE family_id=?").bind(familyId),
  ];
  if (device && revokeDevice) {
    stmts.push(
      db.prepare("UPDATE devices SET revoked_at=? WHERE id=?").bind(now, device.device_id),
      db.prepare("UPDATE subscriptions SET disabled_at=?, last_error='device_revoked' WHERE device_id=?").bind(now, device.device_id),
    );
  }
  await db.batch(stmts);
}

export type RefreshResult =
  | { ok: true; deviceId: string; familyId: string; cookies: string[]; replayedGrace?: boolean }
  | { ok: false; status: number; code: string };

export async function refreshDeviceSession(env: Env, request: Request): Promise<RefreshResult> {
  const db = inboxDb(env);
  if (!db) return { ok: false, status: 503, code: "inbox_unconfigured" };
  const token = cookieValue(request, DEVICE_REFRESH_COOKIE);
  if (!token) return { ok: false, status: 401, code: "refresh_missing" };
  const hash = await sha256Hex(token);
  const row = await db
    .prepare(
      `SELECT r.*, d.revoked_at AS device_revoked
       FROM refresh_tokens r JOIN devices d ON d.id=r.device_id WHERE r.token_hash=?`,
    )
    .bind(hash)
    .first<any>();
  const now = Date.now();
  if (!row || row.device_revoked) return { ok: false, status: 401, code: "refresh_invalid" };
  if (row.revoked_at) {
    await revokeFamily(env, row.family_id);
    return { ok: false, status: 401, code: "refresh_revoked" };
  }
  if (row.expires_at <= now) return { ok: false, status: 401, code: "refresh_expired" };
  if (row.used_at) {
    if (row.grace_until && now <= row.grace_until && row.replacement_token_enc) {
      try {
        const replacement = await decryptSmall(row.replacement_token_enc, env);
        const replacementRow = await db
          .prepare("SELECT * FROM refresh_tokens WHERE token_hash=?")
          .bind(await sha256Hex(replacement))
          .first<any>();
        if (!replacementRow || replacementRow.revoked_at) {
          await revokeFamily(env, row.family_id);
          return { ok: false, status: 401, code: "refresh_invalid" };
        }
        // Recreate a short-lived session for a client that lost the first reply.
        const sessionToken = randomToken(32);
        await db.batch([
          db.prepare("DELETE FROM device_sessions WHERE device_id=?").bind(row.device_id),
          db.prepare("INSERT INTO device_sessions(token_hash,owner_user_id,device_id,family_id,created_at,expires_at,last_seen) VALUES(?,?,?,?,?,?,?)")
            .bind(await sha256Hex(sessionToken), String(row.owner_user_id || ''), row.device_id, row.family_id, now, now + DEVICE_SESSION_TTL_SECONDS * 1000, now),
        ]);
        return {
          ok: true,
          deviceId: row.device_id,
          familyId: row.family_id,
          cookies: [deviceSessionCookie(request, sessionToken), deviceRefreshCookie(request, replacement)],
          replayedGrace: true,
        };
      } catch {
        await revokeFamily(env, row.family_id);
        return { ok: false, status: 401, code: "refresh_replay" };
      }
    }
    // Reuse outside the grace window: revoke the whole chain and device (theft signal).
    await revokeFamily(env, row.family_id, true);
    return { ok: false, status: 401, code: "refresh_replay" };
  }

  const newSession = randomToken(32);
  const newRefresh = randomToken(32);
  const newHash = await sha256Hex(newRefresh);
  let encryptedReplacement: string;
  try {
    encryptedReplacement = await encryptSmall(newRefresh, env);
  } catch {
    return { ok: false, status: 503, code: "encryption_key_required" };
  }
  const replacementHash = newHash;
  const update = await db.prepare(
    `UPDATE refresh_tokens SET used_at=?, grace_until=?, replacement_hash=?, replacement_token_enc=?
     WHERE token_hash=? AND used_at IS NULL AND revoked_at IS NULL AND expires_at>?`,
  ).bind(now, now + DEVICE_REFRESH_GRACE_MS, replacementHash, encryptedReplacement, hash, now).run();
  if (!update.meta.changes) {
    return { ok: false, status: 409, code: "refresh_race" };
  }
  await db.batch([
    db.prepare("DELETE FROM device_sessions WHERE device_id=?").bind(row.device_id),
    db.prepare("INSERT INTO device_sessions(token_hash,owner_user_id,device_id,family_id,created_at,expires_at,last_seen) VALUES(?,?,?,?,?,?,?)")
      .bind(await sha256Hex(newSession), String(row.owner_user_id || ''), row.device_id, row.family_id, now, now + DEVICE_SESSION_TTL_SECONDS * 1000, now),
    db.prepare("INSERT INTO refresh_tokens(token_hash,owner_user_id,device_id,family_id,generation,created_at,expires_at) VALUES(?,?,?,?,?,?,?)")
      .bind(newHash, String(row.owner_user_id || ''), row.device_id, row.family_id, Number(row.generation || 1) + 1, now, now + DEVICE_REFRESH_TTL_SECONDS * 1000),
    db.prepare("UPDATE devices SET last_used=? WHERE id=?").bind(now, row.device_id),
  ]);
  return {
    ok: true,
    deviceId: row.device_id,
    familyId: row.family_id,
    cookies: [deviceSessionCookie(request, newSession), deviceRefreshCookie(request, newRefresh)],
  };
}

export async function revokeCurrentDevice(request: Request, env: Env): Promise<boolean> {
  const db = inboxDb(env);
  if (!db) return false;
  const token = cookieValue(request, DEVICE_SESSION_COOKIE);
  if (!token) return false;
  const row = await db
    .prepare("SELECT family_id FROM device_sessions WHERE token_hash=?")
    .bind(await sha256Hex(token))
    .first<{ family_id: string }>();
  if (!row) return false;
  await revokeFamily(env, row.family_id);
  return true;
}

export async function revokeDevice(env: Env, deviceId: string, ownerUserId?: string): Promise<boolean> {
  const db = inboxDb(env);
  if (!db) return false;
  const now = Date.now();
  const result = await db
    .prepare("UPDATE devices SET revoked_at=? WHERE id=? AND revoked_at IS NULL" + (ownerUserId !== undefined ? " AND owner_user_id=?" : ""))
    .bind(...(ownerUserId !== undefined ? [now, deviceId, ownerUserId] : [now, deviceId]))
    .run();
  if (!result.meta.changes) return false;
  await db.batch([
    db.prepare("UPDATE refresh_tokens SET revoked_at=? WHERE device_id=? AND revoked_at IS NULL").bind(now, deviceId),
    db.prepare("DELETE FROM device_sessions WHERE device_id=?").bind(deviceId),
    db.prepare("UPDATE subscriptions SET disabled_at=?, last_error='device_revoked' WHERE device_id=? AND disabled_at IS NULL").bind(now, deviceId),
    db.prepare("DELETE FROM presence WHERE device_id=?").bind(deviceId),
    // Pending deliveries addressed to a revoked device must not be sent.
    db.prepare("UPDATE deliveries SET state='cancelled', updated_at=? WHERE target_id=? AND state IN ('queued','sending')").bind(now, deviceId),
  ]);
  return true;
}

export async function revokeAllDeviceAuth(env: Env): Promise<number> {
  const db = inboxDb(env);
  if (!db) return 0;
  const now = Date.now();
  const countRow = await db.prepare("SELECT COUNT(*) AS n FROM devices WHERE revoked_at IS NULL").first<{ n: number }>();
  await db.batch([
    db.prepare("UPDATE devices SET revoked_at=? WHERE revoked_at IS NULL").bind(now),
    db.prepare("UPDATE refresh_tokens SET revoked_at=? WHERE revoked_at IS NULL").bind(now),
    db.prepare("DELETE FROM device_sessions"),
    db.prepare("UPDATE subscriptions SET disabled_at=?, last_error='device_revoked' WHERE disabled_at IS NULL").bind(now),
    db.prepare("UPDATE deliveries SET state='cancelled', updated_at=? WHERE state IN ('queued','sending')").bind(now),
    db.prepare("DELETE FROM presence"),
  ]);
  return Number(countRow?.n || 0);
}

export async function listDevices(env: Env, ownerUserId?: string): Promise<Array<Record<string, unknown>>> {
  const db = inboxDb(env);
  if (!db) return [];
  const filter = ownerUserId !== undefined ? 'WHERE d.owner_user_id=?' : '';
  const { results } = await db
    .prepare(
      `SELECT d.id,d.owner_user_id,d.label,d.user_agent,d.created_at,d.last_used,d.last_seen,d.revoked_at,
       (SELECT COUNT(*) FROM subscriptions s WHERE s.device_id=d.id AND s.disabled_at IS NULL) AS subscriptions
       FROM devices d ${filter} ORDER BY d.created_at DESC LIMIT 100`,
    )
    .bind(...(ownerUserId !== undefined ? [ownerUserId] : []))
    .all();
  return results || [];
}

export async function getDeviceRow(env: Env, deviceId: string): Promise<any | null> {
  const db = inboxDb(env);
  if (!db) return null;
  return db.prepare("SELECT * FROM devices WHERE id=?").bind(deviceId).first();
}
