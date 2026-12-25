// Agent Inbox: signed server ingest, D1 projection, per-device sessions,
// smart notification dispatch, Web Push, Telegram/ntfy and the Fleet API.
import type { Env, StoredServer } from "./index";
import { json } from "./http";
import { databaseFor, ensureInboxSchema } from "./inbox_store";
import { createLaunchGrant, isOwnerEligible, multiUserEnabled, recordAudit, type Actor } from "./identity";
import { readServers, unlock } from "./registry";
import {
  protectSecret,
  revealSecret,
  requestCookie,
  sameOriginRequest,
  sha256Hex,
} from "./auth";
import {
  DEVICE_SESSION_COOKIE,
  clearDeviceCookies,
  getDeviceContext,
  listDevices,
  revokeDevice,
  type DeviceContext,
} from "./device";
import {
  PushConfigError,
  sendWebPush,
  validatePushEndpoint,
  vaultConfigured,
  vaultPublicKey,
  type PushSubscriptionRecord,
} from "./webpush";

export const INBOX_CONTRACT_VERSION = 1;
export const INBOX_MIN_UI = 1;
const SOURCE_PROVIDERS = new Set(["opencode", "cursor"]);
const EVENT_KINDS = new Set([
  "running", "retrying", "ready", "failed", "interrupted", "stopped",
  "permission", "question", "stalled", "unknown", "offline", "online", "heartbeat",
]);
const ATTENTION_KINDS = new Set([
  "ready", "failed", "interrupted", "permission", "question", "stalled", "unknown", "offline",
]);
const URGENT_KINDS = new Set([
  "permission", "question", "failed", "interrupted", "stalled", "unknown", "offline",
]);
const STATES = new Set([
  "running", "retrying", "ready", "failed", "interrupted", "stopped",
  "permission", "question", "stalled", "unknown", "offline", "online",
]);

function nowMs(): number {
  return Date.now();
}
function b64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function unb64url(value: string): Uint8Array {
  const n = value.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(n + "=".repeat((4 - (n.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}
function b64(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}
function unb64(value: string): Uint8Array {
  const bin = atob(value);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}
function uid(prefix: string, bytes = 18): string {
  return prefix + "_" + b64url(crypto.getRandomValues(new Uint8Array(bytes)));
}
function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  const obj = value as Record<string, unknown>;
  return "{" + Object.keys(obj).sort().map((k) => JSON.stringify(k) + ":" + canonical(obj[k])).join(",") + "}";
}
async function hashText(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
function dbOf(env: Env): D1Database | null {
  return databaseFor(env);
}

async function rememberPublicOrigin(env: Env, requestUrl: string): Promise<void> {
  if (env.INBOX_PUBLIC_ORIGIN?.trim()) return;
  const db = dbOf(env);
  if (!db) return;
  try {
    const parsed = new URL(requestUrl);
    if (parsed.protocol !== "https:" && parsed.hostname !== "localhost" && parsed.hostname !== "127.0.0.1") return;
    const existing = await db.prepare("SELECT value FROM meta WHERE key='public_origin'").first<{ value: string }>();
    if (!existing) {
      await db.prepare("INSERT OR IGNORE INTO meta(key,value) VALUES('public_origin',?)").bind(parsed.origin).run();
    }
  } catch { /* public origin is best-effort until the first authenticated request */ }
}

async function publicOrigin(env: Env): Promise<string> {
  const configured = (env.INBOX_PUBLIC_ORIGIN || "").trim().replace(/\/$/, "");
  if (configured) return configured;
  const db = dbOf(env);
  if (db) {
    try {
      const row = await db.prepare("SELECT value FROM meta WHERE key='public_origin'").first<{ value: string }>();
      if (row?.value) return row.value.replace(/\/$/, "");
    } catch { /* ignore */ }
  }
  return "https://fleet.example.com";
}
function inboxUnavailable(): Response {
  return json({ error: "Agent Inbox storage is not configured", code: "inbox_unconfigured" }, 503);
}
function safeInt(value: unknown, fallback = 0): number {
  if (value === null || value === undefined || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}
function safeText(value: unknown, max: number): string {
  if (value === null || value === undefined) return "";
  return String(value).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, " ").slice(0, max);
}

// ---------------------------------------------------------------------------
// Signing / ingest
// ---------------------------------------------------------------------------
async function hmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", unb64url(secret).buffer as ArrayBuffer, { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}
export async function signInboxRequest(
  secret: string,
  method: string,
  path: string,
  keyId: string,
  timestamp: string,
  nonce: string,
  body: string | Uint8Array,
): Promise<string> {
  const bytes = typeof body === "string" ? new TextEncoder().encode(body) : body;
  const opad = new TextEncoder().encode("POST".slice(0, 0)); // no-op keeps tree-shakers honest
  const digest = await hashTextBytes(bytes);
  const payload = [method.toUpperCase(), path, keyId, timestamp, nonce, digest].join("\n");
  const key = await hmacKey(secret);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload)));
  void opad;
  return b64url(sig);
}
async function hashTextBytes(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes.buffer as ArrayBuffer);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
export async function verifySignedRequest(
  request: Request,
  env: Env,
  bodyBytes: Uint8Array,
  path: string,
): Promise<{ ok: true; source: any } | { ok: false; status: number; code: string }> {
  const db = dbOf(env);
  if (!db) return { ok: false, status: 503, code: "inbox_unconfigured" };
  const keyId = request.headers.get("X-AC-Key-Id") || "";
  const timestamp = request.headers.get("X-AC-Timestamp") || "";
  const nonce = request.headers.get("X-AC-Nonce") || "";
  const signature = request.headers.get("X-AC-Signature") || "";
  if (!keyId || !/^\d{1,12}$/.test(timestamp) || !/^[A-Za-z0-9_-]{16,64}$/.test(nonce) || !/^[A-Za-z0-9_-]{20,64}$/.test(signature)) {
    return { ok: false, status: 401, code: "invalid_signature" };
  }
  const now = nowMs();
  if (Math.abs(now / 1000 - Number(timestamp)) > 300) return { ok: false, status: 401, code: "timestamp_out_of_window" };
  const source = await db
    .prepare("SELECT * FROM sources WHERE key_id=? AND enabled=1 AND paused=0")
    .bind(keyId)
    .first<any>();
  if (!source) return { ok: false, status: 401, code: "unknown_key" };
  let secret: string;
  try {
    secret = await revealSecret(source.encrypted_key, env);
  } catch {
    return { ok: false, status: 503, code: "credential_error" };
  }
  const digest = await hashTextBytes(bodyBytes);
  const payload = ["POST", path, keyId, timestamp, nonce, digest].join("\n");
  const key = await hmacKey(secret);
  let valid = false;
  try {
    valid = await crypto.subtle.verify("HMAC", key, unb64url(signature).buffer as ArrayBuffer, new TextEncoder().encode(payload));
  } catch {
    valid = false;
  }
  if (!valid) return { ok: false, status: 401, code: "invalid_signature" };
  // Nonce is consumed only after signature verification.
  const expires = now + 600_000;
  const inserted = await db
    .prepare("INSERT OR IGNORE INTO ingest_nonces(key_id,nonce,expires_at) VALUES(?,?,?)")
    .bind(keyId, nonce, expires)
    .run();
  if (!inserted.meta.changes) return { ok: false, status: 401, code: "replay" };
  // Opportunistic cleanup, bounded; never blocks ingestion on failure.
  if (Math.random() < 0.02) {
    try {
      await db.prepare("DELETE FROM ingest_nonces WHERE expires_at<?").bind(now).run();
    } catch { /* ignore */ }
  }
  return { ok: true, source };
}

export const TASK_RETENTION_DAYS = 10;

export async function pruneInbox(env: Env): Promise<void> {
  const db = dbOf(env);
  if (!db) return;
  const now = Date.now();
  try {
    await db.batch([
      db.prepare("DELETE FROM deliveries WHERE state IN ('sent','dead','cancelled') AND updated_at<?").bind(now - 30 * 86400_000),
      db.prepare("DELETE FROM events WHERE received_at<?").bind(now - 90 * 86400_000),
      db.prepare("DELETE FROM task_changes WHERE at<?").bind(now - 90 * 86400_000),
      db.prepare("DELETE FROM audit WHERE ts<?").bind(now - 90 * 86400_000),
      db.prepare("DELETE FROM ingest_nonces WHERE expires_at<?").bind(now),
      db.prepare("DELETE FROM presence WHERE visible_until<? AND active_until<?").bind(now, now),
      db.prepare("DELETE FROM idempotency WHERE created_at<?").bind(now - 86400_000),
      db.prepare("DELETE FROM action_tokens WHERE expires_at<?").bind(now),
    ]);
  } catch { /* pruning is best-effort; delivery and source state are never deleted */ }
  try {
    await pruneOldTasks(db, now);
  } catch { /* task retention stays best-effort and never blocks ingestion */ }
}

async function pruneOldTasks(db: D1Database, now: number, days = TASK_RETENTION_DAYS): Promise<number> {
  const cutoff = now - Math.max(1, days) * 86400_000;
  // Keep the single most recent task even when every task is older than the window.
  const keep = await db
    .prepare(
      `SELECT id FROM tasks
       ORDER BY CASE WHEN changed_at > updated_at THEN changed_at ELSE updated_at END DESC,
                created_at DESC, id DESC LIMIT 1`,
    )
    .first<{ id: string }>();
  const keepId = String(keep?.id || "");
  const stale = await db
    .prepare(
      `SELECT id FROM tasks
       WHERE (CASE WHEN changed_at > updated_at THEN changed_at ELSE updated_at END) < ?
         AND id <> ?
       ORDER BY CASE WHEN changed_at > updated_at THEN changed_at ELSE updated_at END ASC, id ASC
       LIMIT 500`,
    )
    .bind(cutoff, keepId)
    .all<{ id: string }>();
  const ids = (stale.results || []).map((row) => String(row.id)).filter(Boolean);
  let deleted = 0;
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100);
    const marks = chunk.map(() => "?").join(",");
    const results = await db.batch([
      db.prepare(`DELETE FROM task_runs WHERE task_id IN (${marks})`).bind(...chunk),
      db.prepare(`DELETE FROM task_changes WHERE task_id IN (${marks})`).bind(...chunk),
      db.prepare(`DELETE FROM deliveries WHERE task_id IN (${marks})`).bind(...chunk),
      db.prepare(`DELETE FROM action_tokens WHERE task_id IN (${marks})`).bind(...chunk),
      db.prepare(`DELETE FROM presence WHERE task_id IN (${marks})`).bind(...chunk),
      db.prepare(`DELETE FROM events WHERE task_id IN (${marks})`).bind(...chunk),
      db.prepare(`DELETE FROM tasks WHERE id IN (${marks})`).bind(...chunk),
    ]);
    const removed = Number((results || [])[6]?.meta?.changes || 0);
    deleted += removed || chunk.length;
  }
  return deleted;
}

export async function handleInboxIngest(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
  const db = dbOf(env);
  if (!db) return inboxUnavailable();
  await ensureInboxSchema(db);
  if (request.method !== "POST") return json({ error: "method not allowed" }, 405);
  const contentType = (request.headers.get("Content-Type") || "").split(";")[0].trim().toLowerCase();
  if (contentType !== "application/json") return json({ error: "unsupported media type" }, 415);
  if (request.headers.get("Content-Encoding")) return json({ error: "compressed body not allowed" }, 415);
  const length = Number(request.headers.get("Content-Length") || "0");
  if (length > 65_536) return json({ error: "payload too large" }, 413);
  const bodyBytes = new Uint8Array(await request.arrayBuffer());
  if (bodyBytes.byteLength > 65_536) return json({ error: "payload too large" }, 413);
  const verified = await verifySignedRequest(request, env, bodyBytes, "/api/agent-inbox/v1/events");
  if (!verified.ok) return json({ error: verified.code, code: verified.code }, verified.status);
  await rememberPublicOrigin(env, request.url);
  let payload: any;
  try {
    payload = JSON.parse(new TextDecoder().decode(bodyBytes));
  } catch {
    return json({ error: "invalid json" }, 400);
  }
  if (!payload || typeof payload !== "object" || payload.v !== 1) return json({ error: "unsupported version", code: "invalid_version" }, 422);
  if (payload.sourceId !== verified.source.source_id || Number(payload.generation) !== Number(verified.source.generation)) {
    return json({ error: "source generation mismatch", code: "generation_mismatch" }, 409);
  }
  const events = payload.events;
  if (!Array.isArray(events) || events.length < 1 || events.length > 50) return json({ error: "events must contain 1-50 items" }, 400);
  let lastSeq = Number(verified.source.last_seq || 0);
  const sourceId = String(verified.source.source_id);
  const generation = Number(verified.source.generation);
  let processed = 0;
  for (const event of events) {
    if (!event || typeof event !== "object") return json({ error: "invalid event" }, 422);
    const seq = Number(event.seq);
    if (!Number.isInteger(seq) || seq < 1) return json({ error: "invalid seq" }, 422);
    const eventHash = await hashText(canonical(event));
    if (seq <= lastSeq) {
      const old = await db
        .prepare("SELECT id,hash FROM events WHERE source_id=? AND generation=? AND seq=?")
        .bind(sourceId, generation, seq)
        .first<any>();
      if (old && old.id === String(event.id || "") && old.hash === eventHash) continue;
      if (old && old.hash === eventHash) continue;
      return json({ error: "conflicting replay", code: "conflict", ackThrough: lastSeq, expectedNext: lastSeq + 1 }, 409);
    }
    if (seq !== lastSeq + 1) {
      return json(
        { error: "sequence gap", code: "seq_gap", ackThrough: lastSeq, expectedNext: lastSeq + 1 },
        409,
      );
    }
    const result = await applyIngestEvent(env, sourceId, generation, event, eventHash, lastSeq);
    if (!result.ok) {
      return json(
        { error: result.error || "event rejected", code: result.code || "event_rejected", ackThrough: lastSeq, expectedNext: lastSeq + 1 },
        result.status || 422,
      );
    }
    lastSeq = seq;
    processed += 1;
  }
  await db
    .prepare("UPDATE sources SET last_contact=?, updated_at=?, last_error='' WHERE source_id=?")
    .bind(nowMs(), nowMs(), sourceId)
    .run();
  const dispatch = dispatchDue(env).then(() => scheduleNextAlarm(env)).catch(() => {});
  if (ctx?.waitUntil) ctx.waitUntil(dispatch); else await dispatch;
  notifyClients(env).catch(() => {});
  return json({ ok: true, ackThrough: lastSeq, expectedNext: lastSeq + 1, processed });
}

async function applyIngestEvent(
  env: Env,
  sourceId: string,
  generation: number,
  event: any,
  eventHash: string,
  previousSeq: number,
): Promise<{ ok: boolean; status?: number; error?: string; code?: string }> {
  const db = dbOf(env)!;
  const now = nowMs();
  const eventId = safeText(event.id, 200);
  const kind = safeText(event.kind, 40);
  const provider = safeText(event.provider || "opencode", 40);
  const sessionId = safeText(event.sessionId || "", 200);
  const eventOwner = safeText(event.owner_user_id ?? event.ownerUserId ?? event.owner ?? "", 120);
  const runId = safeText(event.runId || "", 200);
  const at = safeInt(event.at, now);
  if (!eventId || !EVENT_KINDS.has(kind) || !SOURCE_PROVIDERS.has(provider)) {
    return { ok: false, status: 422, code: "invalid_event", error: "invalid event fields" };
  }
  if (kind !== "heartbeat" && !sessionId) return { ok: false, status: 422, code: "invalid_event", error: "sessionId required" };
  const safeEvent = {
    v: 1,
    id: eventId,
    provider,
    sessionId,
    runId,
    projectRef: safeText(event.projectRef, 120),
    locationRef: safeText(event.locationRef, 120),
    kind,
    at,
    startedAt: safeInt(event.startedAt, at),
    title: safeText(event.title, 200),
    reason: event.reason == null ? null : safeText(event.reason, 500),
    requestId: event.requestId == null ? null : safeText(event.requestId, 200),
    parentId: event.parentId == null ? null : safeText(event.parentId, 200),
    silent: Boolean(event.silent),
    owner_user_id: eventOwner,
  };
  [eventId, provider, sessionId, runId, kind, at, safeEvent.projectRef, safeEvent.locationRef, safeEvent.title, safeEvent.reason, safeEvent.requestId, safeEvent.parentId]
    .map((v) => (typeof v === "string" ? v.length : 0));
  if (kind === "heartbeat") {
    // Heartbeat advances the source cursor without creating a task.
    const source = await db.prepare("SELECT last_seq FROM sources WHERE source_id=?").bind(sourceId).first<any>();
    if (!source || Number(source.last_seq) !== previousSeq) {
      return { ok: false, status: 409, code: "seq_gap", error: "source cursor changed" };
    }
    await db.batch([
      db.prepare("INSERT INTO events(id,source_id,generation,seq,task_id,run_id,kind,occurred_at,safe_json,hash,received_at) VALUES(?,?,?,?,NULL,?,?,?,?,?,?)")
        .bind(eventId, sourceId, generation, previousSeq + 1, runId, kind, at, JSON.stringify(safeEvent), eventHash, now),
      db.prepare("UPDATE sources SET last_seq=?, last_contact=?, updated_at=? WHERE source_id=? AND last_seq=? AND generation=?")
        .bind(previousSeq + 1, now, now, sourceId, previousSeq, generation),
    ]);
    return { ok: true };
  }

  // Find the server that owns this source for stable server_id in tasks.
  const sourceRow = await db.prepare("SELECT server_id,last_seq FROM sources WHERE source_id=?").bind(sourceId).first<any>();
  if (!sourceRow) return { ok: false, status: 401, code: "unknown_key", error: "source disappeared" };
  if (Number(sourceRow.last_seq) !== previousSeq) return { ok: false, status: 409, code: "seq_gap", error: "source cursor changed" };
  const serverId = String(sourceRow.server_id);
  const existing = await db
    .prepare("SELECT * FROM tasks WHERE server_id=? AND provider=? AND session_id=?")
    .bind(serverId, provider, sessionId)
    .first<any>();
  const isMulti = multiUserEnabled(env);
  let ownerUserId = isMulti ? String(existing?.owner_user_id || '') : '';
  const quarantine = async (reason: string) => {
    const minimal = { v: 1, id: eventId, provider, sessionId, kind, at, quarantined: true, reason };
    await db.batch([
      db.prepare("INSERT INTO events(id,source_id,generation,seq,task_id,run_id,kind,occurred_at,safe_json,hash,received_at,owner_user_id) VALUES(?,?,?,?,NULL,?,?,?,?,?,?,?)")
        .bind(eventId, sourceId, generation, previousSeq + 1, runId, kind, at, JSON.stringify(minimal), eventHash, now, ownerUserId),
      db.prepare("UPDATE sources SET last_seq=?, last_contact=?, updated_at=?, last_error=? WHERE source_id=? AND last_seq=? AND generation=?")
        .bind(previousSeq + 1, now, now, reason, sourceId, previousSeq, generation),
      db.prepare("INSERT OR IGNORE INTO unassigned_events(source_id,generation,seq,event_id,session_id,kind,reason,safe_json,received_at) VALUES(?,?,?,?,?,?,?,?,?)")
        .bind(sourceId, generation, previousSeq + 1, eventId, sessionId, kind, reason, JSON.stringify({ sessionId, kind }), now),
    ]);
    return { ok: true };
  };
  if (isMulti) {
    if (existing) {
      if (ownerUserId && eventOwner && ownerUserId !== eventOwner) return quarantine('owner_conflict');
      if (!ownerUserId && eventOwner) ownerUserId = eventOwner;
      if (!ownerUserId) return quarantine('unknown_owner');
    } else {
      if (!eventOwner) return quarantine('unknown_owner');
      ownerUserId = eventOwner;
      if (env.DB) {
        try {
          const known = await env.DB.prepare("SELECT id FROM users WHERE id=? AND status='active'").bind(ownerUserId).first<any>();
          if (!known) return quarantine('invalid_owner');
        } catch { /* registry table may not be present in synthetic fixtures */ }
      }
    }
  }
  const taskId = existing?.id || uid("task", 18);
  const timestamp = at || now;
  if (kind === "online") {
    // A service recovery event closes the offline attention without creating a
    // new user-facing prompt for an arbitrary session.
  }
  const runIdFinal = runId || existing?.run_id || `run_${taskId.slice(-8)}`;
  const attention = ATTENTION_KINDS.has(kind) && !safeEvent.silent;
  const prevAttention = Number(existing?.attention_rev || 0);
  const prevDone = Number(existing?.done_rev || 0);
  const sameRequest = safeEvent.requestId && existing?.last_request_id === safeEvent.requestId;
  const isNewAttention =
    attention &&
    (!existing ||
      prevAttention <= prevDone ||
      existing.state !== kind ||
      String(existing.run_id || "") !== runIdFinal ||
      (safeEvent.requestId && !sameRequest));
  const attentionRev = isNewAttention ? prevAttention + 1 : prevAttention;
  const state = STATES.has(kind) ? kind : existing?.state || "running";
  const revision = Number(existing?.revision || 0) + 1;
  const clearSnooze = ["running", "retrying"].includes(kind) || isNewAttention;
  const snoozeUntil = clearSnooze ? null : existing?.snooze_until ?? null;
  const startedAt = safeInt(event.startedAt, existing?.started_at || timestamp);
  const title = safeEvent.title || existing?.title || "";
  const values = {
    owner_user_id: ownerUserId,
    project_ref: safeEvent.projectRef || existing?.project_ref || "",
    location_ref: safeEvent.locationRef || existing?.location_ref || "",
    title,
    state,
    run_id: runIdFinal,
    revision,
    attention_rev: attentionRev,
    seen_rev: Number(existing?.seen_rev || 0),
    done_rev: Number(existing?.done_rev || 0),
    pinned: Number(existing?.pinned || 0),
    snooze_until: snoozeUntil,
    snoozed_at: clearSnooze ? null : existing?.snoozed_at ?? null,
    muted: Number(existing?.muted || 0),
    parent_task_id: safeEvent.parentId || existing?.parent_task_id || null,
    started_at: startedAt,
    changed_at: Math.max(timestamp, Number(existing?.changed_at || 0) > 0 ? Math.min(timestamp, now + 1000) : timestamp),
    last_progress_at: kind === "running" || kind === "retrying" ? timestamp : existing?.last_progress_at ?? timestamp,
    reason_code: kind,
    reason: safeEvent.reason || "",
    last_request_id: safeEvent.requestId || existing?.last_request_id || "",
    updated_at: now,
  };
  if (kind === "online" && existing) {
    // Recovery closes the service-offline attention without creating a new task.
    values.done_rev = Math.max(Number(values.done_rev || 0), Number(values.attention_rev || 0));
    values.snooze_until = null;
  }
  const statements: D1PreparedStatement[] = [];
  statements.push(
    db.prepare(
      `INSERT INTO events(id,source_id,generation,seq,task_id,run_id,kind,occurred_at,safe_json,hash,received_at,owner_user_id)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).bind(eventId, sourceId, generation, previousSeq + 1, taskId, runIdFinal, kind, timestamp, JSON.stringify(safeEvent), eventHash, now, ownerUserId),
    db.prepare("UPDATE sources SET last_seq=?, last_contact=?, updated_at=?, last_error='' WHERE source_id=? AND last_seq=? AND generation=?")
      .bind(previousSeq + 1, now, now, sourceId, previousSeq, generation),
  );
  if (!existing) {
    statements.push(
      db.prepare(
        `INSERT INTO tasks(id,server_id,owner_user_id,provider,session_id,project_ref,location_ref,title,state,run_id,
          revision,attention_rev,seen_rev,done_rev,pinned,snooze_until,snoozed_at,muted,parent_task_id,
          started_at,changed_at,last_progress_at,reason_code,reason,last_request_id,created_at,updated_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ).bind(
        taskId, serverId, values.owner_user_id, provider, sessionId, values.project_ref, values.location_ref, values.title, values.state, values.run_id,
        values.revision, values.attention_rev, values.seen_rev, values.done_rev, values.pinned, values.snooze_until, values.snoozed_at,
        values.muted, values.parent_task_id, values.started_at, values.changed_at, values.last_progress_at, values.reason_code,
        values.reason, values.last_request_id, now, now,
      ),
    );
  } else {
    statements.push(
      db.prepare(
        `UPDATE tasks SET owner_user_id=?, project_ref=?, location_ref=?, title=?, state=?, run_id=?, revision=?, attention_rev=?,
          seen_rev=?, done_rev=?, pinned=?, snooze_until=?, snoozed_at=?, muted=?, parent_task_id=?,
          started_at=?, changed_at=?, last_progress_at=?, reason_code=?, reason=?, last_request_id=?, updated_at=?
         WHERE id=? AND revision=?`,
      ).bind(
        values.owner_user_id, values.project_ref, values.location_ref, values.title, values.state, values.run_id, values.revision, values.attention_rev,
        values.seen_rev, values.done_rev, values.pinned, values.snooze_until, values.snoozed_at, values.muted, values.parent_task_id,
        values.started_at, values.changed_at, values.last_progress_at, values.reason_code, values.reason, values.last_request_id,
        now, taskId, Number(existing.revision || 1),
      ),
    );
  }
  statements.push(
    db.prepare(
      `INSERT INTO task_runs(task_id,run_id,owner_user_id,provider,state,started_at,changed_at,reason_code,reason)
       VALUES(?,?,?,?,?,?,?,?,?)
       ON CONFLICT(task_id,run_id) DO UPDATE SET state=excluded.state, changed_at=excluded.changed_at,
         reason_code=excluded.reason_code, reason=excluded.reason`,
    ).bind(taskId, runIdFinal, values.owner_user_id, provider, state, startedAt, timestamp, kind, values.reason),
    db.prepare(
      "INSERT INTO task_changes(task_id,server_id,owner_user_id,kind,revision,attention_rev,at) VALUES(?,?,?,?,?,?,?)",
    ).bind(taskId, serverId, values.owner_user_id, isNewAttention ? "attention" : "state", revision, attentionRev, now),
    // A newer result supersedes pending follow-up notices for the previous attention.
    ...(isNewAttention
      ? [db.prepare("UPDATE deliveries SET state='cancelled', updated_at=? WHERE task_id=? AND attention_rev<? AND state IN ('queued','sending')").bind(now, taskId, attentionRev)]
      : []),
  );
  if (isNewAttention) {
    statements.push(...(await buildDeliveryStatements(env, {
      id: taskId,
      server_id: serverId,
      owner_user_id: values.owner_user_id,
      provider,
      session_id: sessionId,
      project_ref: values.project_ref,
      title: values.title,
      state,
      run_id: runIdFinal,
      attention_rev: attentionRev,
      done_rev: values.done_rev,
      seen_rev: values.seen_rev,
      muted: values.muted,
      started_at: startedAt,
      changed_at: timestamp,
      reason: values.reason,
    }, kind, now)));
  }
  try {
    await db.batch(statements);
  } catch (error) {
    const msg = String(error);
    if (msg.includes("seq_gap")) return { ok: false, status: 409, code: "seq_gap", error: "sequence gap" };
    return { ok: false, status: 500, code: "ingest_failed", error: "storage error" };
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Presence ingest (panel bridge and Fleet devices)
// ---------------------------------------------------------------------------
export async function handlePresenceIngest(request: Request, env: Env): Promise<Response> {
  const db = dbOf(env);
  if (!db) return inboxUnavailable();
  await ensureInboxSchema(db);
  if (request.method !== "POST") return json({ error: "method not allowed" }, 405);
  const bodyBytes = new Uint8Array(await request.arrayBuffer());
  if (bodyBytes.byteLength > 8192) return json({ error: "payload too large" }, 413);
  const verified = await verifySignedRequest(request, env, bodyBytes, "/api/agent-inbox/v1/presence");
  if (!verified.ok) return json({ error: verified.code, code: verified.code }, verified.status);
  let body: any;
  try {
    body = JSON.parse(new TextDecoder().decode(bodyBytes));
  } catch {
    return json({ error: "invalid json" }, 400);
  }
  if (!body || body.v !== 1 || body.sourceId !== verified.source.source_id || Number(body.generation) !== Number(verified.source.generation)) {
    return json({ error: "source mismatch" }, 409);
  }
  const now = nowMs();
  const clientId = safeText(body.clientId, 128);
  if (!clientId) return json({ error: "clientId required" }, 422);
  const visible = Boolean(body.visible);
  const focused = Boolean(body.focused);
  const lastInteraction = safeInt(body.lastInteractionAt, 0);
  const active = visible && focused && lastInteraction > 0 && now - lastInteraction <= 120_000;
  const sessionId = safeText(body.sessionId, 200);
  let owner = safeText(body.owner_user_id || '', 120);
  if (!owner && sessionId) {
    const row = await db.prepare("SELECT owner_user_id FROM tasks WHERE server_id=? AND session_id=?").bind(verified.source.server_id, sessionId).first<{ owner_user_id: string }>();
    owner = String(row?.owner_user_id || '');
  }
  await db
    .prepare(
      `INSERT INTO presence(presence_id,owner_user_id,task_id,client_id,device_id,visible,focused,visible_until,active_until,last_interaction_at,updated_at)
       VALUES(?,?,?,?,NULL,?,?,?,?,?,?)
       ON CONFLICT(presence_id,task_id) DO UPDATE SET owner_user_id=excluded.owner_user_id, client_id=excluded.client_id, visible=excluded.visible,
         focused=excluded.focused, visible_until=excluded.visible_until, active_until=excluded.active_until,
         last_interaction_at=excluded.last_interaction_at, updated_at=excluded.updated_at`,
    )
    .bind(
      (owner ? owner + ':' : '') + "panel:" + clientId, owner, sessionId, clientId, visible ? 1 : 0, focused ? 1 : 0,
      visible ? now + 45_000 : 0, active ? now + 120_000 : 0, lastInteraction, now,
    )
    .run();
  await db.prepare("UPDATE sources SET last_contact=?, updated_at=? WHERE source_id=?")
    .bind(now, now, verified.source.source_id).run();
  return json({ ok: true });
}

async function inboxDiagnosticsData(env: Env, serverId?: string) {
  const db = dbOf(env);
  if (!db) return null;
  const channels = await readChannels(env);
  const prefRow = await db
    .prepare("SELECT settings_json FROM preferences WHERE scope='global' AND scope_id='' AND channel='global'")
    .first<{ settings_json: string }>();
  let preferences: Record<string, unknown> = {};
  try { preferences = JSON.parse(prefRow?.settings_json || "{}"); } catch { /* ignore */ }
  const recentSql = `SELECT d.id,d.task_id,d.channel,d.purpose,d.state,d.due_at,d.sent_at,d.attempts,d.last_error_code,d.created_at,d.updated_at,
      t.title,t.state AS task_state,t.seen_rev,t.attention_rev,t.done_rev,t.server_id
    FROM deliveries d LEFT JOIN tasks t ON t.id=d.task_id`;
  const summarySql = `SELECT d.channel,d.purpose,d.state,COUNT(*) AS n
    FROM deliveries d LEFT JOIN tasks t ON t.id=d.task_id`;
  const recent = serverId
    ? await db.prepare(`${recentSql} WHERE t.server_id=? ORDER BY d.id DESC LIMIT 50`).bind(serverId).all<any>()
    : await db.prepare(`${recentSql} ORDER BY d.id DESC LIMIT 100`).all<any>();
  const summary = serverId
    ? await db.prepare(`${summarySql} WHERE t.server_id=? GROUP BY d.channel,d.purpose,d.state`).bind(serverId).all<any>()
    : await db.prepare(`${summarySql} GROUP BY d.channel,d.purpose,d.state`).all<any>();
  const source = serverId
    ? await db.prepare("SELECT server_id,source_id,generation,last_seq,last_contact,last_error,enabled,paused FROM sources WHERE server_id=?").bind(serverId).first<any>()
    : null;
  let alarm: unknown = null;
  if (env.INBOX_SCHEDULER) {
    try {
      const stub = env.INBOX_SCHEDULER.get(env.INBOX_SCHEDULER.idFromName("inbox-v1"));
      const res = await stub.fetch("https://inbox.internal/alarm-status", { method: "GET" });
      if (res.ok) alarm = await res.json();
    } catch { /* diagnostics are best-effort */ }
  }
  const audit = await db
    .prepare("SELECT ts,action,target,detail FROM audit WHERE action LIKE 'inbox.%' ORDER BY ts DESC LIMIT 12")
    .all<any>();
  return {
    ok: true,
    serverTime: nowMs(),
    serverId: serverId || null,
    source: source || null,
    alarm,
    channels: {
      telegram: {
        enabled: Boolean(channels.telegram?.enabled),
        chat_id_set: Boolean(channels.telegram?.chat_id),
        bot_token_set: Boolean(channels.telegram?.bot_token),
      },
      ntfy: {
        enabled: Boolean(channels.ntfy?.enabled),
        url: String(channels.ntfy?.url || "https://ntfy.sh"),
        topic_set: Boolean(channels.ntfy?.topic),
        token_set: Boolean(channels.ntfy?.token),
      },
    },
    preferences,
    summary: summary.results || [],
    recent: (recent.results || []).map((row: any) => ({ ...row, title: safeText(row.title, 120) })),
    audit: audit.results || [],
  };
}

export async function handleInboxDiagnostics(request: Request, env: Env): Promise<Response> {
  const db = dbOf(env);
  if (!db) return inboxUnavailable();
  await ensureInboxSchema(db);
  if (request.method !== "POST") return json({ error: "method not allowed" }, 405);
  const bodyBytes = new Uint8Array(await request.arrayBuffer());
  if (bodyBytes.byteLength > 8192) return json({ error: "payload too large" }, 413);
  const verified = await verifySignedRequest(request, env, bodyBytes, "/api/agent-inbox/v1/diagnostics");
  if (!verified.ok) return json({ error: verified.code, code: verified.code }, verified.status);
  const data = await inboxDiagnosticsData(env, verified.source.server_id);
  return data ? json(data) : inboxUnavailable();
}

export async function inboxDiagnostics(env: Env, url: URL): Promise<Response> {
  const serverId = url.searchParams.get("serverId") || "";
  const data = await inboxDiagnosticsData(env, serverId || undefined);
  return data ? json(data) : inboxUnavailable();
}

// ---------------------------------------------------------------------------
// Tasks projection helpers / API
// ---------------------------------------------------------------------------
async function countsFor(db: D1Database, now: number, ownerId?: string): Promise<Record<string, number>> {
  const ownerClause = ownerId !== undefined ? ' WHERE owner_user_id=?' : '';
  const binds = ownerId !== undefined ? [now, now, now, ownerId] : [now, now, now];
  const row = await db
    .prepare(
      `SELECT
        SUM(CASE WHEN attention_rev>done_rev AND (snooze_until IS NULL OR snooze_until<=?) THEN 1 ELSE 0 END) AS open,
        SUM(CASE WHEN attention_rev>seen_rev THEN 1 ELSE 0 END) AS unread,
        SUM(CASE WHEN attention_rev>done_rev AND (snooze_until IS NULL OR snooze_until<=?) THEN 1 ELSE 0 END) AS pending,
        SUM(CASE WHEN attention_rev>done_rev AND snooze_until>? THEN 1 ELSE 0 END) AS snoozed,
        SUM(CASE WHEN attention_rev>0 AND done_rev>=attention_rev THEN 1 ELSE 0 END) AS done,
        SUM(CASE WHEN state IN ('running','retrying') THEN 1 ELSE 0 END) AS running
       FROM tasks${ownerClause}`,
    )
    .bind(...binds)
    .first<Record<string, number>>();
  return {
    open: Number(row?.open || 0),
    unread: Number(row?.unread || 0),
    pending: Number(row?.pending || 0),
    snoozed: Number(row?.snoozed || 0),
    done: Number(row?.done || 0),
    running: Number(row?.running || 0),
  };
}

function publicTask(row: any, now = nowMs()) {
  if (!row) return null;
  const attention = Number(row.attention_rev || 0);
  const done = Number(row.done_rev || 0);
  const seen = Number(row.seen_rev || 0);
  const snoozed = Boolean(row.snooze_until && Number(row.snooze_until) > now && attention > done);
  const isOpen = attention > done && !snoozed;
  const isDone = attention > 0 && done >= attention;
  return {
    id: row.id,
    serverId: row.server_id,
    provider: row.provider,
    sessionId: row.session_id,
    projectRef: row.project_ref || "",
    locationRef: row.location_ref || "",
    title: row.title || "",
    state: row.state,
    runId: row.run_id || "",
    revision: Number(row.revision || 1),
    attentionRev: attention,
    seenRev: seen,
    doneRev: done,
    pinned: Boolean(row.pinned),
    muted: Boolean(row.muted),
    snoozeUntil: row.snooze_until || null,
    snoozedAt: row.snoozed_at || null,
    startedAt: row.started_at || null,
    changedAt: row.changed_at || null,
    lastProgressAt: row.last_progress_at || null,
    updatedAt: row.updated_at || null,
    reasonCode: row.reason_code || "",
    reason: row.reason || "",
    unread: attention > seen,
    open: isOpen,
    done: isDone,
    snoozed,
    canOpen: row.state !== "running" || attention > 0,
  };
}

function encodeCursor(row: any): string {
  return b64url(new TextEncoder().encode(JSON.stringify([Number(row.pinned || 0), Number(row.changed_at || 0), String(row.id || "")])));
}
function decodeCursor(value: string): [number, number, string] | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(unb64url(value)));
    if (Array.isArray(parsed) && parsed.length === 3) return [Number(parsed[0]), Number(parsed[1]), String(parsed[2])];
  } catch { /* ignore */ }
  return null;
}

function taskFilterClause(url: URL, now: number, ownerId?: string): { where: string[]; params: unknown[] } {
  const view = url.searchParams.get("view") || "open";
  const state = url.searchParams.get("state") || "";
  const server = url.searchParams.get("server") || "";
  const project = url.searchParams.get("project") || "";
  const q = (url.searchParams.get("q") || "").trim();
  const where: string[] = [];
  const params: unknown[] = [];
  if (ownerId !== undefined) { where.push("owner_user_id=?"); params.push(ownerId); }
  if (view === "open") {
    where.push("attention_rev>done_rev AND (snooze_until IS NULL OR snooze_until<=?)");
    params.push(now);
  } else if (view === "unread") {
    where.push("attention_rev>seen_rev");
  } else if (view === "snoozed") {
    where.push("attention_rev>done_rev AND snooze_until>?");
    params.push(now);
  } else if (view === "done") {
    where.push("attention_rev>0 AND done_rev>=attention_rev");
  } else if (view === "running") {
    where.push("state IN ('running','retrying')");
  }
  if (state) {
    where.push("state=?");
    params.push(state);
  }
  if (server) {
    where.push("server_id=?");
    params.push(server);
  }
  if (project) {
    where.push("project_ref=?");
    params.push(project);
  }
  if (q) {
    where.push("(title LIKE ? ESCAPE '\\' OR session_id LIKE ? ESCAPE '\\')");
    const escaped = q.replace(/[\\%_]/g, (ch) => "\\" + ch);
    params.push(`%${escaped}%`, `%${escaped}%`);
  }
  return { where, params };
}

export async function listTasks(env: Env, url: URL, actor?: Actor | null): Promise<Response> {
  const db = dbOf(env);
  if (!db) return inboxUnavailable();
  const now = nowMs();
  const server = url.searchParams.get("server") || "";
  const limit = Math.max(1, Math.min(100, safeInt(url.searchParams.get("limit"), 50)));
  const ownerId = actor && multiUserEnabled(env) ? actor.userId : undefined;
  const { where, params } = taskFilterClause(url, now, ownerId);
  const compact = url.searchParams.get("compact") === "1";
  const cursor = compact ? null : decodeCursor(url.searchParams.get("cursor") || "");
  if (cursor) {
    where.push("(pinned<? OR (pinned=? AND (changed_at<? OR (changed_at=? AND id<?))))");
    params.push(cursor[0], cursor[0], cursor[1], cursor[1], cursor[2]);
  }
  const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const compactRank = `CASE
    WHEN pinned=1 THEN 0
    WHEN state='permission' OR state='question' THEN 1
    WHEN attention_rev>seen_rev THEN 2
    WHEN state='ready' THEN 3
    WHEN state='running' OR state='retrying' THEN 4
    ELSE 5 END`;
  const order = compact
    ? `${compactRank} ASC, changed_at DESC, id DESC`
    : "pinned DESC, changed_at DESC, id DESC";
  const queryLimit = compact ? 2 : limit + 1;
  const { results } = await db
    .prepare(
      `SELECT * FROM tasks ${clause} ORDER BY ${order} LIMIT ?`,
    )
    .bind(...params, queryLimit)
    .all<any>();
  const rows = results || [];
  const hasMore = compact ? false : rows.length > limit;
  const page = compact ? rows : rows.slice(0, limit);
  const latest = await db.prepare("SELECT COALESCE(MAX(seq),0) AS c FROM task_changes").first<{ c: number }>();
  const changeCursor = Number(latest?.c || 0);
  const projectOwnerClause = ownerId !== undefined ? " AND owner_user_id=?" : "";
  const projectBinds = ownerId !== undefined ? [server, server, ownerId] : [server, server];
  const projectRows = await db.prepare(`SELECT DISTINCT project_ref FROM tasks WHERE project_ref<>'' AND (?='' OR server_id=?)${projectOwnerClause} ORDER BY project_ref LIMIT 200`).bind(...projectBinds).all<{ project_ref: string }>();
  return json({
    items: page.map((r) => publicTask(r, now)),
    counts: await countsFor(db, now, ownerId),
    nextCursor: hasMore ? encodeCursor(page[page.length - 1]) : null,
    changeCursor,
    compact,
    projects: (projectRows.results || []).map(r => r.project_ref),
    serverTime: now,
  });
}

export async function changes(env: Env, url: URL, actor?: Actor | null): Promise<Response> {
  const db = dbOf(env);
  if (!db) return inboxUnavailable();
  const ownerId = actor && multiUserEnabled(env) ? actor.userId : undefined;
  const scope = ownerId !== undefined ? " WHERE owner_user_id=?" : "";
  const after = safeInt(url.searchParams.get("after"), 0);
  const maxRow = await db.prepare(`SELECT COALESCE(MAX(seq),0) AS c FROM task_changes${scope}`).bind(...(ownerId !== undefined ? [ownerId] : [])).first<{ c: number }>();
  const maxSeq = Number(maxRow?.c || 0);
  if (after > maxSeq) {
    return json({ reset: true, cursor: maxSeq, changed: [], counts: await countsFor(db, nowMs(), ownerId), serverTime: nowMs() });
  }
  const { results } = await db
    .prepare(
      `SELECT tc.seq AS change_seq, t.* FROM task_changes tc JOIN tasks t ON t.id=tc.task_id
       WHERE tc.seq>?${ownerId !== undefined ? " AND t.owner_user_id=?" : ""} ORDER BY tc.seq ASC LIMIT 500`,
    )
    .bind(...(ownerId !== undefined ? [after, ownerId] : [after]))
    .all<any>();
  const rows = results || [];
  const cursor = rows.length ? Number(rows[rows.length - 1].change_seq) : after;
  const latestByTask = new Map<string, any>();
  for (const row of rows) {
    latestByTask.delete(String(row.id));
    latestByTask.set(String(row.id), row);
  }
  const changed = [...latestByTask.values()]
    .sort((a, b) => Number(a.change_seq) - Number(b.change_seq))
    .map((r) => ({ ...publicTask(r), changeSeq: Number(r.change_seq) }));
  return json({ reset: false, cursor, changed, counts: await countsFor(db, nowMs(), ownerId), serverTime: nowMs() });
}

async function taskRow(db: D1Database, id: string): Promise<any | null> {
  return db.prepare("SELECT * FROM tasks WHERE id=?").bind(id).first<any>();
}

export async function getTask(env: Env, id: string, url: URL, actor?: Actor | null): Promise<Response> {
  const db = dbOf(env);
  if (!db) return inboxUnavailable();
  const row = await taskRow(db, id);
  if (!row) return json({ error: "not found" }, 404);
  if (actor && multiUserEnabled(env) && String(row.owner_user_id || '') !== actor.userId) return json({ error: "not found" }, 404);
  const limit = Math.max(1, Math.min(100, safeInt(url.searchParams.get("limit"), 50)));
  const offset = Math.max(0, safeInt(url.searchParams.get("offset"), 0));
  const runs = await db
    .prepare("SELECT run_id,provider,state,started_at,changed_at,reason_code,reason FROM task_runs WHERE task_id=? ORDER BY changed_at DESC LIMIT ? OFFSET ?")
    .bind(id, limit, offset)
    .all<any>();
  const events = await db
    .prepare("SELECT kind,occurred_at,run_id FROM events WHERE task_id=? ORDER BY occurred_at DESC, received_at DESC LIMIT ?")
    .bind(id, limit)
    .all<any>();
  return json({ task: publicTask(row), runs: runs.results || [], events: events.results || [], serverTime: nowMs() });
}

async function readIdempotency(db: D1Database, key: string): Promise<Response | null> {
  if (!key) return null;
  const row = await db.prepare("SELECT response_json FROM idempotency WHERE key=?").bind(key).first<any>();
  if (!row) return null;
  return json(JSON.parse(row.response_json));
}
async function saveIdempotency(db: D1Database, key: string, body: unknown, now: number): Promise<void> {
  if (!key) return;
  await db.prepare("INSERT OR IGNORE INTO idempotency(key,response_json,created_at) VALUES(?,?,?)")
    .bind(key, JSON.stringify(body), now).run();
}

const BULK_ACTIONS = new Set(["read", "done", "reopen", "unread"]);

export async function bulkTaskAction(env: Env, request: Request, url: URL, actor?: Actor | null): Promise<Response> {
  const db = dbOf(env);
  if (!db) return inboxUnavailable();
  if (!sameOriginRequest(request)) return json({ error: "cross-origin request rejected" }, 403);
  const data = (await request.json().catch(() => ({}))) as Record<string, any>;
  const action = String(data.action || "");
  if (!BULK_ACTIONS.has(action)) return json({ error: "unknown bulk action" }, 400);
  const ownerId = actor && multiUserEnabled(env) ? actor.userId : undefined;
  const requestId = typeof data.requestId === "string" ? data.requestId.slice(0, 200) : "";
  const idemKey = requestId ? `bulk:${ownerId || ""}:${action}:${requestId}` : "";
  if (idemKey) {
    const replay = await readIdempotency(db, idemKey);
    if (replay) return replay;
  }
  const now = nowMs();
  const filters = data.filters && typeof data.filters === "object" ? data.filters : data;
  const filterUrl = new URL("https://fleet.internal/api/fleet/inbox/tasks");
  for (const key of ["view", "state", "server", "project", "q"]) {
    const value = filters?.[key];
    if (typeof value === "string" && value.trim()) filterUrl.searchParams.set(key, value.trim());
  }
  if (!filterUrl.searchParams.has("view")) filterUrl.searchParams.set("view", "all");
  const { where, params } = taskFilterClause(filterUrl, now, ownerId);
  const extra: string[] = [];
  if (action === "read") extra.push("attention_rev>seen_rev");
  else if (action === "done") extra.push("attention_rev>done_rev");
  else if (action === "reopen") extra.push("attention_rev>0 AND done_rev>=attention_rev");
  else extra.push("attention_rev>0 AND seen_rev>0");
  const rows = (await db
    .prepare(
      `SELECT id,server_id,owner_user_id,attention_rev,seen_rev,done_rev,revision
       FROM tasks WHERE ${[...where, ...extra].join(" AND ")}
       ORDER BY changed_at DESC, id DESC LIMIT 500`,
    )
    .bind(...params)
    .all<any>()).results || [];
  let affected = 0;
  for (let offset = 0; offset < rows.length; offset += 40) {
    const chunk = rows.slice(offset, offset + 40);
    const statements: D1PreparedStatement[] = [];
    const updateIndexes: number[] = [];
    for (const row of chunk) {
      const attention = Number(row.attention_rev || 0);
      const seen = Number(row.seen_rev || 0);
      const done = Number(row.done_rev || 0);
      const revision = Number(row.revision || 1);
      const nextRevision = revision + 1;
      let updateSql = "";
      let binds: unknown[] = [];
      if (action === "read") {
        updateSql = "UPDATE tasks SET seen_rev=?, updated_at=?, revision=? WHERE id=? AND revision=? AND attention_rev>seen_rev";
        binds = [Math.max(seen, attention), now, nextRevision, row.id, revision];
      } else if (action === "done") {
        updateSql = "UPDATE tasks SET seen_rev=?, done_rev=?, snooze_until=NULL, snoozed_at=NULL, updated_at=?, revision=? WHERE id=? AND revision=? AND attention_rev>done_rev";
        binds = [Math.max(seen, attention), Math.max(done, attention), now, nextRevision, row.id, revision];
      } else if (action === "reopen") {
        updateSql = "UPDATE tasks SET done_rev=0, updated_at=?, revision=? WHERE id=? AND revision=? AND done_rev>=attention_rev AND attention_rev>0";
        binds = [now, nextRevision, row.id, revision];
      } else {
        updateSql = "UPDATE tasks SET seen_rev=0, updated_at=?, revision=? WHERE id=? AND revision=? AND seen_rev>0";
        binds = [now, nextRevision, row.id, revision];
      }
      updateIndexes.push(statements.length);
      statements.push(db.prepare(updateSql).bind(...binds));
      statements.push(
        db.prepare("INSERT INTO task_changes(task_id,server_id,owner_user_id,kind,revision,attention_rev,at) VALUES(?,?,?,?,?,?,?)")
          .bind(row.id, row.server_id, String(row.owner_user_id || ""), `bulk:${action}`, nextRevision, attention, now),
      );
      if (action === "read") {
        statements.push(
          db.prepare("UPDATE deliveries SET state='cancelled', updated_at=? WHERE task_id=? AND state='queued' AND purpose IN ('notify','fallback') AND attention_rev<=?")
            .bind(now, row.id, attention),
        );
      } else if (action === "done") {
        statements.push(
          db.prepare("UPDATE deliveries SET state='cancelled', updated_at=? WHERE task_id=? AND state IN ('queued','sending') AND purpose NOT LIKE 'snooze:%'")
            .bind(now, row.id),
        );
      }
    }
    const results = await db.batch(statements);
    for (const index of updateIndexes) {
      if (Number(results?.[index]?.meta?.changes || 0) > 0) affected += 1;
    }
  }
  if (affected > 0) {
    await db.prepare("INSERT INTO audit(ts,actor,action,target,detail) VALUES(?,?,?,?,?)")
      .bind(now, actor?.userId || "fleet", `inbox.bulk_${action}`, "", JSON.stringify({ affected, view: filterUrl.searchParams.get("view") || "all" }))
      .run();
  }
  const body = { ok: true, action, affected, counts: await countsFor(db, now, ownerId), serverTime: now };
  if (idemKey) await saveIdempotency(db, idemKey, body, now);
  if (affected > 0) {
    notifyClients(env).catch(() => {});
    scheduleNextAlarm(env).catch(() => {});
  }
  return json(body);
}

export async function taskAction(env: Env, id: string, request: Request, actor?: Actor | null): Promise<Response> {
  const db = dbOf(env);
  if (!db) return inboxUnavailable();
  if (!sameOriginRequest(request)) return json({ error: "cross-origin request rejected" }, 403);
  const data = (await request.json().catch(() => ({}))) as Record<string, any>;
  const action = String(data.action || "");
  const allowed = new Set(["read", "unread", "done", "reopen", "pin", "unpin", "snooze", "unsnooze", "mute", "unmute"]);
  if (!allowed.has(action)) return json({ error: "unknown action" }, 400);
  const requestId = typeof data.requestId === "string" ? data.requestId.slice(0, 200) : "";
  const ownerId = actor && multiUserEnabled(env) ? actor.userId : undefined;
  const idemKey = requestId ? `action:${ownerId || ''}:${id}:${requestId}` : "";
  if (idemKey) {
    const replay = await readIdempotency(db, idemKey);
    if (replay) return replay;
  }
  const row = await taskRow(db, id);
  if (!row) return json({ error: "not found" }, 404);
  if (ownerId !== undefined && String(row.owner_user_id || '') !== ownerId) return json({ error: "not found" }, 404);
  const now = nowMs();
  const expectedAttention = data.expectedAttentionRev === undefined ? null : Number(data.expectedAttentionRev);
  const expectedRevision = data.expectedRevision === undefined ? null : Number(data.expectedRevision);
  if (expectedAttention !== null && expectedAttention !== Number(row.attention_rev)) {
    return json({ error: "task changed", code: "conflict", task: publicTask(row, now) }, 409);
  }
  if (expectedRevision !== null && expectedRevision !== Number(row.revision)) {
    return json({ error: "task changed", code: "conflict", task: publicTask(row, now) }, 409);
  }
  const attentionRev = Number(row.attention_rev || 0);
  const seenRev = Number(row.seen_rev || 0);
  const doneRev = Number(row.done_rev || 0);
  const set: Record<string, unknown> = { updated_at: now, changed_at: now };
  const extraStatements: D1PreparedStatement[] = [];
  if (action === "read") {
    const target = expectedAttention !== null ? Math.min(expectedAttention, attentionRev) : attentionRev;
    set.seen_rev = Math.max(seenRev, target);
    extraStatements.push(
      db.prepare("UPDATE deliveries SET state='cancelled', updated_at=? WHERE task_id=? AND state='queued' AND purpose IN ('notify','fallback') AND attention_rev<=?")
        .bind(now, id, target),
    );
  } else if (action === "unread") {
    set.seen_rev = 0;
  } else if (action === "done") {
    const target = expectedAttention !== null ? expectedAttention : attentionRev;
    if (target <= 0) return json({ error: "an active task without attention cannot be marked done", code: "not_attention" }, 409);
    if (doneRev >= target) {
      set.seen_rev = Math.max(seenRev, target);
      set.done_rev = Math.max(doneRev, target);
    } else {
      set.seen_rev = Math.max(seenRev, target);
      set.done_rev = Math.max(doneRev, target);
    }
    set.snooze_until = null;
    set.snoozed_at = null;
    extraStatements.push(
      db.prepare("UPDATE deliveries SET state='cancelled', updated_at=? WHERE task_id=? AND state IN ('queued','sending') AND purpose NOT LIKE 'snooze:%'").bind(now, id),
    );
  } else if (action === "reopen") {
    set.done_rev = 0;
  } else if (action === "pin") {
    set.pinned = 1;
  } else if (action === "unpin") {
    set.pinned = 0;
  } else if (action === "mute") {
    set.muted = 1;
    extraStatements.push(db.prepare("UPDATE deliveries SET state='cancelled', updated_at=? WHERE task_id=? AND state IN ('queued','sending')").bind(now, id));
  } else if (action === "unmute") {
    set.muted = 0;
  } else if (action === "unsnooze") {
    set.snooze_until = null;
    set.snoozed_at = null;
    extraStatements.push(db.prepare("UPDATE deliveries SET state='cancelled', updated_at=? WHERE task_id=? AND state IN ('queued','sending') AND purpose LIKE 'snooze:%'").bind(now, id));
  } else if (action === "snooze") {
    const until = safeInt(data.until, 0);
    if (until <= now || until > now + 366 * 86400_000) return json({ error: "snooze time must be in the future" }, 400);
    if (attentionRev <= doneRev) return json({ error: "task is already done", code: "already_done" }, 409);
    set.snooze_until = until;
    set.snoozed_at = now;
    extraStatements.push(
      db.prepare("UPDATE deliveries SET state='cancelled', updated_at=? WHERE task_id=? AND state IN ('queued','sending') AND purpose NOT LIKE 'reminder:%'").bind(now, id),
      ...(await buildDeliveryStatements(env, {
        id, server_id: row.server_id, owner_user_id: String(row.owner_user_id || ''), provider: row.provider, session_id: row.session_id,
        project_ref: row.project_ref, title: row.title, state: row.state, run_id: row.run_id,
        attention_rev: attentionRev, done_rev: doneRev, seen_rev: seenRev, muted: Number(row.muted || 0),
        started_at: row.started_at, changed_at: now, reason: row.reason,
      }, row.state, now, { purpose: `snooze:${until}`, dueAt: until })),
    );
  }
  const nextRevision = Number(row.revision || 1) + 1;
  const fields = Object.keys(set);
  const sql = `UPDATE tasks SET ${fields.map((k) => `${k}=?`).join(", ")}, revision=? WHERE id=? AND revision=?`;
  const result = await db
    .prepare(sql)
    .bind(...fields.map((k) => set[k]), nextRevision, id, Number(row.revision || 1))
    .run();
  if (!result.meta.changes) {
    const fresh = await taskRow(db, id);
    return json({ error: "task changed", code: "conflict", task: publicTask(fresh, now) }, 409);
  }
  const statements = [
    db.prepare("INSERT INTO task_changes(task_id,server_id,owner_user_id,kind,revision,attention_rev,at) VALUES(?,?,?,?,?,?,?)")
      .bind(id, row.server_id, String(row.owner_user_id || ''), `action:${action}`, nextRevision, attentionRev, now),
    db.prepare("INSERT INTO audit(ts,actor,action,target,detail) VALUES(?,?,?,?,?)")
      .bind(now, actor?.userId || "fleet", `inbox.${action}`, id, JSON.stringify({ attentionRev })),
    ...extraStatements,
  ];
  await db.batch(statements);
  const fresh = await taskRow(db, id);
  const body = { ok: true, task: publicTask(fresh, now), counts: await countsFor(db, now, ownerId), serverTime: now };
  await saveIdempotency(db, idemKey, body, now);
  if (action === "done" || action === "snooze" || action === "unsnooze") {
    dispatchDue(env).then(() => scheduleNextAlarm(env)).catch(() => {});
    notifyClients(env).catch(() => {});
  }
  return json(body);
}

export async function taskOpen(
  env: Env,
  id: string,
  request: Request,
  proxy: (server: StoredServer, path: string, method: string, body: unknown, env: Env) => Promise<Response>,
  actor?: Actor | null,
): Promise<Response> {
  const db = dbOf(env);
  if (!db) return inboxUnavailable();
  if (!sameOriginRequest(request)) return json({ error: "cross-origin request rejected" }, 403);
  const data = (await request.json().catch(() => ({}))) as Record<string, any>;
  const row = await taskRow(db, id);
  if (!row) return json({ error: "not found" }, 404);
  if (actor && multiUserEnabled(env) && String(row.owner_user_id || '') !== actor.userId) return json({ error: "not found" }, 404);
  const servers = await readServers(env.KV, env);
  const server = servers.find((s) => s.id === row.server_id);
  if (!server) return json({ error: "server is no longer registered", code: "server_missing" }, 409);
  if (server.paused) return json({ error: "server is paused", code: "server_paused" }, 409);
  const expectedAttention = data.expectedAttentionRev === undefined ? null : Number(data.expectedAttentionRev);
  if (expectedAttention !== null && expectedAttention > Number(row.attention_rev || 0)) {
    return json({ error: "invalid attention revision", code: "conflict" }, 409);
  }
  let res: Response;
  let payload: Record<string, any> = {};
  if (actor && multiUserEnabled(env)) {
    const launch = await createLaunchGrant(env, actor, server.id, row.project_ref || row.location_ref || row.session_id, row.session_id);
    if (!launch) return json({ error: "Launch storage unavailable", code: "auth_unavailable" }, 503);
    try {
      res = await proxy(server, "/api/fleet/scoped-launch/issue", "POST", {
        grant_id: launch.id, user_id: actor.userId, project_id: row.project_ref || row.location_ref || "",
        session_id: row.session_id, expires_at: launch.expiresAt,
      }, env);
    } catch {
      return json({ ok: false, error: "server is unreachable", code: "server_unreachable" }, 502);
    }
    payload = (await res.json().catch(() => ({}))) as Record<string, any>;
    if (!res.ok || typeof payload.launch_path !== "string") {
      await recordAudit(env, actor.userId, "inbox.open", { serverId: server.id, projectId: row.project_ref, ocSessionId: row.session_id, result: "failed", detailCode: "scoped_launch_failed" });
      if (res.status === 404 || res.status === 409) return json({ ok: false, error: "This panel does not support scoped Fleet launches", code: "scoped_launch_unsupported" }, 409);
      return json({ ok: false, error: payload.error || "Could not open scoped session", code: payload.code || "launch_failed" }, res.status >= 500 ? 502 : res.status as any);
    }
    await recordAudit(env, actor.userId, "inbox.open", { serverId: server.id, projectId: row.project_ref, ocSessionId: row.session_id, result: "ok" });
  } else {
    try {
      res = await proxy(server, "/api/agent-inbox/open", "POST", {
        provider: row.provider,
        sessionId: row.session_id,
        projectRef: row.project_ref,
        locationRef: row.location_ref,
      }, env);
    } catch {
      return json({ ok: false, error: "server is unreachable", code: "server_unreachable" }, 502);
    }
    payload = (await res.json().catch(() => ({}))) as Record<string, any>;
    if (!res.ok) {
      if (res.status === 401 || payload.code === "unauthorized" || payload.code === "totp_required") {
        return json({ ok: false, error: "sign in to this server again", code: "server_auth_required", serverId: server.id }, 401);
      }
      return json(payload, res.status as any);
    }
  }
  const panelBase = String(payload.public_base || server.url).replace(/\/$/, "");
  const path = actor && multiUserEnabled(env) ? String(payload.launch_path || "") : (payload.launch_path || payload.opencode_path || "");
  const url = path.startsWith("http") ? path : panelBase + path;
  // A successful explicit handoff marks only the attention revision the user clicked.
  const targetSeen = expectedAttention !== null ? Math.min(expectedAttention, Number(row.attention_rev || 0)) : Number(row.attention_rev || 0);
  if (targetSeen > Number(row.seen_rev || 0)) {
    const now = nowMs();
    await db.prepare("UPDATE tasks SET seen_rev=?, updated_at=? WHERE id=?").bind(targetSeen, now, id).run();
    await db.prepare("UPDATE deliveries SET state='cancelled', updated_at=? WHERE task_id=? AND state='queued' AND purpose IN ('notify','fallback') AND attention_rev<=?")
      .bind(now, id, targetSeen).run();
    await db.prepare("INSERT INTO task_changes(task_id,server_id,owner_user_id,kind,revision,attention_rev,at) VALUES(?,?,?,?,?,?,?)")
      .bind(id, row.server_id, String(row.owner_user_id || ''), "seen:open", row.revision, row.attention_rev, now).run();
    notifyClients(env).catch(() => {});
  }
  if (actor && multiUserEnabled(env)) {
    try { const { touchRecentProjectForUser } = await import("./identity"); await touchRecentProjectForUser(env, actor.userId, String(row.server_id), String(row.project_ref || row.session_id), nowMs()); } catch { /* optional recent hint */ }
  }
  return json({
    ok: true,
    url,
    panelUrl: panelBase + "/",
    serverId: server.id,
    serverName: server.name,
    launchPath: payload.launch_path || null,
    opencodePath: payload.opencode_path || null,
  });
}

// ---------------------------------------------------------------------------
// Presence / preferences / devices / push / sources
// ---------------------------------------------------------------------------
export async function savePresence(env: Env, request: Request, device: DeviceContext | null, actor?: Actor | null): Promise<Response> {
  const db = dbOf(env);
  if (!db) return inboxUnavailable();
  const data = (await request.json().catch(() => ({}))) as Record<string, any>;
  const now = nowMs();
  const visible = Boolean(data.visible);
  const focused = Boolean(data.focused);
  const last = safeInt(data.lastInteractionAt, now);
  const active = visible && focused && now - last <= 120_000;
  const ownerId = actor && multiUserEnabled(env) ? actor.userId : '';
  const presenceId = ownerId ? `${ownerId}:${device?.deviceId || "browser"}` : (device?.deviceId || "browser");
  const taskId = safeText(data.taskId, 200);
  if (taskId && multiUserEnabled(env)) {
    const row = await taskRow(db, taskId);
    if (!row || String(row.owner_user_id || '') !== actor?.userId) return json({ error: "not found" }, 404);
  }
  await db
    .prepare(
      `INSERT INTO presence(presence_id,owner_user_id,task_id,client_id,device_id,visible,focused,visible_until,active_until,last_interaction_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(presence_id,task_id) DO UPDATE SET visible=excluded.visible, focused=excluded.focused,
         visible_until=excluded.visible_until, active_until=excluded.active_until,
         last_interaction_at=excluded.last_interaction_at, updated_at=excluded.updated_at`,
    )
    .bind(presenceId, ownerId, taskId, "", device?.deviceId || null, visible ? 1 : 0, focused ? 1 : 0,
      visible ? now + 45_000 : 0, active ? now + 120_000 : 0, last, now)
    .run();
  return json({ ok: true });
}

const PREF_SCOPES = new Set(["global", "server", "provider", "project", "session", "device"]);
export async function preferences(env: Env, request: Request, url: URL, actor?: Actor | null): Promise<Response> {
  const db = dbOf(env);
  if (!db) return inboxUnavailable();
  const ownerId = actor && multiUserEnabled(env) ? actor.userId : '';
  if (request.method === "GET") {
    const scope = url.searchParams.get("scope") || "";
    const scopeId = url.searchParams.get("scopeId") || "";
    let rows;
    if (scope) {
      rows = (await db.prepare("SELECT * FROM preferences WHERE owner_user_id=? AND scope=? AND scope_id=?").bind(ownerId, scope, scopeId).all<any>()).results;
    } else {
      rows = (await db.prepare("SELECT * FROM preferences WHERE owner_user_id=? ORDER BY scope,scope_id,channel").bind(ownerId).all<any>()).results;
    }
    return json({
      preferences: (rows || []).map((r) => ({
        scope: r.scope, scopeId: r.scope_id, channel: r.channel,
        settings: JSON.parse(r.settings_json || "{}"), revision: Number(r.revision || 1), updatedAt: r.updated_at,
      })),
    });
  }
  if (request.method !== "PUT" && request.method !== "POST") return json({ error: "method not allowed" }, 405);
  if (!sameOriginRequest(request)) return json({ error: "cross-origin request rejected" }, 403);
  const data = (await request.json().catch(() => ({}))) as Record<string, any>;
  const scope = String(data.scope || "global");
  const scopeId = safeText(data.scopeId, 240);
  const channel = safeText(data.channel || "global", 40);
  if (!PREF_SCOPES.has(scope)) return json({ error: "invalid scope" }, 400);
  if (!data.settings || typeof data.settings !== "object" || Array.isArray(data.settings)) return json({ error: "settings object required" }, 400);
  const now = nowMs();
  const existing = await db.prepare("SELECT * FROM preferences WHERE owner_user_id=? AND scope=? AND scope_id=? AND channel=?")
    .bind(ownerId, scope, scopeId, channel).first<any>();
  if (data.revision !== undefined && existing && Number(data.revision) !== Number(existing.revision)) {
    return json({ error: "preferences changed", code: "conflict" }, 409);
  }
  const current = existing ? JSON.parse(existing.settings_json || "{}") : {};
  const merged = mergeSettings(current, data.settings);
  const revision = existing ? Number(existing.revision || 1) + 1 : 1;
  await db
    .prepare(
      `INSERT INTO preferences(owner_user_id,scope,scope_id,channel,settings_json,revision,updated_at) VALUES(?,?,?,?,?,?,?)
       ON CONFLICT(owner_user_id,scope,scope_id,channel) DO UPDATE SET settings_json=excluded.settings_json,
         revision=excluded.revision, updated_at=excluded.updated_at`,
    )
    .bind(ownerId, scope, scopeId, channel, JSON.stringify(merged), revision, now)
    .run();
  return json({ ok: true, preference: { scope, scopeId, channel, settings: merged, revision, updatedAt: now } });
}

export async function devicesApi(env: Env, request: Request, url: URL, actor?: Actor | null): Promise<Response> {
  const db = dbOf(env);
  if (!db) return inboxUnavailable();
  const owner = actor && multiUserEnabled(env) ? actor.userId : undefined;
  if (url.pathname === "/api/fleet/inbox/devices" && request.method === "GET") {
    return json({ devices: await listDevices(env, owner), vapid: rawVapid(env) });
  }
  const match = url.pathname.match(/^\/api\/fleet\/inbox\/devices\/([^/]+)\/revoke$/);
  if (match && request.method === "POST") {
    if (!sameOriginRequest(request)) return json({ error: "cross-origin request rejected" }, 403);
    const ok = await revokeDevice(env, decodeURIComponent(match[1]), owner);
    if (ok) {
      await db.prepare("INSERT INTO audit(ts,actor,action,target,detail) VALUES(?,?,?,?,?)")
        .bind(nowMs(), actor?.userId || "fleet", "inbox.device_revoke", match[1], "").run();
    }
    return json({ ok }, ok ? 200 : 404);
  }
  return json({ error: "not found" }, 404);
}

function rawVapid(env: Env): Record<string, unknown> {
  try {
    return { publicKey: vaultPublicKey(env), kid: env.VAPID_KID || "1", configured: vaultConfigured(env) };
  } catch {
    return { publicKey: null, kid: env.VAPID_KID || "1", configured: false };
  }
}

export async function pushApi(env: Env, request: Request, url: URL, device: DeviceContext | null, actor?: Actor | null): Promise<Response> {
  const db = dbOf(env);
  if (!db) return inboxUnavailable();
  if (url.pathname === "/api/fleet/inbox/push/vapid-public-key" && request.method === "GET") {
    if (!vaultConfigured(env)) return json({ error: "Web Push is not configured", code: "vapid_not_configured" }, 503);
    return json({ publicKey: vaultPublicKey(env), kid: env.VAPID_KID || "1" });
  }
  if (url.pathname === "/api/fleet/inbox/push/subscribe" && request.method === "POST") {
    if (!sameOriginRequest(request)) return json({ error: "cross-origin request rejected" }, 403);
    if (!device) return json({ error: "enable remembered device sign-in before enabling push", code: "device_required" }, 409);
    if (actor && multiUserEnabled(env) && device.ownerUserId !== actor.userId) return json({ error: "device belongs to another account", code: "device_mismatch" }, 403);
    const data = (await request.json().catch(() => ({}))) as Record<string, any>;
    const sub = data.subscription;
    if (!sub || typeof sub.endpoint !== "string" || !sub.keys || typeof sub.keys.p256dh !== "string" || typeof sub.keys.auth !== "string") {
      return json({ error: "invalid subscription" }, 400);
    }
    let endpoint: URL;
    try {
      endpoint = validatePushEndpoint(sub.endpoint);
    } catch (e) {
      return json({ error: String(e) }, 400);
    }
    if (!env.FLEET_ENC_KEY) return json({ error: "FLEET_ENC_KEY is required for push storage", code: "encryption_key_required" }, 503);
    const now = nowMs();
    const record: PushSubscriptionRecord = { endpoint: endpoint.href, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } };
    const cipher = await protectSecret(JSON.stringify(record), env);
    const endpointHash = await sha256Hex(endpoint.href);
    const count = await db.prepare("SELECT COUNT(*) AS n FROM subscriptions WHERE device_id=? AND disabled_at IS NULL AND endpoint_hash<>?")
      .bind(device.deviceId, endpointHash).first<{ n: number }>();
    if (Number(count?.n || 0) >= 10) return json({ error: "too many subscriptions for this device" }, 400);
    const owner = actor && multiUserEnabled(env) ? actor.userId : (device.ownerUserId || '');
    await db
      .prepare(
        `INSERT INTO subscriptions(endpoint_hash,owner_user_id,device_id,ciphertext,vapid_kid,created_at,updated_at,disabled_at,last_error)
         VALUES(?,?,?,?,?,?,?,NULL,'')
         ON CONFLICT(endpoint_hash) DO UPDATE SET owner_user_id=excluded.owner_user_id, device_id=excluded.device_id, ciphertext=excluded.ciphertext,
           vapid_kid=excluded.vapid_kid, updated_at=excluded.updated_at, disabled_at=NULL, last_error=''`,
      )
      .bind(endpointHash, owner, device.deviceId, cipher, env.VAPID_KID || "1", now, now)
      .run();
    return json({ ok: true, endpointHash });
  }
  if (url.pathname === "/api/fleet/inbox/push/unsubscribe" && request.method === "POST") {
    if (!device) return json({ error: "device required" }, 409);
    if (actor && multiUserEnabled(env) && device.ownerUserId !== actor.userId) return json({ error: "device belongs to another account", code: "device_mismatch" }, 403);
    const data = (await request.json().catch(() => ({}))) as { endpoint?: string };
    if (typeof data.endpoint === "string" && data.endpoint) {
      const hash = await sha256Hex(data.endpoint);
      await db.prepare("UPDATE subscriptions SET disabled_at=?, last_error='unsubscribed' WHERE endpoint_hash=? AND device_id=?")
        .bind(nowMs(), hash, device.deviceId).run();
    }
    return json({ ok: true });
  }
  if (url.pathname === "/api/fleet/inbox/push/test" && request.method === "POST") {
    if (!device) return json({ error: "device required" }, 409);
    if (actor && multiUserEnabled(env) && device.ownerUserId !== actor.userId) return json({ error: "device belongs to another account", code: "device_mismatch" }, 403);
    const payload = {
      title: "Welcome to AgentControl Fleet",
      body: "Push notifications are enabled. You can now receive Agent Inbox notifications on this device.",
      tag: "agentcontrol-welcome",
      taskId: null,
      rev: 0,
      intent: "test",
    };
    const result = await sendPushToDevice(env, device.deviceId, payload, "normal");
    return json({ ok: result.ok, result }, result.ok ? 200 : 502);
  }
  return json({ error: "not found" }, 404);
}

async function sendPushToDevice(
  env: Env,
  deviceId: string,
  payload: Record<string, unknown>,
  urgency: "very-low" | "low" | "normal" | "high" = "normal",
  ttl = 300,
): Promise<{ ok: boolean; status: string; sent: number; gone: number; retryable: boolean; detail?: string }> {
  const db = dbOf(env);
  if (!db) return { ok: false, status: "no_db", sent: 0, gone: 0, retryable: true };
  if (!vaultConfigured(env)) return { ok: false, status: "vapid_not_configured", sent: 0, gone: 0, retryable: false };
  const { results } = await db
    .prepare("SELECT endpoint_hash,ciphertext FROM subscriptions WHERE device_id=? AND disabled_at IS NULL LIMIT 20")
    .bind(deviceId)
    .all<any>();
  if (!results?.length) return { ok: false, status: "no_subscription", sent: 0, gone: 0, retryable: false };
  let sent = 0, gone = 0, retryable = false, lastStatus = "delivered", lastDetail = "";
  for (const row of results) {
    let record: PushSubscriptionRecord;
    try {
      record = JSON.parse(await revealSecret(row.ciphertext, env));
    } catch (error) {
      retryable = true;
      lastStatus = "credential_error";
      lastDetail = error instanceof Error ? error.message : String(error);
      continue;
    }
    let res: any;
    try {
      res = await sendWebPush(record, payload, env, { urgency, ttl });
    } catch (e) {
      if (e instanceof PushConfigError) return { ok: false, status: e.message, sent: 0, gone: 0, retryable: false };
      res = { ok: false, status: 0, gone: false, retryable: true, code: "network", detail: e instanceof Error ? `${e.name}: ${e.message}` : String(e) };
    }
    if (res.ok) {
      sent += 1;
      await db.prepare("UPDATE subscriptions SET last_ok=?, last_error='' WHERE endpoint_hash=?").bind(nowMs(), row.endpoint_hash).run();
    } else {
      lastStatus = res.code;
      if (res.detail) lastDetail = String(res.detail).slice(0, 300);
      if (res.gone) {
        gone += 1;
        await db.prepare("UPDATE subscriptions SET disabled_at=?, last_error=? WHERE endpoint_hash=?")
          .bind(nowMs(), res.code, row.endpoint_hash).run();
      }
      if (res.retryable) retryable = true;
      else if (!res.gone) await db.prepare("UPDATE subscriptions SET last_error=? WHERE endpoint_hash=?").bind(res.code, row.endpoint_hash).run();
    }
  }
  return { ok: sent > 0, status: sent > 0 ? "delivered" : lastStatus, sent, gone, retryable, detail: lastDetail || undefined };
}

async function readChannels(env: Env, owner = ''): Promise<Record<string, any>> {
  const db = dbOf(env);
  if (!db) return {};
  const key = owner ? `channels:${owner}` : 'channels';
  const row = await db.prepare("SELECT value FROM meta WHERE key=?").bind(key).first<{ value: string }>();
  if (!row?.value) return {};
  try {
    const plain = row.value.startsWith("enc:") ? await revealSecret(row.value, env) : row.value;
    return JSON.parse(plain);
  } catch {
    return {};
  }
}
async function writeChannels(env: Env, channels: Record<string, any>, owner = ''): Promise<void> {
  const db = dbOf(env)!;
  const raw = JSON.stringify(channels);
  const value = env.FLEET_ENC_KEY ? await protectSecret(raw, env) : raw;
  const key = owner ? `channels:${owner}` : 'channels';
  await db.prepare("INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
    .bind(key, value).run();
}

export async function channelsApi(env: Env, request: Request, url: URL, actor?: Actor | null): Promise<Response> {
  const db = dbOf(env);
  if (!db) return inboxUnavailable();
  const owner = actor && multiUserEnabled(env) ? actor.userId : '';
  if (url.pathname === "/api/fleet/inbox/channels" && request.method === "GET") {
    const c = await readChannels(env, owner);
    return json({
      channels: {
        push: rawVapid(env),
        telegram: { enabled: Boolean(c.telegram?.enabled), chat_id: c.telegram?.chat_id || "", bot_token_set: Boolean(c.telegram?.bot_token) },
        ntfy: { enabled: Boolean(c.ntfy?.enabled), url: c.ntfy?.url || "https://ntfy.sh", topic: c.ntfy?.topic || "", token_set: Boolean(c.ntfy?.token) },
      },
    });
  }
  if ((url.pathname === "/api/fleet/inbox/channels" && request.method === "PUT") || (url.pathname === "/api/fleet/inbox/channels/test" && request.method === "POST")) {
    if (!sameOriginRequest(request)) return json({ error: "cross-origin request rejected" }, 403);
    if (url.pathname.endsWith("/test")) {
      const body = (await request.json().catch(() => ({}))) as Record<string, any>;
      const channel = String(body.channel || "");
      const c = await readChannels(env, owner);
      const task = { id: "test", title: "AgentControl Fleet test", provider: "system", server_id: "fleet", state: "ready", reason: "" };
      const text = { title: "AgentControl Fleet test", body: "Test notification — Inbox is ready." };
      const result = await sendChannel(env, c, channel, text, task, 0);
      return json({ ok: result.ok, result }, result.ok ? 200 : 502);
    }
    const data = (await request.json().catch(() => ({}))) as Record<string, any>;
    const current = await readChannels(env, owner);
    const next = { ...current };
    for (const name of ["telegram", "ntfy"]) {
      if (!data[name] || typeof data[name] !== "object") continue;
      const prev = current[name] || {};
      const incoming = data[name];
      next[name] = {
        ...prev,
        ...incoming,
        bot_token: incoming.bot_token || prev.bot_token || "",
        token: incoming.token || prev.token || "",
      };
      if (incoming.clear_bot_token) next[name].bot_token = "";
      if (incoming.clear_token) next[name].token = "";
    }
    if (next.ntfy?.enabled) {
      if (!/^https:\/\//.test(String(next.ntfy.url || ""))) return json({ error: "ntfy URL must be HTTPS" }, 400);
      if (!next.ntfy.topic) return json({ error: "ntfy topic required" }, 400);
    }
    await writeChannels(env, next, owner);
    return channelsApi(env, new Request(url.href), url, actor);
  }
  return json({ error: "not found" }, 404);
}

export async function sourcesApi(
  env: Env,
  request: Request,
  url: URL,
  proxy: (server: StoredServer, path: string, method: string, body: unknown, env: Env) => Promise<Response>,
): Promise<Response> {
  const db = dbOf(env);
  if (!db) return inboxUnavailable();
  const servers = await readServers(env.KV, env);
  const serverMap = new Map(servers.map((s) => [s.id, s]));
  if (url.pathname === "/api/fleet/inbox/sources" && request.method === "GET") {
    const { results } = await db.prepare("SELECT * FROM sources ORDER BY server_id").all<any>();
    return json({
      sources: (results || []).map((r) => ({
        serverId: r.server_id,
        serverName: serverMap.get(r.server_id)?.name || r.server_id,
        serverPresent: serverMap.has(r.server_id),
        sourceId: r.source_id,
        generation: r.generation,
        keyId: r.key_id,
        enabled: Boolean(r.enabled),
        paused: Boolean(r.paused),
        lastSeq: r.last_seq,
        lastContact: r.last_contact,
        lastError: r.last_error,
        compat: JSON.parse(r.compat || "{}"),
      })),
    });
  }
  const match = url.pathname.match(/^\/api\/fleet\/inbox\/sources\/([^/]+)\/(pair|test|rotate|revoke|resync|pause)$/);
  if (match && request.method === "POST") {
    if (!sameOriginRequest(request)) return json({ error: "cross-origin request rejected" }, 403);
    const serverId = decodeURIComponent(match[1]);
    const action = match[2];
    const server = serverMap.get(serverId);
    if (!server) return json({ error: "server not found" }, 404);
    if (!env.FLEET_ENC_KEY) return json({ error: "FLEET_ENC_KEY is required for Agent Inbox pairing", code: "encryption_key_required" }, 503);
    if (action === "revoke") {
      await db.prepare("UPDATE sources SET enabled=0, paused=1, last_error='revoked', updated_at=? WHERE server_id=?").bind(nowMs(), serverId).run();
      try { await proxy(server, "/api/agent-inbox/unpair", "POST", {}, env); } catch { /* server may be offline */ }
      await db.prepare("INSERT INTO audit(ts,actor,action,target,detail) VALUES(?,?,?,?,?)").bind(nowMs(), "fleet", "inbox.source_revoke", serverId, "").run();
      return json({ ok: true, revoked: true });
    }
    if (action === "test") {
      const row = await db.prepare("SELECT * FROM sources WHERE server_id=?").bind(serverId).first<any>();
      if (!row) return json({ ok: false, error: "not paired", code: "not_paired" }, 404);
      try {
        const res = await proxy(server, "/api/agent-inbox/capabilities", "GET", undefined, env);
        const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
        return json({ ok: res.ok && Boolean(body.paired), status: res.status, panel: body }, res.ok ? 200 : 502);
      } catch {
        return json({ ok: false, error: "server unreachable", code: "server_unreachable" }, 502);
      }
    }
    if (action === "pause") {
      const data = (await request.json().catch(() => ({}))) as Record<string, any>;
      const current = await db.prepare("SELECT paused FROM sources WHERE server_id=?").bind(serverId).first<any>();
      if (!current) return json({ error: "not paired", code: "not_paired" }, 404);
      const paused = data.paused === undefined ? !Boolean(current.paused) : Boolean(data.paused);
      await db.prepare("UPDATE sources SET paused=?, updated_at=? WHERE server_id=?").bind(paused ? 1 : 0, nowMs(), serverId).run();
      return json({ ok: true, paused });
    }
    let existing = await db.prepare("SELECT * FROM sources WHERE server_id=?").bind(serverId).first<any>();
    let sourceId = existing?.source_id || uid("src", 18);
    let generation = Number(existing?.generation || 1);
    if (action === "resync" || (action === "pair" && !existing)) {
      if (action === "resync") generation += 1;
    } else if (action === "pair" && existing) {
      // Re-pairing an existing server keeps sequence unless it was revoked.
      if (!existing.enabled) generation += 1;
    }
    const keyId = action === "rotate" || action === "pair" || action === "resync" ? uid("key", 12) : existing.key_id;
    const secretBytes = crypto.getRandomValues(new Uint8Array(32));
    const secret = b64url(secretBytes);
    const challenge = b64url(crypto.getRandomValues(new Uint8Array(32)));
    const origin = new URL(request.url).origin;
    const pairBody = { origin, sourceId, keyId, secret, generation, challenge };
    let pairRes: Response;
    try {
      pairRes = await proxy(server, "/api/agent-inbox/pair", "POST", pairBody, env);
    } catch {
      return json({ ok: false, error: "server unreachable", code: "server_unreachable" }, 502);
    }
    const pairPayload = (await pairRes.json().catch(() => ({}))) as Record<string, any>;
    if (!pairRes.ok) {
      const code = pairRes.status === 404 ? "upgrade_required" : (pairPayload.code || "pair_failed");
      return json({ ok: false, error: pairPayload.error || "Could not pair panel", code, status: pairRes.status }, pairRes.status === 404 ? 409 : 502);
    }
    const key = await hmacKey(secret);
    const signatureBytes = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(challenge)));
    const expectedProof = [...signatureBytes].map((b) => b.toString(16).padStart(2, "0")).join("");
    if (!pairPayload.proof || !timingSafeEqual(String(pairPayload.proof), expectedProof)) {
      return json({ ok: false, error: "panel pairing proof did not verify", code: "pairing_proof_invalid" }, 502);
    }
    const encrypted = await protectSecret(secret, env);
    const now = nowMs();
    if (existing) {
      await db.prepare(
        `UPDATE sources SET source_id=?, generation=?, key_id=?, encrypted_key=?, enabled=1, paused=0,
         last_seq=CASE WHEN generation=? THEN last_seq ELSE 0 END, last_error='', updated_at=? WHERE server_id=?`,
      ).bind(sourceId, generation, keyId, encrypted, generation, now, serverId).run();
    } else {
      await db.prepare(
        `INSERT INTO sources(server_id,source_id,generation,key_id,encrypted_key,enabled,paused,last_seq,last_contact,compat,last_error,created_at,updated_at)
         VALUES(?,?,?,?,?,1,0,0,?,?,?,?,?)`,
      ).bind(serverId, sourceId, generation, keyId, encrypted, now, "{}", "", now, now).run();
    }
    await db.prepare("INSERT INTO audit(ts,actor,action,target,detail) VALUES(?,?,?,?,?)")
      .bind(now, "fleet", `inbox.source_${action}`, serverId, JSON.stringify({ sourceId, generation })).run();
    return json({ ok: true, sourceId, generation, keyId });
  }
  return json({ error: "not found" }, 404);
}

// ---------------------------------------------------------------------------
// Smart notification engine + delivery
// ---------------------------------------------------------------------------
interface TaskLike {
  id: string; server_id: string; owner_user_id?: string; provider: string; session_id: string; project_ref: string;
  title: string; state: string; run_id: string; attention_rev: number; done_rev: number; seen_rev: number;
  muted: number; started_at?: number | null; changed_at: number; reason?: string;
}

const DEFAULT_PREFS: Record<string, any> = {
  mode: "smart",
  enabled: true,
  channels: ["push", "telegram", "ntfy"],
  quietHours: { enabled: false, start: "22:00", end: "07:00", timezone: "UTC" },
  minDurationSec: 0,
  events: {},
  delaySeconds: 30,
  groupingSeconds: 10,
  privacy: "chat",
  reminders: { enabled: true, afterMinutes: 120, maxPerDay: 2 },
  sound: true,
};

function mergeSettings(base: Record<string, any>, override: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = { ...base };
  for (const [key, value] of Object.entries(override || {})) {
    if (value && typeof value === "object" && !Array.isArray(value) && base?.[key] && typeof base[key] === "object" && !Array.isArray(base[key])) {
      out[key] = mergeSettings(base[key], value);
    } else if (value !== undefined) {
      out[key] = value;
    }
  }
  return out;
}

async function effectivePrefs(env: Env, task: TaskLike, deviceId?: string): Promise<Record<string, any>> {
  const db = dbOf(env);
  if (!db) return DEFAULT_PREFS;
  const scopes: Array<[string, string]> = [
    ["global", ""],
    ["server", task.server_id],
    ["provider", task.provider],
    ["project", `${task.server_id}:${task.project_ref}`],
    ["session", `${task.server_id}:${task.provider}:${task.session_id}`],
  ];
  if (deviceId) scopes.push(["device", deviceId]);
  let prefs = JSON.parse(JSON.stringify(DEFAULT_PREFS));
  const owner = String(task.owner_user_id || '');
  for (const [scope, scopeId] of scopes) {
    const row = await db.prepare("SELECT settings_json FROM preferences WHERE owner_user_id=? AND scope=? AND scope_id=? AND channel='global'")
      .bind(owner, scope, scopeId).first<{ settings_json: string }>();
    if (row?.settings_json) {
      try { prefs = mergeSettings(prefs, JSON.parse(row.settings_json)); } catch { /* ignore */ }
    }
  }
  return prefs;
}

function formatTaskDuration(task: TaskLike): string {
  const started = Number(task.started_at || 0);
  const changed = Number(task.changed_at || 0);
  if (!started || !changed || changed < started) return "";
  const sec = Math.round((changed - started) / 1000);
  if (sec < 60) return `${Math.max(1, sec)}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ${sec % 60}s`;
  return `${Math.floor(min / 60)}h ${min % 60}m`;
}

function privacyText(task: TaskLike, prefs: Record<string, any>, serverName?: string): { title: string; body: string } {
  // "status" was the old default; treat it as the new informative default so
  // existing saved preferences immediately get server/chat context.
  const privacy = String(prefs.privacy || "chat");
  const statusMap: Record<string, string> = {
    ready: "پاسخ آماده است", failed: "اجرا با خطا مواجه شد", interrupted: "اجرا متوقف شد",
    permission: "نیاز به مجوز شماست", question: "منتظر پاسخ شماست", stalled: "پیشرفتی مشاهده نمی‌شود",
    unknown: "نیاز به بررسی دارد", offline: "سرویس در دسترس نیست", running: "در حال اجرا",
    retrying: "در حال تلاش مجدد", stopped: "متوقف شد", online: "سرویس بازگشت",
  };
  const base = statusMap[task.state] || "به‌روزرسانی جدید";
  if (privacy === "minimal" || privacy === "status_only") {
    return { title: "AgentControl Fleet", body: base };
  }
  const stripOpenCode = (value: unknown) => String(value || "")
    .replace(/\bopencode\b/gi, " ")
    .replace(/\s+/g, " ")
    .replace(/\s+([·—,])/g, " $1")
    .replace(/\s+(در|برای|از|with|in|on|at)\s*$/i, "")
    .trim();
  const server = stripOpenCode(serverName || task.server_id || "Server") || "Server";
  const chat = stripOpenCode(task.title || "") || stripOpenCode(task.session_id) || "Untitled chat";
  const reason = stripOpenCode(task.reason || "").slice(0, 160);
  const duration = formatTaskDuration(task);
  const shortId = task.session_id ? `#${task.session_id.slice(-6)}` : "";
  const statusLine = `${base}${reason ? ` — ${reason}` : ""}${duration ? ` · ${duration}` : ""}`;
  return {
    title: `${chat} · ${server}`,
    body: [statusLine, shortId].filter(Boolean).join("\n"),
  };
}

async function serverNameFor(env: Env, serverId: string): Promise<string> {
  if (!serverId) return "Server";
  try {
    const servers = await readServers(env.KV, env);
    return servers.find((server) => server.id === serverId)?.name || serverId;
  } catch {
    return serverId;
  }
}

async function buildDeliveryStatements(
  env: Env,
  task: TaskLike,
  kind: string,
  now: number,
  opts: { purpose?: string; dueAt?: number } = {},
): Promise<D1PreparedStatement[]> {
  const db = dbOf(env)!;
  if (task.muted) return [];
  if (multiUserEnabled(env) && task.owner_user_id && !(await isOwnerEligible(env, task.owner_user_id, task.server_id, task.project_ref))) return [];
  const prefs = await effectivePrefs(env, task);
  const enabledChannels = new Set(Array.isArray(prefs.channels) ? prefs.channels : ["push", "telegram", "ntfy"]);
  const urgent = URGENT_KINDS.has(kind);
  let pushDevices: Array<{ id: string }> = [];
  const ownerId = String(task.owner_user_id || '');
  if (enabledChannels.has("push")) {
    const { results } = await db
      .prepare("SELECT id FROM devices WHERE revoked_at IS NULL AND (owner_user_id=? OR ?='') ORDER BY created_at LIMIT 100")
      .bind(ownerId, ownerId).all<any>();
    pushDevices = results || [];
  }
  const pushAvailable = enabledChannels.has("push") && vaultConfigured(env) && pushDevices.length > 0;
  // Fleet Web Push is immediate. Telegram/ntfy are fallback channels: for a
  // normal "ready" completion they wait delaySeconds (default 30s) and are
  // cancelled if the user opens/reads/dismisses via Fleet before then.
  const fallbackDelay = !opts.purpose && !urgent && kind === "ready" && pushAvailable
    ? Math.max(0, Math.min(3600, Number(prefs.delaySeconds ?? 30))) * 1000
    : 0;
  const pushDueAt = opts.dueAt ?? now;
  const channelDueAt = opts.dueAt ?? (now + fallbackDelay);
  const channelPurpose = opts.purpose || (fallbackDelay > 0 ? "fallback" : "notify");
  const statements: D1PreparedStatement[] = [];
  // Push targets are per active device; channel targets are global.
  if (enabledChannels.has("push")) {
    for (const device of pushDevices) {
      statements.push(
        db.prepare(
          `INSERT OR IGNORE INTO deliveries(task_id,owner_user_id,attention_rev,target_id,channel,purpose,due_at,state,created_at,updated_at)
           VALUES(?,?,?,?,?,?,?,'queued',?,?)`,
        ).bind(task.id, ownerId, task.attention_rev, device.id, "push", opts.purpose || "notify", pushDueAt, now, now),
      );
    }
  }
  if (enabledChannels.has("telegram")) {
    statements.push(
      db.prepare(
        `INSERT OR IGNORE INTO deliveries(task_id,owner_user_id,attention_rev,target_id,channel,purpose,due_at,state,created_at,updated_at)
         VALUES(?,?,?,?,?,?,?,'queued',?,?)`,
      ).bind(task.id, ownerId, task.attention_rev, "telegram", "telegram", channelPurpose, channelDueAt, now, now),
    );
  }
  if (enabledChannels.has("ntfy")) {
    statements.push(
      db.prepare(
        `INSERT OR IGNORE INTO deliveries(task_id,owner_user_id,attention_rev,target_id,channel,purpose,due_at,state,created_at,updated_at)
         VALUES(?,?,?,?,?,?,?,'queued',?,?)`,
      ).bind(task.id, ownerId, task.attention_rev, "ntfy", "ntfy", channelPurpose, channelDueAt, now, now),
    );
  }
  // Reminder intent (at most one per attention, controlled by preferences).
  if (!opts.purpose && prefs.reminders?.enabled !== false && ATTENTION_KINDS.has(kind)) {
    const after = Math.max(5, Math.min(7 * 24 * 60, Number(prefs.reminders?.afterMinutes ?? 120))) * 60_000;
    for (const target of ["push", "telegram", "ntfy"]) {
      if (!enabledChannels.has(target)) continue;
      const channel = target;
      const targetId = target === "push" ? "reminder" : target;
      // Reminder fanout is expanded at dispatch for push; one durable intent is enough.
      statements.push(
        db.prepare(
          `INSERT OR IGNORE INTO deliveries(task_id,owner_user_id,attention_rev,target_id,channel,purpose,due_at,state,created_at,updated_at)
           VALUES(?,?,?,?,?,?,?,'queued',?,?)`,
        ).bind(task.id, ownerId, task.attention_rev, targetId, channel, "reminder", now + after, now, now),
      );
    }
  }
  return statements;
}

function partsInTimeZone(ts: number, timeZone: string): { hour: number; minute: number; offsetMs: number } {
  try {
    const parts = new Intl.DateTimeFormat("en-US", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date(ts));
    const get = (type: string) => parseFloat(parts.find((p) => p.type === type)?.value || "0");
    const year = get("year"), month = get("month"), day = get("day"), hour = get("hour"), minute = get("minute");
    const asUtc = Date.UTC(year, month - 1, day, hour, minute);
    return { hour, minute, offsetMs: asUtc - ts };
  } catch {
    const d = new Date(ts);
    return { hour: d.getUTCHours(), minute: d.getUTCMinutes(), offsetMs: 0 };
  }
}
function quietEndTimestamp(now: number, timeZone: string, end: string): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec(end || "07:00");
  const endHour = Math.min(23, Math.max(0, Number(m?.[1] || 7)));
  const endMinute = Math.min(59, Math.max(0, Number(m?.[2] || 0)));
  const p = partsInTimeZone(now, timeZone || "UTC");
  const localNow = new Date(now + p.offsetMs);
  let targetLocal = Date.UTC(localNow.getUTCFullYear(), localNow.getUTCMonth(), localNow.getUTCDate(), endHour, endMinute, 0);
  if (targetLocal <= now + p.offsetMs) targetLocal += 86400_000;
  return targetLocal - p.offsetMs;
}
function inQuietHours(now: number, quiet: Record<string, any>): boolean {
  if (!quiet?.enabled) return false;
  const timeZone = String(quiet.timezone || "UTC");
  const p = partsInTimeZone(now, timeZone);
  const currentMinutes = p.hour * 60 + p.minute;
  const parse = (value: string) => {
    const m = /^(\d{1,2}):(\d{2})$/.exec(value || "");
    return Math.min(1439, (Number(m?.[1] || 0) % 24) * 60 + Math.min(59, Number(m?.[2] || 0)));
  };
  const start = parse(String(quiet.start || "22:00"));
  const end = parse(String(quiet.end || "07:00"));
  if (start === end) return false;
  return start < end ? currentMinutes >= start && currentMinutes < end : currentMinutes >= start || currentMinutes < end;
}

function nextRetryDelay(attempts: number, retryAfter?: string | null): number {
  let ms = Math.min(300_000, 1000 * 2 ** Math.min(Math.max(attempts, 0), 8));
  if (retryAfter) {
    const seconds = /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - nowMs();
    if (Number.isFinite(seconds) && seconds > 0) ms = Math.max(ms, seconds);
  }
  return ms + Math.floor(Math.random() * 500);
}

function inboxAuthHeaders(server: StoredServer): Record<string, string> {
  if (server.credential && server.credentialType === "panel-session") {
    return { "X-AgentControl-Session": server.credential };
  }
  if (server.password.startsWith("ac_")) {
    return { "X-AgentControl-Token": server.password };
  }
  if (server.credential && server.credentialType === "token") {
    return { "X-AgentControl-Token": server.credential };
  }
  return { "X-AgentControl-Auth": server.password };
}

async function relayNtfyThroughPanel(
  env: Env,
  serverId: string,
  config: Record<string, any>,
  payload: Record<string, unknown>,
): Promise<{ ok: boolean; retryable: boolean; code: string; status?: number; detail?: string } | null> {
  let servers: StoredServer[];
  try { servers = await readServers(env.KV, env); } catch { return null; }
  const available = servers.filter((server) => !server.paused);
  const server = available.find((candidate) => candidate.id === serverId) || available[0];
  if (!server) return null;
  let unlocked: StoredServer;
  try { unlocked = await unlock(server, env); } catch {
    return { ok: false, retryable: true, code: "relay_auth_error" };
  }
  const base = server.url.replace(/\/$/, "");
  const httpsBase = base.startsWith("http://") ? `https://${base.slice("http://".length)}` : "";
  const body = JSON.stringify({
    url: String(config.url || "https://ntfy.sh").replace(/\/$/, ""),
    topic: String(config.topic || ""),
    token: String(config.token || ""),
    payload,
  });
  const init: RequestInit = {
    method: "POST",
    headers: { ...inboxAuthHeaders(unlocked), "Content-Type": "application/json", Accept: "application/json" },
    body,
    redirect: "manual",
    signal: AbortSignal.timeout(12000),
  };
  let res: Response;
  try {
    res = await fetch(`${base}/api/agent-inbox/relay/ntfy`, init);
    if (httpsBase && [400, 301, 302, 307, 308].includes(res.status)) {
      res = await fetch(`${httpsBase}/api/agent-inbox/relay/ntfy`, init);
    }
  } catch (error) {
    return {
      ok: false, retryable: true, code: "relay_network",
      detail: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
    };
  }
  if (res.status === 404) return null; // older panel: fall back to direct publish
  if (res.status >= 300 && res.status < 400) return { ok: false, retryable: false, code: "redirect", status: res.status };
  if (!res.ok) {
    return {
      ok: false,
      retryable: res.status === 429 || res.status >= 500,
      code: `relay_http_${res.status}`,
      status: res.status,
    };
  }
  const data = (await res.json().catch(() => ({}))) as Record<string, any>;
  if (data.ok === true) return { ok: true, retryable: false, code: "delivered", status: Number(data.status || 200) };
  return {
    ok: false,
    retryable: Boolean(data.retryable),
    code: String(data.code || "relay_failed").slice(0, 120),
    status: Number(data.status || res.status),
    detail: String(data.detail || "").slice(0, 240),
  };
}

async function sendChannel(
  env: Env,
  channels: Record<string, any>,
  channel: string,
  message: { title: string; body: string },
  task: any,
  attentionRev: number,
  options: { urgency?: string; taskId?: string } = {},
): Promise<{ ok: boolean; retryable: boolean; code: string; status?: number; detail?: string }> {
  const db = dbOf(env)!;
  const publicBase = await publicOrigin(env);
  if (channel === "push") {
    throw new Error("push requires a device target");
  }
  if (channel === "telegram") {
    const config = channels.telegram || {};
    if (!config.enabled || !config.bot_token || !config.chat_id) return { ok: false, retryable: false, code: "not_configured" };
    const url = `https://api.telegram.org/bot${config.bot_token}/sendMessage`;
    const text = `${message.title}\n${message.body}`;
    const body: Record<string, any> = { chat_id: config.chat_id, text, disable_web_page_preview: true };
    if (options.taskId) {
      const taskId = options.taskId;
      const origin = publicBase.replace(/\/$/, "");
      const link = (intent: string, action = "", extra = "") =>
        `${origin}/?inboxTask=${encodeURIComponent(taskId)}&rev=${attentionRev}&intent=${intent}${action ? `&action=${action}${extra}` : ""}`;
      body.reply_markup = {
        inline_keyboard: [[
          { text: "Open in Fleet", url: link("open") },
          { text: "Done", url: link("confirm", "done") },
          { text: "Remind 1h", url: link("confirm", "snooze", "&minutes=60") },
        ]],
      };
    }
    let res: Response;
    try {
      res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), redirect: "manual", signal: AbortSignal.timeout(8000) });
    } catch (error) {
      return { ok: false, retryable: true, code: "network", detail: error instanceof Error ? `${error.name}: ${error.message}` : String(error) };
    }
    if (res.status >= 300 && res.status < 400) return { ok: false, retryable: false, code: "redirect", status: res.status };
    if (res.status === 429 || res.status >= 500) return { ok: false, retryable: true, code: `http_${res.status}`, status: res.status };
    if (!res.ok) return { ok: false, retryable: false, code: `http_${res.status}`, status: res.status };
    const parsed = await res.json().catch(() => ({})) as { ok?: boolean };
    return parsed.ok === true ? { ok: true, retryable: false, code: "delivered" } : { ok: false, retryable: false, code: "telegram_rejected" };
  }
  if (channel === "ntfy") {
    const config = channels.ntfy || {};
    if (!config.enabled || !config.topic) return { ok: false, retryable: false, code: "not_configured" };
    const base = String(config.url || "https://ntfy.sh").replace(/\/$/, "");
    if (!/^https:\/\//.test(base)) return { ok: false, retryable: false, code: "invalid_url" };
    const headers: Record<string, string> = { "Content-Type": "application/json; charset=utf-8" };
    if (config.token) headers.Authorization = `Bearer ${config.token}`;
    const payload: Record<string, unknown> = {
      topic: config.topic,
      title: message.title,
      message: message.body,
      priority: options.urgency === "high" ? 5 : 3,
      tags: ["agentcontrol"],
    };
    if (options.taskId) {
      const origin = publicBase.replace(/\/$/, "");
      payload.click = `${origin}/?inboxTask=${encodeURIComponent(options.taskId)}&rev=${attentionRev}&intent=open`;
      payload.actions = [
        { action: "view", label: "Open chat", url: payload.click },
        {
          action: "view", label: "Open Fleet",
          url: `${origin}/?inboxTask=${encodeURIComponent(options.taskId)}&rev=${attentionRev}&intent=inbox`,
        },
      ];
    }
    // ntfy.sh rate-limits the shared Cloudflare Worker egress (HTTP 429).
    // Relay through a paired panel's own IP first, then fall back to direct.
    const relayed = await relayNtfyThroughPanel(env, String(task?.server_id || ""), config, payload);
    if (relayed) return relayed;
    let res: Response;
    try {
      res = await fetch(`${base}/`, {
        method: "POST", headers, body: JSON.stringify(payload), redirect: "manual",
        signal: AbortSignal.timeout(8000),
      });
    } catch (error) {
      return { ok: false, retryable: true, code: "network", detail: error instanceof Error ? `${error.name}: ${error.message}` : String(error) };
    }
    if (res.status >= 300 && res.status < 400) return { ok: false, retryable: false, code: "redirect", status: res.status };
    if (res.status === 429 || res.status >= 500) return { ok: false, retryable: true, code: `http_${res.status}`, status: res.status };
    return res.ok ? { ok: true, retryable: false, code: "delivered" } : { ok: false, retryable: false, code: `http_${res.status}`, status: res.status };
  }
  return { ok: true, retryable: false, code: "noop" };
}

function notificationPayload(task: any, prefs: Record<string, any>, rev: number, origin?: string, serverName?: string) {
  const text = privacyText(task, prefs, serverName);
  const base = (origin || "").replace(/\/$/, "");
  const url = base
    ? `${base}/?inboxTask=${encodeURIComponent(task.id)}&rev=${rev}&intent=open`
    : `/?inboxTask=${encodeURIComponent(task.id)}&rev=${rev}&intent=open`;
  const icon = `${base}/inbox-icon.png?server=${encodeURIComponent(task.server_id || "")}&session=${encodeURIComponent(task.session_id || "")}`;
  const priority = URGENT_KINDS.has(task.state) || task.state === "permission" || task.state === "question";
  return {
    title: text.title,
    body: text.body,
    tag: `task-${task.id}`,
    taskId: task.id,
    rev,
    intent: "open",
    url,
    icon,
    badge: icon,
    serverId: task.server_id,
    serverName: serverName || task.server_id,
    priority: priority ? "high" : "normal",
    sound: prefs.sound !== false,
  };
}

export async function dispatchDue(env: Env, limit = 50): Promise<{ processed: number }> {
  const db = dbOf(env);
  if (!db) return { processed: 0 };
  const now = nowMs();
  await db.prepare("UPDATE deliveries SET state='queued', lease_until=NULL, updated_at=? WHERE state='sending' AND lease_until IS NOT NULL AND lease_until<=?")
    .bind(now, now).run();
  const { results } = await db
    .prepare("SELECT * FROM deliveries WHERE state='queued' AND due_at<=? ORDER BY due_at ASC, id ASC LIMIT ?")
    .bind(now, Math.max(1, Math.min(100, limit)))
    .all<any>();
  const rows = results || [];
  const channels = await readChannels(env);
  void channels;
  const claimed: any[] = [];
  for (const row of rows) {
    const claim = await db
      .prepare("UPDATE deliveries SET state='sending', lease_until=?, attempts=attempts+1, updated_at=? WHERE id=? AND state='queued'")
      .bind(now + 60_000, now, row.id).run();
    if (claim.meta.changes) claimed.push(row);
  }
  // Group normal ready notifications per target/channel within the grouping window.
  const groups = new Map<string, any[]>();
  for (const row of claimed) {
    const key = `${row.owner_user_id || ''}\u0000${row.target_id}\u0000${row.channel}\u0000${row.purpose}`;
    const list = groups.get(key) || [];
    list.push(row);
    groups.set(key, list);
  }
  let processed = 0;
  for (const rowsGroup of groups.values()) {
    // Burst aggregation: several normal "ready" completions for the same
    // target/channel in one dispatch tick become one digest notification.
    if (rowsGroup.length > 1 && rowsGroup.every((r) => r.purpose === "notify" && ["push", "telegram", "ntfy"].includes(r.channel))) {
      const taskRows = await Promise.all(rowsGroup.map((r) => taskRow(db, r.task_id)));
      if (taskRows.every((t) => t && t.state === "ready" && !t.muted)) {
        await deliverDigest(env, rowsGroup, taskRows, channels).catch(async (error) => {
          const detail = `dispatch_error:${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`.slice(0, 120);
          for (const row of rowsGroup) await markDelivery(env, row.id, "queued", detail, now + 60_000);
        });
        processed += rowsGroup.length;
        continue;
      }
    }
    for (const row of rowsGroup) {
      processed += 1;
      await deliverOne(env, row, channels).catch(async (error) => {
        const detail = `dispatch_error:${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`.slice(0, 120);
        await markDelivery(env, row.id, "queued", detail, now + 60_000);
      });
    }
  }
  await scheduleNextAlarm(env);
  if (processed > 0) {
    try { await db.prepare("INSERT INTO audit(ts,actor,action,target,detail) VALUES(?,?,?,?,?)")
      .bind(now, "fleet", "inbox.dispatch", "", JSON.stringify({ processed })).run(); } catch { /* best effort */ }
  }
  return { processed };
}

async function markDelivery(env: Env, id: number, state: string, errorCode: string, dueAt?: number) {
  const db = dbOf(env)!;
  const now = nowMs();
  if (state === "queued" && dueAt) {
    await db.prepare("UPDATE deliveries SET state='queued', lease_until=NULL, last_error_code=?, due_at=MAX(due_at,?), updated_at=? WHERE id=?")
      .bind(errorCode.slice(0, 120), dueAt, now, id).run();
  } else {
    await db.prepare("UPDATE deliveries SET state=?, lease_until=NULL, last_error_code=?, sent_at=?, updated_at=? WHERE id=?")
      .bind(state, errorCode.slice(0, 120), state === "sent" ? now : null, now, id).run();
  }
}

async function deliverDigest(env: Env, rows: any[], tasks: any[], channels: Record<string, any>): Promise<void> {
  const db = dbOf(env)!;
  const now = nowMs();
  const first = rows[0];
  const task = tasks[0];
  if (multiUserEnabled(env) && task?.owner_user_id && !(await isOwnerEligible(env, String(task.owner_user_id), task.server_id, task.project_ref))) {
    for (const row of rows) await markDelivery(env, row.id, "cancelled", "owner_ineligible");
    return;
  }
  if (first?.owner_user_id) channels = await readChannels(env, String(first.owner_user_id));
  const prefs = await effectivePrefs(env, task as TaskLike, first.channel === "push" ? first.target_id : undefined);
  if (prefs.enabled === false || prefs.mode === "inbox_only") {
    for (const row of rows) await markDelivery(env, row.id, "cancelled", "preferences");
    return;
  }
  if (inQuietHours(now, prefs.quietHours || {})) {
    const end = quietEndTimestamp(now, String(prefs.quietHours?.timezone || "UTC"), String(prefs.quietHours?.end || "07:00"));
    for (const row of rows) await markDelivery(env, row.id, "queued", "quiet_hours", end);
    return;
  }
  const count = rows.length;
  const lines = await Promise.all(tasks.slice(0, 5).map(async (item: any) => {
    const name = await serverNameFor(env, item.server_id);
    return `${String(item.title || item.session_id || "Task").slice(0, 80)} — ${name}`;
  }));
  const text = [
    `${count} tasks are ready for review`,
    ...lines,
    ...(count > lines.length ? [`+${count - lines.length} more`] : []),
  ].join("\n");
  if (first.channel === "push") {
    const deviceId = String(first.target_id);
    const device = await db.prepare("SELECT revoked_at FROM devices WHERE id=?").bind(deviceId).first<any>();
    if (!device || device.revoked_at) {
      for (const row of rows) await markDelivery(env, row.id, "cancelled", "device_revoked");
      return;
    }
    const origin = await publicOrigin(env);
    const result = await sendPushToDevice(env, deviceId, {
      title: "AgentControl Fleet", body: text, tag: `digest-${deviceId}`,
      taskId: null, rev: 0, intent: "inbox", url: "/?inbox=1",
      icon: `${origin}/inbox-icon.png?server=${encodeURIComponent(task.server_id || "")}&session=${encodeURIComponent(task.session_id || "")}`,
      badge: `${origin}/inbox-icon.png?server=${encodeURIComponent(task.server_id || "")}&session=${encodeURIComponent(task.session_id || "")}`,
      priority: "normal", sound: prefs.sound !== false,
    }, "normal");
    for (const row of rows) recordDeliveryResult(env, row, { ok: result.ok, retryable: result.retryable, code: result.status }, now);
    return;
  }
  const result = await sendChannel(env, channels, first.channel, { title: "AgentControl Fleet", body: text }, task, 0, { urgency: "normal" });
  for (const row of rows) recordDeliveryResult(env, row, result, now);
}

async function deliverOne(env: Env, delivery: any, channels: Record<string, any>): Promise<void> {
  const db = dbOf(env)!;
  const now = nowMs();
  if (delivery.owner_user_id) channels = await readChannels(env, String(delivery.owner_user_id));
  const task = await taskRow(db, delivery.task_id);
  if (!task) return markDelivery(env, delivery.id, "cancelled", "task_missing");
  if (multiUserEnabled(env) && task.owner_user_id && !(await isOwnerEligible(env, String(task.owner_user_id), task.server_id, task.project_ref))) {
    return markDelivery(env, delivery.id, "cancelled", "owner_ineligible");
  }
  const taskLike = task as TaskLike;
  const serverName = await serverNameFor(env, task.server_id);
  const attentionRev = Number(task.attention_rev || 0);
  const doneRev = Number(task.done_rev || 0);
  const isReminder = String(delivery.purpose).startsWith("reminder");
  const isSnooze = String(delivery.purpose).startsWith("snooze:");
  // Stale intents must never be delivered after a newer attention or Done.
  if (task.muted && !isSnooze) return markDelivery(env, delivery.id, "cancelled", "muted");
  if (!isSnooze && !isReminder && Number(delivery.attention_rev) !== attentionRev) {
    return markDelivery(env, delivery.id, "cancelled", "superseded");
  }
  if (String(delivery.purpose) === "fallback" && task.state !== "ready") {
    return markDelivery(env, delivery.id, "cancelled", "state_changed");
  }
  if (["notify", "fallback"].includes(String(delivery.purpose)) && task.state === "ready"
      && Number(task.seen_rev || 0) >= attentionRev && attentionRev > 0) {
    // The user already opened/read the Fleet notification; no fallback channel needed.
    return markDelivery(env, delivery.id, "cancelled", "seen");
  }
  if ((isReminder || isSnooze) && (doneRev >= attentionRev || attentionRev <= 0)) {
    return markDelivery(env, delivery.id, "cancelled", "done");
  }
  if (isSnooze) {
    if (!task.snooze_until || Number(task.snooze_until) > now + 2000) {
      return markDelivery(env, delivery.id, "queued", "snooze_active", Number(task.snooze_until || now + 60_000));
    }
  }
  if (isReminder) {
    if (task.seen_rev < attentionRev && task.state !== "permission" && task.state !== "question") {
      // Unread notifications already pinged the user; optional pending reminders
      // are for read-but-not-done prompts and blocking requests.
      return markDelivery(env, delivery.id, "cancelled", "unread_no_reminder");
    }
    // At most maxPerDay reminders per task/day (bounded, no new write loop).
    const prefs = await effectivePrefs(env, taskLike);
    const maxPerDay = Math.max(0, Number(prefs.reminders?.maxPerDay ?? 2));
    if (maxPerDay <= 0) return markDelivery(env, delivery.id, "cancelled", "reminders_disabled");
    const sentToday = await db.prepare("SELECT COUNT(*) AS n FROM deliveries WHERE task_id=? AND purpose='reminder' AND state='sent' AND sent_at>?")
      .bind(task.id, now - 86400_000).first<{ n: number }>();
    if (Number(sentToday?.n || 0) >= maxPerDay) return markDelivery(env, delivery.id, "cancelled", "reminder_limit");
  }
  const deviceId = delivery.channel === "push" ? String(delivery.target_id) : undefined;
  if (delivery.channel === "push" && delivery.target_id === "reminder") {
    // Reminder push is fanned out to active devices for the task owner only.
    const ownerId = String(delivery.owner_user_id || task.owner_user_id || '');
    const { results } = await db.prepare("SELECT id FROM devices WHERE revoked_at IS NULL AND (owner_user_id=? OR ?='')").bind(ownerId, ownerId).all<any>();
    for (const dev of results || []) {
      await deliverPushTarget(env, dev.id, task, delivery, channels, undefined, serverName);
    }
    return markDelivery(env, delivery.id, "sent", "");
  }
  if (delivery.channel === "push") {
    const prefs = await effectivePrefs(env, taskLike, deviceId);
    if (!isChannelAllowed(prefs, taskLike, delivery.purpose)) return markDelivery(env, delivery.id, "cancelled", "preferences");
    if (!(await quietAllowed(env, delivery, taskLike, prefs, now))) return;
    const result = await deliverPushTarget(env, deviceId!, task, delivery, channels, prefs, serverName);
    return recordDeliveryResult(env, delivery, result, now);
  }
  if (["telegram", "ntfy"].includes(delivery.channel)) {
    const prefs = await effectivePrefs(env, taskLike);
    if (!isChannelAllowed(prefs, taskLike, delivery.purpose)) return markDelivery(env, delivery.id, "cancelled", "preferences");
    if (!(await quietAllowed(env, delivery, taskLike, prefs, now))) return;
    const message = privacyText(taskLike, prefs, serverName);
    const result = await sendChannel(env, channels, delivery.channel, message, task, attentionRev, {
      urgency: URGENT_KINDS.has(task.state) ? "high" : "normal",
      taskId: task.id,
    });
    return recordDeliveryResult(env, delivery, result, now);
  }
  return markDelivery(env, delivery.id, "cancelled", "unknown_channel");
}

function isChannelAllowed(prefs: Record<string, any>, task: TaskLike, purpose: string): boolean {
  if (prefs.enabled === false) return false;
  if (task.muted) return false;
  if (prefs.mode === "inbox_only") return false;
  const channels = Array.isArray(prefs.channels) ? prefs.channels : [];
  if (!channels.length) return false;
  if (prefs.events && prefs.events[task.state] === false) return false;
  if (prefs.mode === "action_only" && !["permission", "question", "failed", "interrupted", "stalled", "unknown", "offline"].includes(task.state)) return false;
  const minSec = Math.max(0, Number(prefs.minDurationSec || 0));
  if (minSec > 0 && task.started_at && task.changed_at && (task.changed_at - task.started_at) / 1000 < minSec && !URGENT_KINDS.has(task.state)) return false;
  void purpose;
  return true;
}

async function quietAllowed(env: Env, delivery: any, task: TaskLike, prefs: Record<string, any>, now: number): Promise<boolean> {
  const urgent = URGENT_KINDS.has(task.state);
  const quiet = prefs.quietHours || {};
  if (urgent || !inQuietHours(now, quiet)) return true;
  if (prefs.quietAllowUrgent && urgent) return true;
  const end = quietEndTimestamp(now, String(quiet.timezone || "UTC"), String(quiet.end || "07:00"));
  await markDelivery(env, delivery.id, "queued", "quiet_hours", end);
  return false;
}

async function deliverPushTarget(
  env: Env,
  deviceId: string,
  task: any,
  delivery: any,
  channels: Record<string, any>,
  prefsMaybe?: Record<string, any>,
  serverName?: string,
): Promise<{ ok: boolean; retryable: boolean; code: string }> {
  const db = dbOf(env)!;
  const prefs = prefsMaybe || await effectivePrefs(env, task as TaskLike, deviceId);
  const device = await db.prepare("SELECT revoked_at,owner_user_id FROM devices WHERE id=?").bind(deviceId).first<any>();
  if (!device || device.revoked_at) return { ok: false, retryable: false, code: "device_revoked" };
  if (task.owner_user_id && device.owner_user_id && String(device.owner_user_id) !== String(task.owner_user_id)) return { ok: false, retryable: false, code: "device_owner_mismatch" };
  const payload = notificationPayload(
    task, prefs, Number(task.attention_rev || 0), await publicOrigin(env),
    serverName || await serverNameFor(env, task.server_id),
  );
  const result = await sendPushToDevice(
    env, deviceId, payload,
    URGENT_KINDS.has(task.state) ? "high" : "normal",
    Math.max(60, Math.floor((Number(prefs.ttlSeconds ?? 300)))),
  );
  return { ok: result.ok, retryable: result.retryable, code: result.status };
}

function recordDeliveryResult(env: Env, delivery: any, result: { ok: boolean; retryable: boolean; code: string }, now: number): Promise<void> {
  if (result.ok) return markDelivery(env, delivery.id, "sent", result.code);
  if (result.retryable) {
    const next = now + nextRetryDelay(Number(delivery.attempts || 0) + 1);
    const state = Number(delivery.attempts || 0) >= 8 ? "dead" : "queued";
    return markDelivery(env, delivery.id, state, result.code, next);
  }
  return markDelivery(env, delivery.id, "dead", result.code);
}

// ---------------------------------------------------------------------------
// Durable Object: alarm + authenticated WebSocket invalidation channel
// ---------------------------------------------------------------------------
export async function scheduleNextAlarm(env: Env): Promise<void> {
  if (!env.INBOX_SCHEDULER) return;
  const db = dbOf(env);
  if (!db) return;
  const row = await db
    .prepare("SELECT MIN(due_at) AS at FROM deliveries WHERE state='queued' OR (state='sending' AND lease_until IS NOT NULL)")
    .first<{ at: number | null }>();
  const at = row?.at ? Number(row.at) : 0;
  try {
    const stub = env.INBOX_SCHEDULER.get(env.INBOX_SCHEDULER.idFromName("inbox-v1"));
    await stub.fetch("https://inbox.internal/alarm", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ at: at || 0 }),
    });
  } catch { /* the existing one-minute cron is the durable fallback */ }
}

export async function notifyClients(env: Env): Promise<void> {
  if (!env.INBOX_SCHEDULER) return;
  try {
    const stub = env.INBOX_SCHEDULER.get(env.INBOX_SCHEDULER.idFromName("inbox-v1"));
    await stub.fetch("https://inbox.internal/notify", { method: "POST" });
  } catch { /* websocket is an enhancement, not a dependency */ }
}

export class InboxScheduler {
  constructor(private ctx: DurableObjectState, private env: Env) {}

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/alarm" && request.method === "POST") {
      const data = (await request.json().catch(() => ({}))) as { at?: number };
      const at = Number(data.at || 0);
      if (at > 0) {
        const current = await this.ctx.storage.getAlarm();
        if (current === null || at < current) await this.ctx.storage.setAlarm(Math.max(Date.now() + 50, at));
      }
      return json({ ok: true });
    }
    if (url.pathname === "/notify" && request.method === "POST") {
      this.broadcast({ type: "invalidate", at: Date.now() }).catch(() => {});
      return json({ ok: true });
    }
    if (url.pathname === "/dispatch" && request.method === "POST") {
      return json(await dispatchDue(this.env));
    }
    if (url.pathname === "/alarm-status" && request.method === "GET") {
      return json({ alarm: await this.ctx.storage.getAlarm(), now: Date.now() });
    }
    if (url.pathname === "/ws" || url.pathname === "/api/fleet/inbox/ws") {
      if ((request.headers.get("Upgrade") || "").toLowerCase() !== "websocket") return json({ error: "upgrade required" }, 426);
      // Origin and session checks happen in the Worker before forwarding; the
      // internal marker prevents direct DO access from bypassing auth.
      const auth = request.headers.get("X-Inbox-Authenticated");
      if (auth !== "1") return json({ error: "unauthorized" }, 401);
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.ctx.acceptWebSocket(server);
      server.send(JSON.stringify({ type: "hello", at: Date.now() }));
      return new Response(null, { status: 101, webSocket: client });
    }
    return json({ error: "not found" }, 404);
  }

  async alarm(): Promise<void> {
    try {
      await dispatchDue(this.env);
    } finally {
      await scheduleNextAlarm(this.env);
    }
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (message === "ping") {
      try { ws.send("pong"); } catch { /* ignore */ }
    }
  }
  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    try { ws.close(code, reason); } catch { /* ignore */ }
  }
  private async broadcast(message: Record<string, unknown>): Promise<void> {
    for (const ws of this.ctx.getWebSockets()) {
      try { ws.send(JSON.stringify(message)); } catch { /* stale socket */ }
    }
  }
  // Refresh open sockets across hibernation.
  async webSocketError(ws: WebSocket): Promise<void> {
    try { ws.close(1011, "socket error"); } catch { /* ignore */ }
  }
}

// ---------------------------------------------------------------------------
// Authenticated Fleet API dispatcher
// ---------------------------------------------------------------------------
export interface InboxProxy {
  proxyAgent: (server: StoredServer, path: string, method: string, body: unknown, env: Env) => Promise<Response>;
}

export async function handleInboxApi(
  request: Request,
  env: Env,
  url: URL,
  ctx: ExecutionContext | undefined,
  auth: InboxProxy,
  actor?: Actor | null,
): Promise<Response | null> {
  const path = url.pathname;
  if (!path.startsWith("/api/fleet/inbox")) return null;
  const db = dbOf(env);
  if (!db) return inboxUnavailable();
  await ensureInboxSchema(db);
  if (multiUserEnabled(env) && !actor) return json({ error: "unauthorized" }, 401);
  await rememberPublicOrigin(env, request.url);
  const device = await getDeviceContext(request, env);
  if (path === "/api/fleet/inbox/ws") {
    if (!env.INBOX_SCHEDULER) return json({ error: "inbox scheduler not configured", code: "realtime_unavailable" }, 503);
    if (!sameOriginRequest(request)) return json({ error: "cross-origin request rejected" }, 403);
    const stub = env.INBOX_SCHEDULER.get(env.INBOX_SCHEDULER.idFromName("inbox-v1"));
    const headers = new Headers(request.headers);
    headers.set("X-Inbox-Authenticated", "1");
    const forward = new Request(request.url, { method: "GET", headers });
    return stub.fetch(forward);
  }
  if (path === "/api/fleet/inbox/capabilities" && request.method === "GET") {
    const ch = await readChannels(env, actor && multiUserEnabled(env) ? actor.userId : '');
    const { results } = actor && multiUserEnabled(env) && actor.role !== 'owner' ? { results: [] } : await db.prepare("SELECT server_id,source_id,generation,last_seq,last_contact,last_error,compat,enabled,paused FROM sources").all<any>();
    return json({
      contract: INBOX_CONTRACT_VERSION,
      minUi: INBOX_MIN_UI,
      realtime: Boolean(env.INBOX_SCHEDULER),
      providers: {
        opencode: { supported: true, realtime: true, openSession: true },
        cursor: { supported: false, reason: "Cursor worker process state does not expose a verified task outcome" },
      },
      push: vaultConfigured(env),
      vapid: rawVapid(env),
      channels: {
        telegram: Boolean(ch.telegram?.enabled && ch.telegram?.bot_token && ch.telegram?.chat_id),
        ntfy: Boolean(ch.ntfy?.enabled && ch.ntfy?.topic),
      },
      sources: results || [],
      serverTime: nowMs(),
    });
  }
  if (path === "/api/fleet/inbox/tasks" && request.method === "GET") return listTasks(env, url, actor);
  if (path === "/api/fleet/inbox/tasks/bulk" && request.method === "POST") return bulkTaskAction(env, request, url, actor);
  if (path === "/api/fleet/inbox/diagnostics" && request.method === "GET") return inboxDiagnostics(env, url);
  if (path === "/api/fleet/inbox/changes" && request.method === "GET") return changes(env, url, actor);
  const taskMatch = path.match(/^\/api\/fleet\/inbox\/tasks\/([^/]+)(?:\/(action|open))?$/);
  if (taskMatch) {
    const id = decodeURIComponent(taskMatch[1]);
    const action = taskMatch[2] || "";
    if (!action && request.method === "GET") return getTask(env, id, url, actor);
    if (action === "action" && request.method === "POST") return taskAction(env, id, request, actor);
    if (action === "open" && request.method === "POST") return taskOpen(env, id, request, auth.proxyAgent, actor);
  }
  if (path === "/api/fleet/inbox/presence" && request.method === "POST") return savePresence(env, request, device, actor);
  if (path === "/api/fleet/inbox/preferences") return preferences(env, request, url, actor);
  if (path === "/api/fleet/inbox/devices" || path.startsWith("/api/fleet/inbox/devices/")) return devicesApi(env, request, url, actor);
  if (path === "/api/fleet/inbox/push/vapid-public-key" || path.startsWith("/api/fleet/inbox/push/")) return pushApi(env, request, url, device, actor);
  if (path === "/api/fleet/inbox/channels" || path === "/api/fleet/inbox/channels/test") return channelsApi(env, request, url, actor);
  if (path === "/api/fleet/inbox/sources" || path.startsWith("/api/fleet/inbox/sources/")) {
    return sourcesApi(env, request, url, auth.proxyAgent);
  }
  return json({ error: "not found" }, 404);
}


export async function handleGrantValidation(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST") return json({ error: "method not allowed" }, 405);
  const contentLength = Number(request.headers.get("Content-Length") || "0");
  if (contentLength > 8192) return json({ error: "payload too large" }, 413);
  const bodyBytes = new Uint8Array(await request.arrayBuffer());
  if (bodyBytes.byteLength > 8192) return json({ error: "payload too large" }, 413);
  const verified = await verifySignedRequest(request, env, bodyBytes, "/api/agent-inbox/v1/validate-grant");
  if (!verified.ok) return json({ error: verified.code, code: verified.code }, verified.status);
  if (!env.DB) return json({ ok: true, valid: false, reason: "auth_unavailable" });
  let body: any;
  try { body = JSON.parse(new TextDecoder().decode(bodyBytes)); } catch { return json({ error: "invalid json" }, 400); }
  const grantId = safeText(body?.grantId || body?.grant_id, 120);
  if (!grantId) return json({ ok: true, valid: false, reason: "missing_grant" });
  const grant = await env.DB.prepare("SELECT * FROM launch_grants WHERE id=?").bind(grantId).first<any>();
  if (!grant || grant.revoked_at || Number(grant.expires_at) <= nowMs()) return json({ ok: true, valid: false, reason: "grant_invalid" });
  if (body?.serverId && String(body.serverId) !== String(grant.server_id)) return json({ ok: true, valid: false, reason: "wrong_server" });
  if (body?.projectId && String(body.projectId) !== String(grant.project_id)) return json({ ok: true, valid: false, reason: "wrong_project" });
  if (body?.sessionId && String(body.sessionId) !== String(grant.oc_session_id || "")) return json({ ok: true, valid: false, reason: "wrong_session" });
  const session = await env.DB.prepare(
    "SELECT id FROM user_sessions WHERE id=? AND user_id=? AND revoked_at IS NULL AND expires_at>? AND auth_epoch=? AND scope_version=?",
  ).bind(grant.session_id, grant.user_id, nowMs(), grant.auth_epoch, grant.scope_version).first<any>();
  if (!session) return json({ ok: true, valid: false, reason: "session_revoked" });
  const user = await env.DB.prepare("SELECT id,role,status,auth_epoch,scope_version FROM users WHERE id=?").bind(grant.user_id).first<any>();
  if (!user || user.status !== "active" || Number(user.auth_epoch) !== Number(grant.auth_epoch) || Number(user.scope_version) !== Number(grant.scope_version)) return json({ ok: true, valid: false, reason: "user_changed" });
  const eligible = await isOwnerEligible(env, grant.user_id, grant.server_id, grant.project_id);
  if (!eligible) return json({ ok: true, valid: false, reason: "grant_ineligible" });
  return json({ ok: true, valid: true, userId: grant.user_id, role: user.role, projectId: grant.project_id, sessionId: grant.oc_session_id || "", expiresAt: grant.expires_at });
}
