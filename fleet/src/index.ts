import {executeRegistryOperation,readServers, saveServer, unlock, RegistryError} from './registry';
import {batch} from './batch';
import {directSelection} from './settings';
import {
  capabilityErrorText,
  checkTargetCapability,
  preflightCapabilities,
  SETTINGS_SYNC_PATH,
} from './capabilities';
import {advance,enqueue,jobStatus,enqueueCopy,enqueueOpencode,opencodePlans,fingerprint,history,rolloutReadiness,type CopyRef} from './jobs';
import {classify, safeHealthView, snapshotHealthView, rolloutEligibility, rolloutRegression, transition, type NormalizedHealth} from './health';
import fleetVersion from "../version.json";
import {
  KV_NOTIFY,
  defaultNotifyConfig,
  notifyFleet,
  publicNotifyConfig,
  readNotifyConfig,
  type FleetNotifyConfig,
} from "./notify";
import { json } from "./http";
import {
  emptySharedStore,
  deleteEntry,
  filterPayload,
  hasSyncPayload,
  parseSelection,
  putEntry,
  publicSharedEntry,
  readSharedStore,
  revealSharedEntry,
  sanitizeKey,
  summarizePayload,
  type SharedCredential,
  type SharedStore,
  type SyncPayload,
} from "./settings";
import {
  createFleetSession,
  createLoginToken,
  consumeLoginToken,
  fleetPasswordConfigured,
  fleetTotpEnabled,
  protectSecret,
  readFleetTotp,
  requireFleetAuth,
  revealSecret,
  revokeAllFleetSessions,
  revokeAllSecuritySessions,
  revokeFleetSession,
  revokeOtherFleetSessions,
  sameOriginRequest,
  sessionCookie,
  verifyFleetPassword,
  writeFleetPassword,
  writeFleetTotp,
  type FleetTotpRecord,
} from "./auth";
import { generateTotpSecret, provisioningUri, verifyTotpCode } from "./totp";
import {
  InboxScheduler,
  dispatchDue,
  handleInboxIngest,
  handleInboxDiagnostics,
  handleInboxApi,
  handlePresenceIngest,
  handleGrantValidation,
  pruneInbox,
  scheduleNextAlarm,
} from "./inbox";
import {
  clearDeviceCookies,
  createDeviceSession,
  getDeviceContext,
  refreshDeviceSession,
  revokeCurrentDevice,
} from "./device";
import {
  multiLogin,
  multiLoginTotp,
  multiLogout,
  multiMe,
  multiChangePassword,
  multiUsersApi,
  multiInvite,
  multiInviteTotp,
  multiMeSessions,
  multiMeRevokeSession,
  multiTotpBegin,
  multiTotpEnable,
  bootstrapOwner,
} from "./multi_http";
import {
  actionForRoute,
  actorSummary,
  authorizeAction,
  auditCsv,
  bumpAuthEpoch,
  bumpScopeVersion,
  capabilitiesFor,
  checkRateLimit,
  clearSessionCookie,
  consumeLoginChallenge,
  createLoginChallenge,
  createSession as createMultiSession,
  createUser as createMultiUser,
  createLaunchGrant,
  canAccessProject,
  canAccessServer,
  getGrants,
  getUserByLogin,
  issueRecoveryCodes,
  listAudit,
  listUsers,
  multiUserEnabled,
  normalizeLogin,
  publicUser,
  pruneAudit,
  readRecentProjectsForUser,
  recordAudit,
  recordRateFailure,
  resetRateLimit,
  resolveActor,
  revokeSessionByRequest,
  roleGuide,
  setGrants,
  touchRecentProjectForUser,
  userById,
  verifyPasswordRecord,
  verifyRecoveryCode,
  verifyUserTotp,
  type Actor,
  type UserRecord,
} from "./identity";

export interface Env {
  DB?: D1Database;
  REGISTRY?: 'd1'|'freeze'|'kv'|'rotate';
  REGISTRY_OPERATION?:'verify'|'apply'|'export-verify'|'export-apply';
  REGISTRY_OPERATION_ID?:string;
  MULTIUSER?: string;
  MULTIUSER_ENABLED?: string;
  KEY_VERSION?:string;
  PREVIOUS_ENC_KEY?:string;
  KV: KVNamespace;
  ASSETS: Fetcher;
  FLEET_PASSWORD: string;
  /** Optional base64 32-byte key: encrypts stored server passwords (AES-GCM). */
  FLEET_ENC_KEY?: string;
  /** Optional independent D1 database for Agent Inbox. */
  INBOX_DB?: D1Database;
  /** Default SQLite-backed Durable Object store for Agent Inbox. */
  INBOX_STORE?: DurableObjectNamespace;
  /** Alarm/WebSocket coordinator; the store remains the durable queue. */
  INBOX_SCHEDULER?: DurableObjectNamespace;
  FLEET_BOOTSTRAP_TOKEN?: string;
  INBOX_PUBLIC_ORIGIN?: string;
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  VAPID_SUBJECT?: string;
  VAPID_KID?: string;
}

export interface StoredServer {
  revision?:number;
  id: string;
  name: string;
  url: string;
  password: string;
  addedAt: number;
  lastAccessedAt?: number;
  paused?: boolean;
  /** Opaque credential from the panel's POST /api/auth/login
   *  (password + TOTP when enabled). Sent as X-AgentControl-Session. */
  credential?: string;
  credentialType?: "panel-session" | "token" | "password";
  /** Set when the panel rejected the stored credential (401). */
  authRequired?: boolean;
}

interface ServerRecord {
  servers: StoredServer[];
}

interface RecentProject {
  serverId: string;
  serverName: string;
  serverUrl: string;
  project: string;
  touchedAt: number;
  running?: boolean;
  agent_url?: string;
}



const KV_KEY = "servers";
const KV_UI_HTML = "fleet_ui_html";
const KV_UI_VERSION = "fleet_ui_version";
const KV_RECENT = "recent_projects";
const KV_CONFIG = "fleet_config";
const KV_CONFIG_AUDIT = "fleet_config_audit";
const KV_SNAPSHOT = "fleet_snapshot_cache";
const KV_HEALTH_STATE = "fleet_health_state";
const KV_HEALTH_PREFIX = "fleet_health:";
const GITHUB_RAW = "https://raw.githubusercontent.com/EmRa228/agentcontrol/main/fleet";
const FLEET_VERSION = fleetVersion as { component: string; version: string; updated: string };

interface VersionInfo {
  component: string;
  version: string;
  updated: string;
}

function versionTuple(value: string): [number, number, number] {
  const parts = value.split(".").map((part) => parseInt(part, 10) || 0);
  while (parts.length < 3) parts.push(0);
  return [parts[0], parts[1], parts[2]];
}

function versionIsNewer(remote: string, local: string): boolean {
  const r = versionTuple(remote);
  const l = versionTuple(local);
  for (let i = 0; i < 3; i += 1) {
    if (r[i] > l[i]) return true;
    if (r[i] < l[i]) return false;
  }
  return false;
}

async function getActiveFleetVersion(kv: KVNamespace): Promise<VersionInfo> {
  const cached = await kv.get(KV_UI_VERSION);
  if (cached) {
    try {
      const kvVersion = JSON.parse(cached) as VersionInfo;
      if (versionIsNewer(FLEET_VERSION.version, kvVersion.version)) {
        return FLEET_VERSION;
      }
      return kvVersion;
    } catch {
      /* fall through */
    }
  }
  return FLEET_VERSION;
}

async function kvHtmlIsCurrent(kv: KVNamespace): Promise<boolean> {
  const html = await kv.get(KV_UI_HTML);
  if (!html) return false;
  const cached = await kv.get(KV_UI_VERSION);
  if (!cached) return false;
  try {
    const kvVersion = JSON.parse(cached) as VersionInfo;
    return !versionIsNewer(FLEET_VERSION.version, kvVersion.version);
  } catch {
    return false;
  }
}

async function fetchRemoteFleetVersion(): Promise<VersionInfo> {
  const res = await fetch(`${GITHUB_RAW}/version.json`, { signal: AbortSignal.timeout(12000) });
  if (!res.ok) throw new Error(`GitHub version fetch failed: HTTP ${res.status}`);
  return (await res.json()) as VersionInfo;
}

async function applyFleetUiUpdate(kv: KVNamespace): Promise<VersionInfo> {
  const [versionRes, htmlRes] = await Promise.all([
    fetch(`${GITHUB_RAW}/version.json`, { signal: AbortSignal.timeout(15000) }),
    fetch(`${GITHUB_RAW}/public/index.html`, { signal: AbortSignal.timeout(25000) }),
  ]);
  if (!versionRes.ok || !htmlRes.ok) {
    throw new Error("Failed to download fleet UI from GitHub");
  }
  const version = (await versionRes.json()) as VersionInfo;
  const html = await htmlRes.text();
  await kv.put(KV_UI_VERSION, JSON.stringify(version));
  await kv.put(KV_UI_HTML, html);
  return version;
}


function isDirectIpHost(hostname: string): boolean {
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(hostname)) return true;
  if (hostname.startsWith("[") && hostname.endsWith("]")) return true;
  if (hostname.includes(":") && !hostname.includes(".")) return true;
  return false;
}

function directIpError(hostname: string): string {
  return (
    `Cloudflare Workers cannot call direct IP addresses (${hostname} — error 1003). ` +
    "Create a DNS A record in your zone (grey cloud / DNS only), e.g. " +
    "ac-tg-uk.aksbaz.com → 193.163.201.14, then use https://ac-tg-uk.aksbaz.com:30228"
  );
}

function normalizeUrl(raw: string): string {
  let url = raw.trim();
  if (!url) throw new Error("URL required");
  if (!/^https?:\/\//i.test(url)) url = `http://${url}`;
  const parsed = new URL(url);
  if (isDirectIpHost(parsed.hostname)) {
    throw new Error(directIpError(parsed.hostname));
  }
  return `${parsed.protocol}//${parsed.host}`.replace(/\/$/, "");
}

const loginAttempts = new Map<string, { count: number; first: number }>();

interface FleetConfig { cursorEnabled: boolean; }
async function readFleetConfig(env: Env): Promise<FleetConfig> {
  if (!env?.KV) return { cursorEnabled: false };
  try {
    const raw = await env.KV.get(KV_CONFIG);
    if (!raw) return { cursorEnabled: false };
    const value = JSON.parse(raw) as Partial<FleetConfig>;
    return { cursorEnabled: value?.cursorEnabled === true };
  } catch { return { cursorEnabled: false }; }
}
async function writeFleetConfig(env: Env, config: FleetConfig, actor: string): Promise<void> {
  const previous = await readFleetConfig(env);
  await env.KV.put(KV_CONFIG, JSON.stringify({ cursorEnabled: config.cursorEnabled }));
  try {
    const raw = await env.KV.get(KV_CONFIG_AUDIT);
    const entries = raw ? JSON.parse(raw) as Array<Record<string, unknown>> : [];
    entries.push({ at: Date.now(), actor, action: "fleet.config.update", previous: previous.cursorEnabled, cursorEnabled: config.cursorEnabled });
    await env.KV.put(KV_CONFIG_AUDIT, JSON.stringify(entries.slice(-100)));
  } catch { /* config change itself is authoritative */ }
}
function redactCursorSnapshot(snapshot: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = { ...snapshot };
  if (out.features) out.features = { ...out.features, cursor_enabled: false };
  if (out.summary && typeof out.summary === "object") out.summary = { ...out.summary, workers: null };
  if (Array.isArray(out.folders)) out.folders = out.folders.map((folder: Record<string, any>) => {
    const { agent_url, worker_id, running, ready, ...rest } = folder;
    void agent_url; void worker_id; void running; void ready;
    return rest;
  });
  if (out.health && typeof out.health === "object") {
    out.health = {
      ...out.health,
      reasons: (out.health.reasons || []).filter((r: any) => r?.code !== "workers_unavailable"),
      checks: (out.health.checks || []).filter((c: any) => c?.key !== "workers"),
    };
  }
  return out;
}
function redactCursorPayload(payload: Record<string, any>, cursorEnabled: boolean): Record<string, any> {
  if (cursorEnabled || !payload || typeof payload !== "object") return payload;
  const servers = Array.isArray(payload.servers) ? payload.servers.map(redactCursorSnapshot) : payload.servers;
  const overview = payload.overview && typeof payload.overview === "object" ? {
    ...payload.overview,
    workers: null,
    reasons: (payload.overview.reasons || []).filter((group: any) => group?.code !== "workers_unavailable").map((group: any) => ({
      ...group,
      servers: (group.servers || []).filter((s: any) => s?.id),
    })),
    alerts: (payload.overview.alerts || []).filter((a: any) => a?.code !== "workers_unavailable"),
    serverStates: (payload.overview.serverStates || []).map((state: any) => ({
      ...state,
      reasons: (state.reasons || []).filter((r: any) => r?.code !== "workers_unavailable"),
    })),
  } : payload.overview;
  const recent = (list: any) => Array.isArray(list) ? list.map((item: any) => {
    const { agent_url, running, ...rest } = item || {};
    void agent_url; void running;
    return rest;
  }) : list;
  return { ...payload, servers, overview, recentProjects: recent(payload.recentProjects), recentProjectsAll: recent(payload.recentProjectsAll) };
}

async function readRecentProjects(kv: KVNamespace, env?: Env, actor?: Actor | null): Promise<RecentProject[]> {
  if (actor && env && multiUserEnabled(env)) {
    const rows = await readRecentProjectsForUser(env, actor.userId);
    let servers: StoredServer[] = [];
    try { servers = await readServers(kv, env); } catch { servers = []; }
    return rows.map((row) => {
      const server = servers.find((item) => item.id === row.serverId);
      return {
        serverId: row.serverId, serverName: server?.name || row.serverId, serverUrl: server?.url || '',
        project: row.project, touchedAt: row.touchedAt,
      };
    });
  }
  const raw = await kv.get(KV_RECENT);
  if (!raw) return [];
  try {
    return JSON.parse(raw) as RecentProject[];
  } catch {
    return [];
  }
}

async function writeRecentProjects(kv: KVNamespace, items: RecentProject[]): Promise<void> {
  await kv.put(KV_RECENT, JSON.stringify(items.slice(0, 200)));
}

async function touchRecentProject(
  kv: KVNamespace,
  server: StoredServer,
  project: string,
  running?: boolean,
  actor?: Actor | null,
  env?: Env,
): Promise<void> {
  if (actor && env && multiUserEnabled(env)) {
    await touchRecentProjectForUser(env, actor.userId, server.id, project, Date.now());
    return;
  }
  await updateRecentProject(kv, server, project, { bumpActivity: true, running }, actor, env);
}

async function updateRecentProject(
  kv: KVNamespace,
  server: StoredServer,
  project: string,
  opts: { bumpActivity?: boolean; running?: boolean } = {},
  actor?: Actor | null,
  env?: Env,
): Promise<void> {
  if (actor && env && multiUserEnabled(env)) {
    await touchRecentProjectForUser(env, actor.userId, server.id, project, Date.now());
    return;
  }
  const items = await readRecentProjects(kv, env, actor);
  const now = Date.now();
  const existing = items.find((i) => i.serverId === server.id && i.project === project);
  const filtered = items.filter((i) => !(i.serverId === server.id && i.project === project));
  filtered.unshift({
    serverId: server.id,
    serverName: server.name,
    serverUrl: server.url,
    project,
    touchedAt: opts.bumpActivity ? now : (existing?.touchedAt ?? 0),
    running: opts.running ?? existing?.running,
    agent_url: existing?.agent_url,
  });
  await writeRecentProjects(kv, filtered);
}

async function touchServerAccess(kv: KVNamespace, serverId: string, env?: Env): Promise<void> {
  const servers = await readServers(kv, env);
  const idx = servers.findIndex((s) => s.id === serverId);
  if (idx < 0) return;
  servers[idx].lastAccessedAt = Date.now();
  if(env)await saveServer(env,servers,serverId,'touch');
}

function authHeadersFor(server: StoredServer): Record<string, string> {
  if (server.credential && server.credentialType === "panel-session") {
    // Opaque session minted by the panel's password (+TOTP) login.
    return { "X-AgentControl-Session": server.credential };
  }
  if (server.password.startsWith("ac_")) {
    return { "X-AgentControl-Token": server.password };
  }
  if (server.credential && server.credentialType === "token") {
    return { "X-AgentControl-Token": server.credential };
  }
  // Legacy: plain panel password. Only valid on panels without TOTP.
  return { "X-AgentControl-Auth": server.password };
}

async function migrateServerToHttps(kv: KVNamespace, env: Env, server: StoredServer, httpsBase: string): Promise<void> {
  // First successful HTTPS round-trip for an http:// entry: store the https
  // origin so every later request is encrypted, without any manual edit.
  if (!server.id || !server.url.startsWith("http://")) return;
  try {
    const servers = await readServers(kv, env);
    const idx = servers.findIndex((s) => s.id === server.id);
    if (idx < 0 || servers[idx].url.startsWith("https://")) return;
    if (servers[idx].url.replace(/\/$/, "") !== server.url.replace(/\/$/, "")) return;
    servers[idx].url = httpsBase;
    await saveServer(env,servers,server.id,'metadata');
  } catch {
    /* best effort */
  }
}

async function proxyAgent(
  server: StoredServer,
  path: string,
  method = "GET",
  body?: unknown,
  env?: Env,
  timeoutMs = 45000,
): Promise<Response> {
  const base = server.url.replace(/\/$/, "");
  const init: RequestInit = {
    method,
    headers: {
      ...authHeadersFor(await unlock(server,env)),
      "X-AgentControl-Fleet": "1",
      Accept: "application/json",
    },
    // Handle the panel's HTTP -> HTTPS redirect ourselves so the auth header
    // survives the scheme change.
    redirect: "manual",
    signal: AbortSignal.timeout(timeoutMs),
  };
  if (body !== undefined) {
    init.headers = { ...init.headers, "content-type": "application/json" };
    init.body = JSON.stringify(body);
  }
  const httpsBase = base.startsWith("http://") ? `https://${base.slice("http://".length)}` : "";
  const send = (origin: string) => fetch(`${origin}${path}`, init);

  let res: Response;
  try {
    res = await send(base);
  } catch (e) {
    // A stored http:// URL may now be a TLS-only panel port. Retry over https
    // so certificates can be enabled without editing every Fleet entry first.
    if (!httpsBase || method!=="GET") throw e;
    res = await send(httpsBase);
    if (env && res.ok) await migrateServerToHttps(env.KV, env, server, httpsBase);
    return res;
  }
  // Caddy answers plaintext HTTP sent to its TLS port with 400, and the panel's
  // same-port front answers with a 308 redirect. Retry the https origin directly
  // (custom auth headers are dropped when fetch follows a cross-origin redirect).
  if (httpsBase && (res.status === 400 || [301, 302, 307, 308].includes(res.status))) {
    try {
      res = await send(httpsBase);
      if (env && res.ok) await migrateServerToHttps(env.KV, env, server, httpsBase);
      return res;
    } catch {
      return res;
    }
  }
  return res;
}

/** Launch the installer on a legacy (pre-isolation) panel through its own
 *  admin terminal. This only sends one fixed command; the new installer performs
 *  the device backup, stops legacy children and enables isolated units. */
async function legacyBootstrap(server: StoredServer, env: Env): Promise<{ ok: boolean; status: number; error?: string; code?: string }> {
  const base = server.url.replace(/\/$/, "");
  const httpsBase = base.startsWith("http://") ? `https://${base.slice("http://".length)}` : "";
  const suffix = crypto.randomUUID().replaceAll("-", "").slice(0, 8);
  const inner =
    `cd /opt/agentcontrol && git remote set-url origin https://github.com/EmRa228/agentcontrol.git && ` +
    `timeout 90 git fetch origin main && git reset --hard origin/main && timeout 1800 bash scripts/install.sh`;
  const unit = `agentcontrol-legacy-bootstrap-${suffix}`;
  const command =
    `if [ "$(id -u)" = "0" ]; then ` +
    `systemd-run --unit=${unit} --collect --no-block --property=Type=oneshot --property=WorkingDirectory=/opt/agentcontrol /bin/bash -lc '${inner}'; ` +
    `elif command -v sudo >/dev/null 2>&1 && sudo -n true 2>/dev/null; then ` +
    `sudo -n systemd-run --unit=${unit} --collect --no-block --property=Type=oneshot --property=WorkingDirectory=/opt/agentcontrol /bin/bash -lc '${inner}'; ` +
    `else echo "Root privileges required for legacy bootstrap"; exit 1; fi`;
  const headers = { ...authHeadersFor(await unlock(server, env)), "X-AgentControl-Fleet": "1", Upgrade: "websocket" };
  const open = (origin: string) =>
    fetch(`${origin}/api/terminal/ws`, { headers, redirect: "manual", signal: AbortSignal.timeout(15000) });
  let response: Response;
  try {
    response = await open(base);
    if (httpsBase && (response.status === 400 || [301, 302, 307, 308].includes(response.status))) {
      response = await open(httpsBase);
    }
  } catch {
    return { ok: false, status: 502, error: "Legacy panel terminal is unreachable", code: "legacy_terminal_unreachable" };
  }
  if (response.status === 404) {
    return { ok: false, status: 409, error: "This panel does not expose the migration terminal", code: "legacy_bootstrap_unsupported" };
  }
  const socket = response.webSocket;
  if (!socket) {
    return { ok: false, status: 502, error: "Legacy panel did not accept the migration terminal", code: "legacy_terminal_rejected" };
  }
  socket.accept();
  let output = "";
  socket.addEventListener("message", (event) => {
    if (typeof event.data === "string" && output.length < 4000) output += event.data;
  });
  socket.send(command + "\r");
  await new Promise((resolve) => setTimeout(resolve, 1800));
  try { socket.close(1000, "bootstrap started"); } catch { /* already closed */ }
  if (/command not found|Failed to start|No such file or directory|Permission denied|Root privileges required|Run as root|not permitted/i.test(output)) {
    return { ok: false, status: 502, error: "Legacy panel refused the migration command", code: "legacy_bootstrap_failed" };
  }
  return { ok: true, status: 202 };
}

/** Exchange panel credentials (password + TOTP when enabled) for an opaque
 *  panel session token. Returns the session token and whether the panel is
 *  TOTP-protected. */
async function panelLogin(
  server: { url: string; password: string },
  password: string,
  totp: string,
): Promise<
  | { ok: true; sessionToken: string }
  | { ok: false; status: number; payload: Record<string, unknown> }
> {
  const base = server.url.replace(/\/$/, "");
  const httpsBase = base.startsWith("http://") ? `https://${base.slice("http://".length)}` : "";
  const init: RequestInit = {
    method: "POST",
    headers: { "content-type": "application/json", "X-AgentControl-Fleet": "1", Accept: "application/json" },
    body: JSON.stringify({ password, totp: totp || "" }),
    redirect: "manual",
    signal: AbortSignal.timeout(45000),
  };
  const send = (origin: string) => fetch(`${origin}/api/auth/login`, init);
  let res: Response;
  try {
    res = await send(base);
    if (httpsBase && (res.status === 400 || [301, 302, 307, 308].includes(res.status))) {
      res = await send(httpsBase);
    }
  } catch {
    try {
      res = await send(httpsBase || base);
    } catch (e) {
      return { ok: false, status: 502, payload: { error: String(e) } };
    }
  }
  const payload = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) return { ok: false, status: res.status, payload };
  const token = typeof payload.session_token === "string" ? payload.session_token : "";
  if (token) return { ok: true, sessionToken: token };
  // Older panel: no session_token support. Password-only panels keep working
  // through the legacy header path; TOTP panels require an updated panel.
  return { ok: false, status: res.status, payload: { error: "panel does not support fleet sessions; update the panel" } };
}

/** Shared Add-server / Re-authenticate flow:
 *  1. ask the panel whether TOTP is enabled (public /api/auth/status)
 *  2. real login with password (+ authenticator code) -> opaque session token
 *  3. verify the credential with an authenticated /api/system probe
 *  The plain password is never persisted; only the session token is stored. */
async function addOrReauthServer(
  server: { url: string; id?: string; name?: string; password?: string; addedAt?: number },
  password: string,
  totp: string,
  env: Env,
): Promise<
  | { ok: true; url: string; storedPassword: string; credential: string; credentialType: StoredServer["credentialType"] }
  | { ok: false; status: number; payload: Record<string, unknown> }
> {
  const base = server.url.replace(/\/$/, "");
  const probeUrl = async (): Promise<{ totpEnabled: boolean; url: string; reachable: boolean }> => {
    const init: RequestInit = { redirect: "manual", signal: AbortSignal.timeout(45000) };
    const httpsBase = base.startsWith("http://") ? `https://${base.slice("http://".length)}` : "";
    const send = (origin: string) => fetch(`${origin}/api/auth/status`, init);
    let res: Response;
    try {
      res = await send(base);
      if (httpsBase && (res.status === 400 || [301, 302, 307, 308].includes(res.status))) {
        res = await send(httpsBase);
      }
    } catch {
      return { totpEnabled: false, url: base, reachable: false };
    }
    const payload = (await res.json().catch(() => ({}))) as { totp?: { enabled?: boolean } };
    const url = res.url ? new URL(res.url).origin : httpsBase || base;
    const finalUrl = httpsBase && res.status !== 404 ? httpsBase : url;
    return { totpEnabled: Boolean(payload?.totp?.enabled), url: finalUrl, reachable: true };
  };

  const status = await probeUrl();
  if (!status.reachable) {
    return { ok: false, status: 400, payload: { error: "cannot reach server" } };
  }
  if (status.totpEnabled && !totp) {
    return {
      ok: false,
      status: 400,
      payload: {
        error: "this panel requires an authenticator code",
        code: "totp_required",
        totp_enabled: true,
      },
    };
  }
  const login = await panelLogin({ url: status.url, password }, password, totp);
  if (!login.ok) {
    const payload = { ...login.payload };
    if (login.status === 401) {
      if (payload.totp_required) {
        return { ok: false, status: 400, payload: { ...payload, code: "totp_required", totp_enabled: true } };
      }
      return { ok: false, status: 400, payload: { error: "wrong server password" } };
    }
    if (
      typeof payload.error === "string" &&
      payload.error.includes("does not support fleet sessions")
    ) {
      if (status.totpEnabled) {
        return {
          ok: false,
          status: 400,
          payload: {
            error: "panel requires an authenticator code but does not support fleet sessions yet — update the panel",
          },
        };
      }
      // Older non-TOTP panel: keep the legacy stored-password path working.
      return { ok: true, url: status.url, storedPassword: password, credential: "", credentialType: "password" };
    }
    return { ok: false, status: 400, payload: { error: payload.error || "cannot reach server" } };
  }
  // Verify the freshly minted session actually authorizes API access.
  const probe = await proxyAgent(
    { id: "", name: "", url: status.url, password: "", credential: login.sessionToken, credentialType: "panel-session", addedAt: 0 },
    "/api/system",
    "GET",
    undefined,
    env,
  );
  if (probe.status === 401) {
    return { ok: false, status: 400, payload: { error: "panel rejected the new session — try again" } };
  }
  if (!probe.ok) {
    return { ok: false, status: 400, payload: { error: "cannot reach server" } };
  }
  return { ok: true, url: status.url, storedPassword: "", credential: login.sessionToken, credentialType: "panel-session" };
}

function bundleRedirectHint(status: number): string {
  // The panel's TLS front redirects plain-HTTP API traffic to HTTPS. Recent
  // panel versions proxy machine requests to Flask instead, so a lingering
  // redirect means the panel predates that fix (or HTTPS is unreachable).
  if (status >= 300 && status < 400) {
    return `HTTP ${status} — panel redirected API traffic to HTTPS and HTTPS is unreachable; update the panel to the latest version`;
  }
  return `HTTP ${status}`;
}

async function readJsonSafe(res: Response): Promise<unknown> {
  const text = await res.text();
  if (text.includes("error code: 1003")) {
    return {
      error: "Cloudflare error 1003 — use a hostname, not an IP address",
      status: res.status,
      hint: "Add an A record (DNS only) in your zone and use https://name.aksbaz.com:30228",
    };
  }
  try {
    return JSON.parse(text);
  } catch {
    return { error: text || res.statusText, status: res.status };
  }
}

async function readJsonObject(res: Response): Promise<Record<string, unknown> | null> {
  const text = await res.text();
  if (!text) return null;
  try {
    const value = JSON.parse(text) as unknown;
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function publicServer(s: StoredServer) {
  return {
    id: s.id,
    name: s.name,
    url: s.url,
    addedAt: s.addedAt,
    lastAccessedAt: s.lastAccessedAt || s.addedAt,
    paused: Boolean(s.paused),
  };
}

function findDuplicateServer(servers: StoredServer[], name: string, baseUrl: string): StoredServer | null {
  const urlKey = baseUrl.toLowerCase();
  const nameKey = name.toLowerCase();
  for (const s of servers) {
    try {
      if (normalizeUrl(s.url).toLowerCase() === urlKey) return s;
    } catch {
      /* skip invalid stored url */
    }
    if (s.name.toLowerCase() === nameKey) return s;
  }
  return null;
}

function pausedServerSnapshot(server: StoredServer) {
  return {
    id: server.id,
    name: server.name,
    url: server.url,
    lastAccessedAt: server.lastAccessedAt || server.addedAt,
    online: false,
    paused: true,
    error: "paused by user",
  };
}

function sortSnapshotsByRecent<T extends { id: string; lastAccessedAt?: number }>(snapshots: T[]): T[] {
  return [...snapshots].sort((a, b) => (b.lastAccessedAt || 0) - (a.lastAccessedAt || 0));
}

function buildOverview(snapshots: Array<Record<string, unknown>>) {
  const groups = new Map<string, {code: string; level: string; severity: string; count: number; servers: Array<{id: string; name: string; severity: string}>}>();
  const serverStates: Array<Record<string, unknown>> = [];
  const alerts: Array<{level: string; server: string; serverId?: string; code: string; message: string}> = [];
  let online = 0;
  let offline = 0;
  let pausedCount = 0;
  let workers = 0;
  let proxyIssues = 0;
  let healthy = 0;
  let sampleAt = 0;
  const now = Date.now();
  const rank: Record<string, number> = {critical: 4, warning: 3, unknown: 2, info: 1, ok: 0};
  const addReason = (server: {id: string; name: string}, code: string, severity: string, level: string) => {
    const existing = groups.get(code);
    if (existing) {
      existing.count += 1;
      if (!existing.servers.some((s) => s.id === server.id)) existing.servers.push({id: server.id, name: server.name, severity});
      if ((rank[severity] || 0) > (rank[existing.severity] || 0)) existing.severity = severity;
      if (severity === 'critical') existing.level = 'error';
      return;
    }
    groups.set(code, {code, level, severity, count: 1, servers: [{id: server.id, name: server.name, severity}]});
  };
  for (const s of snapshots) {
    const name = String(s.name || s.id);
    const id = String(s.id || '');
    if (s.paused) { pausedCount += 1; continue; }
    const view = snapshotHealthView(s, {now});
    if (s.online) {
      online += 1;
      const summary = s.summary as { workers?: number } | undefined;
      workers += summary?.workers || 0;
    } else {
      offline += 1;
    }
    if (view.checkedAt && view.checkedAt > sampleAt) sampleAt = view.checkedAt;
    const reasons: Array<{code: string; severity: string}> = [];
    for (const r of view.reasons) {
      if (r.code === 'update_available' || r.severity === 'info') continue;
      if (r.code === 'paused') continue;
      reasons.push({code: r.code, severity: r.severity});
    }
    if (s.online) {
      const proxy = s.proxy as { enabled?: boolean; listening?: boolean } | undefined;
      if (proxy?.enabled && !proxy?.listening) {
        proxyIssues += 1;
        reasons.push({code: 'proxy_unavailable', severity: 'critical'});
      }
      const sys = s.system as { cpu?: { percent?: number; load_percent?: number }; memory?: { percent?: number }; disk_root?: { percent?: number } } | undefined;
      const cpuPct = Number(sys?.cpu?.percent || 0);
      const loadPct = Number(sys?.cpu?.load_percent || 0);
      if (cpuPct > 90 || loadPct > 100) reasons.push({code: 'cpu_high', severity: 'warning'});
      if ((sys?.memory?.percent || 0) > 90) reasons.push({code: 'memory_high', severity: 'warning'});
      if ((sys?.disk_root?.percent || 0) > 90 && !reasons.some((r) => r.code.startsWith('disk_'))) reasons.push({code: 'disk_high', severity: 'warning'});
    }
    const uniqueReasons = new Map<string, {code: string; severity: string}>();
    for (const reason of reasons) {
      if (!uniqueReasons.has(reason.code)) uniqueReasons.set(reason.code, reason);
    }
    const list = [...uniqueReasons.values()].sort((a, b) => (rank[b.severity] || 0) - (rank[a.severity] || 0));
    for (const reason of list) {
      const level = reason.severity === 'critical' ? 'error' : reason.severity === 'warning' ? 'warn' : 'warn';
      addReason({id, name}, reason.code, reason.severity, level);
    }
    const worst = list[0];
    const severity = worst?.severity || (view.status === 'healthy' ? 'ok' : view.status === 'unknown' ? 'unknown' : 'warning');
    const level = severity === 'critical' ? 'error' : severity === 'ok' ? 'ok' : 'warn';
    if (severity === 'ok') healthy += 1;
    if (worst) alerts.push({level, server: name, serverId: id, code: worst.code, message: worst.code});
    serverStates.push({
      id, name,
      severity,
      level,
      status: view.status,
      availability: view.availability,
      stale: view.stale,
      updateAvailable: view.updateAvailable,
      reasons: list,
    });
  }
  serverStates.sort((a, b) => (rank[String(b.severity)] || 0) - (rank[String(a.severity)] || 0) || String(a.name).localeCompare(String(b.name)));
  const reasonGroups = [...groups.values()].sort((a, b) => (rank[b.severity] || 0) - (rank[a.severity] || 0) || b.count - a.count || a.code.localeCompare(b.code));
  const active = serverStates.length;
  const allHealthy = active > 0 && healthy === active && reasonGroups.length === 0 && sampleAt > 0 && now - sampleAt <= 15 * 60 * 1000;
  return {
    ok: reasonGroups.length === 0 && active > 0,
    allHealthy,
    online,
    offline,
    paused: pausedCount,
    workers,
    proxyIssues,
    healthy,
    active,
    counts: {healthy, warning: serverStates.filter((s) => s.severity === 'warning').length, critical: serverStates.filter((s) => s.severity === 'critical').length, unknown: serverStates.filter((s) => s.severity === 'unknown').length, paused: pausedCount},
    alerts,
    reasons: reasonGroups,
    serverStates,
    sampleAt: sampleAt || null,
    message: allHealthy ? `All ${active} servers are healthy` : reasonGroups.length ? `${reasonGroups.length} issue group(s) need attention` : active === 0 ? 'No active servers observed' : 'Health data is stale or incomplete',
  };
}

function activityTs(ts: number | undefined | null): number {
  if (!ts) return 0;
  return ts < 1e12 ? ts * 1000 : ts;
}

function folderAgentUrl(folder: { agent_url?: string; worker_id?: string }): string | undefined {
  if (folder.agent_url) return folder.agent_url;
  const id = folder.worker_id;
  if (!id) return undefined;
  return `https://cursor.com/agents#workerId=${id}`;
}

function aggregateRecentProjects(
  snapshots: Array<Record<string, unknown>>,
  kvRecent: RecentProject[],
  limit = 10,
): RecentProject[] {
  const fromSnapshots: RecentProject[] = [];
  for (const s of snapshots) {
    if (!s.online || s.paused) continue;
    const folders = (s.folders || []) as Array<{
      name: string;
      running?: boolean;
      touched_at?: number;
      touched_relative?: string;
      mtime?: number;
      agent_url?: string;
      worker_id?: string;
    }>;
    for (const f of folders) {
      fromSnapshots.push({
        serverId: String(s.id),
        serverName: String(s.name),
        serverUrl: String(s.url),
        project: f.name,
        touchedAt: activityTs(f.touched_at || f.mtime),
        running: f.running,
        agent_url: folderAgentUrl(f),
      });
    }
  }
  const merged = new Map<string, RecentProject>();
  const activeIds=new Set(snapshots.filter(s=>s.online&&!s.paused).map(s=>s.id));
  for (const item of [...kvRecent, ...fromSnapshots]) {
    if(!activeIds.has(item.serverId))continue;
    const key = `${item.serverId}:${item.project}`;
    const existing = merged.get(key);
    const itemTs = activityTs(item.touchedAt);
    const existingTs = existing ? activityTs(existing.touchedAt) : 0;
    if (!existing || itemTs > existingTs) {
      merged.set(key, { ...existing, ...item, touchedAt: Math.max(itemTs, existingTs) });
    } else if (item.agent_url || item.running !== undefined) {
      merged.set(key, {
        ...item,
        ...existing,
        touchedAt: existingTs,
        agent_url: item.agent_url || existing.agent_url,
        running: item.running ?? existing.running,
      });
    }
  }
  return [...merged.values()].sort((a, b) => activityTs(b.touchedAt) - activityTs(a.touchedAt)).slice(0, limit);
}

function publicHealth(h:any){
  const view = safeHealthView(h);
  return {
    status: view.status,
    severity: view.severity,
    availability: view.availability,
    reasons: view.reasons,
    updateAvailable: view.updateAvailable,
    stale: view.stale,
    checkedAt: view.checkedAt,
    certificate: { days_left: typeof h?.certificate?.days_left === 'number' ? h.certificate.days_left : null },
    disk: { percent: typeof h?.disk?.percent === 'number' ? h.disk.percent : null },
    checks: Array.isArray(h?.checks) ? h.checks.map((c:any) => ({ key: typeof c?.key === 'string' ? c.key.slice(0, 40) : 'unknown', status: typeof c?.status === 'string' ? c.status.slice(0, 20) : 'unknown', ...(typeof c?.value === 'number' && Number.isFinite(c.value) ? {value: c.value} : {}), ...(typeof c?.reason === 'string' && ['backup_disabled','backup_unconfigured','backup_no_run','backup_stale','backup_failed','backup_stalled','backup_incomplete','backup_running'].includes(c.reason) ? {reason: c.reason} : {}), ...(typeof c?.enabled === 'boolean' ? {enabled: c.enabled} : {}), ...(typeof c?.configured === 'boolean' ? {configured: c.configured} : {}) })) : [],
  };
}
function normalizeHealthEntry<T extends Record<string, any>>(entry: T): T {
  const view = snapshotHealthView(entry);
  const prev = (entry.health && typeof entry.health === 'object') ? entry.health as Record<string, unknown> : {};
  return {
    ...entry,
    health: {
      ...prev,
      status: view.status,
      severity: view.severity,
      availability: view.availability,
      reasons: view.reasons,
      updateAvailable: view.updateAvailable,
      stale: view.stale,
      checkedAt: view.checkedAt,
    },
  } as T;
}
async function filterSnapshotForActor(payload: Record<string, any>, actor: Actor | null | undefined, env?: Env): Promise<Record<string, any>> {
  if (!actor || actor.role === 'owner' || !env || !multiUserEnabled(env)) return payload;
  const grants = await getGrants(env, actor.userId);
  const servers = (Array.isArray(payload.servers) ? payload.servers : [])
    .filter((server: any) => canAccessServer(grants, String(server.id)))
    .map((server: any) => ({
      ...server,
      folders: (Array.isArray(server.folders) ? server.folders : []).filter((folder: any) =>
        canAccessProject(grants, String(server.id), String(folder?.name || ''), String(folder?.path || '')),
      ),
    }));
  const recentProjects = (Array.isArray(payload.recentProjects) ? payload.recentProjects : []).filter((item: any) =>
    canAccessProject(grants, String(item.serverId), String(item.project || '')),
  );
  const recentProjectsAll = (Array.isArray(payload.recentProjectsAll) ? payload.recentProjectsAll : []).filter((item: any) =>
    canAccessProject(grants, String(item.serverId), String(item.project || '')),
  );
  return {
    ...payload,
    servers,
    recentProjects,
    recentProjectsAll,
    overview: buildOverview(servers),
  };
}

async function snapshotOneServer(server: StoredServer, env?: Env) {
  const base = {
    id: server.id,
    name: server.name,
    url: server.url,
    lastAccessedAt: server.lastAccessedAt || server.addedAt,
    paused: Boolean(server.paused),
  };
  if (server.paused) {
    return pausedServerSnapshot(server);
  }
  try {
    const bundleRes = await proxyAgent(server, "/api/fleet/bundle", "GET", undefined, env);
    if (bundleRes.status === 401) {
      return { ...base, online: false, condition:"auth_required", error: "auth failed — re-authenticate this server", auth_required: true };
    }
    if (!bundleRes.ok) {
      return {
        ...base,
        online: false,
        condition:classify(bundleRes.status),error: bundleRedirectHint(bundleRes.status),
      };
    }
    const raw = await bundleRes.text();
    let bundle: {
      system?: Record<string, unknown>;
      features?: Record<string, boolean>;
      folders?: unknown[];
      history?: unknown[];
      version?: VersionInfo;
      proxy?: Record<string, unknown>;
      health?: Record<string, unknown>;
      agent?: Record<string, unknown>;
      opencode?: Record<string, unknown>;
    };
    try {
      bundle = JSON.parse(raw) as typeof bundle;
    } catch {
      return { ...base, online: false, condition:"unknown", error: "invalid JSON (response truncated?)" };
    }
    if(!bundle?.system||!Array.isArray(bundle.folders)|| (bundle.features && ['cursor_enabled','opencode_enabled'].some(k=>typeof bundle.features?.[k]!=='boolean')))return {...base,online:false,condition:'unknown',error:'Invalid bundle'};
    const system = bundle.system || {};
    const folders = (bundle.folders || []) as Array<Record<string, unknown>>;
    const cpu = system.cpu as { percent?: number; load_percent?: number; cores?: number; window_seconds?: number } | undefined;
    const memory = system.memory as {
      percent?: number;
      swap_percent?: number | null;
      swap_used_human?: string | null;
    } | undefined;
    const disk = system.disk_root as {
      percent?: number;
      used_human?: string;
      total_human?: string;
    } | undefined;
    const diskIo = system.disk_io as { busy_percent?: number | null } | undefined;
    const panel = system.panel as { running_workers?: number; project_count?: number; version?: string } | undefined;
    const hostname = system.hostname as string | undefined;
    const ip = system.ip as string | undefined;
    const rawHealth = bundle.health as { version?: unknown } | undefined;
    const checkoutVersion = bundle.version?.version || panel?.version || null;
    const runtimeVersion = typeof rawHealth?.version === "string" && rawHealth.version
      ? rawHealth.version
      : checkoutVersion;
    return {
      ...base,
      condition:classify(200,bundle.health),checked_at:Date.now(),features:bundle.features?{cursor_enabled:bundle.features.cursor_enabled,opencode_enabled:bundle.features.opencode_enabled}:undefined,
      online: true,
      version: runtimeVersion,
      checkout_version: checkoutVersion && runtimeVersion && checkoutVersion !== runtimeVersion ? checkoutVersion : null,
      hostname: hostname || null,
      ip: ip || null,
      proxy:{enabled:bundle.proxy?.enabled===true,listening:bundle.proxy?.listening===true},
      health:publicHealth(bundle.health),
      agent:{version:bundle.agent?.version},
      opencode:{
        version:bundle.opencode?.version,
        latest:bundle.opencode?.latest,
        update_available:bundle.opencode?.update_available===true,
        auto:bundle.opencode?.auto===true,
        web_version:bundle.opencode?.web_version,
        healthy:bundle.opencode?.healthy===true,
      },
      summary: {
        cpu: cpu?.percent ?? null,
        load_pct: cpu?.load_percent ?? null,
        cores: cpu?.cores ?? null,
        ram: memory?.percent ?? null,
        swap: memory?.swap_percent ?? null,
        disk: disk?.percent ?? null,
        disk_used: disk?.used_human ?? null,
        disk_total: disk?.total_human ?? null,
        disk_free: (disk as {free_human?: string} | undefined)?.free_human ?? null,
        disk_io: diskIo?.busy_percent ?? null,
        workers: panel?.running_workers ?? 0,
        projects: panel?.project_count ?? folders.length,
      },
      system:{cpu:{percent:cpu?.percent,load_percent:cpu?.load_percent,window_seconds:cpu?.window_seconds},memory:{percent:memory?.percent},disk_root:{percent:disk?.percent}},
      folders:folders.map(f=>({name:String(f.name),path:typeof f.path==='string'?f.path:undefined,running:f.running===true,ready:f.ready===true,mtime:f.mtime,touched_at:f.touched_at,touched_relative:f.touched_relative,mtime_relative:f.mtime_relative,worker_id:f.worker_id,opencode_path:typeof f.opencode_path==='string'?f.opencode_path:undefined})),
      history:[],
    };
  } catch (e) {
    return { ...base, online: false, condition:e instanceof RegistryError?e.message:"offline", error: e instanceof RegistryError ? e.message : "unreachable" };
  }
}

async function buildFleetSnapshot(kv: KVNamespace, env?: Env, actor?: Actor | null) {
  const servers = await readServers(kv, env);
  const snapshots = (await batch(servers, server => snapshotOneServer(server,env))).map((entry) => normalizeHealthEntry(entry as Record<string, any>));
  const sorted = sortSnapshotsByRecent(snapshots as Array<Record<string, any> & { id: string; lastAccessedAt?: number }>);
  const recentKv = await readRecentProjects(kv, env, actor);
  const recentProjects = aggregateRecentProjects(sorted, recentKv, 10);
  const overview = buildOverview(sorted);
  const payload = {
    servers: sorted,
    recentProjects,
    recentProjectsAll: aggregateRecentProjects(sorted, recentKv, 500),
    overview,
    at: Date.now(),
  };
  const memberView = Boolean(actor && env && multiUserEnabled(env) && actor.role !== 'owner');
  if (!memberView) await kv.put(KV_SNAPSHOT, JSON.stringify(payload));
  const redacted = redactCursorPayload(payload, env ? (await readFleetConfig(env)).cursorEnabled : false) as typeof payload;
  return memberView ? await filterSnapshotForActor(redacted, actor, env) as typeof payload : redacted;
}

async function readCachedSnapshot(kv: KVNamespace): Promise<Record<string, unknown> | null> {
  const raw = await kv.get(KV_SNAPSHOT);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return null;
  }
}

async function reconcileSnapshotWithRegistry(kv: KVNamespace, cached: Record<string, unknown> | null, env?: Env, actor?: Actor | null) {
  const registered = await readServers(kv, env);
  if (!cached) return buildFleetSnapshot(kv, env, actor);

  const registeredIds = new Set(registered.map((s) => s.id));
  const serverList = ((cached.servers as Array<Record<string, unknown>>) || []).filter((s) =>
    registeredIds.has(String(s.id)),
  );
  const cachedIds = new Set(serverList.map((s) => String(s.id)));

  for (const s of registered) {
    if (!cachedIds.has(s.id)) {
      serverList.push(
        s.paused
          ? pausedServerSnapshot(s)
          : {
              id: s.id,
              name: s.name,
              url: s.url,
              lastAccessedAt: s.lastAccessedAt || s.addedAt,
              online: false,
              paused: false,
              error: "pending refresh",
            },
      );
    }
  }

  for (let i = 0; i < serverList.length; i += 1) {
    const entry = serverList[i];
    const reg = registered.find((s) => s.id === String(entry.id));
    if(reg){Object.assign(entry,publicServer(reg));if(reg.paused)Object.assign(entry,pausedServerSnapshot(reg),{folders:[],condition:'paused'});}
    serverList[i] = normalizeHealthEntry(entry);
  }

  const sorted = sortSnapshotsByRecent(serverList as Array<{ id: string; lastAccessedAt?: number }>);
  const recentKv = await readRecentProjects(kv, env, actor);
  const payload = {
    servers: sorted,
    recentProjects: aggregateRecentProjects(sorted, recentKv, 10),
    recentProjectsAll: aggregateRecentProjects(sorted, recentKv, 500),
    overview: buildOverview(sorted),
    at: (cached.at as number) || Date.now(),
  };
  return filterSnapshotForActor(payload as Record<string, any>, actor, env);
}

async function buildFleetSnapshotFromCache(kv: KVNamespace, env?: Env, actor?: Actor | null) {
  const cached = await readCachedSnapshot(kv);
  const payload = await reconcileSnapshotWithRegistry(kv, cached, env, actor);
  const config = env ? await readFleetConfig(env) : { cursorEnabled: false };
  return redactCursorPayload(payload as Record<string, any>, config.cursorEnabled);
}

async function removeServerFromSnapshot(kv: KVNamespace, serverId: string) {
  const cached = await readCachedSnapshot(kv);
  if (!cached) return;
  const serverList = ((cached.servers as Array<Record<string, unknown>>) || []).filter(
    (s) => String(s.id) !== serverId,
  );
  const recentKv = await readRecentProjects(kv);
  const sorted = sortSnapshotsByRecent(serverList as Array<{ id: string; lastAccessedAt?: number }>);
  const payload = {
    servers: sorted,
    recentProjects: aggregateRecentProjects(sorted, recentKv, 10),
    recentProjectsAll: aggregateRecentProjects(sorted, recentKv, 500),
    overview: buildOverview(sorted),
    at: Date.now(),
  };
  await kv.put(KV_SNAPSHOT, JSON.stringify(payload));
}


async function refreshFleetServer(kv: KVNamespace, serverId: string, persist = false, env?: Env, actor?: Actor | null) {
  const servers = await readServers(kv, env);
  const server = servers.find((s) => s.id === serverId);
  if (!server) return { error: "server not found" };
  if (actor && env && multiUserEnabled(env) && actor.role !== 'owner') {
    const grants = await getGrants(env, actor.userId);
    if (!canAccessServer(grants, serverId)) return { error: "server not found" };
  }

  const snapshot = server.paused ? pausedServerSnapshot(server) : await snapshotOneServer(server, env);
  const cached = (await readCachedSnapshot(kv)) || {
    servers: [],
    recentProjects: [],
    recentProjectsAll: [],
    overview: { ok: true, online: 0, offline: 0, workers: 0, proxyIssues: 0, alerts: [] },
    at: 0,
  };
  const serverList = ((cached.servers as Array<Record<string, unknown>>) || []).map((entry) => normalizeHealthEntry(entry));
  const idx = serverList.findIndex((s) => s.id === serverId);
  if (idx >= 0) serverList[idx] = normalizeHealthEntry(snapshot);
  else serverList.push(normalizeHealthEntry(snapshot));

  const sorted = sortSnapshotsByRecent(serverList as Array<{ id: string; lastAccessedAt?: number }>);
  const recentKv = await readRecentProjects(kv, env, actor);
  const payload = {
    servers: sorted,
    recentProjects: aggregateRecentProjects(sorted, recentKv, 10),
    recentProjectsAll: aggregateRecentProjects(sorted, recentKv, 500),
    overview: buildOverview(sorted),
    at: Date.now(),
  };
  const memberView = Boolean(actor && env && multiUserEnabled(env) && actor.role !== 'owner');
  if (persist && !memberView) {
    await kv.put(KV_SNAPSHOT, JSON.stringify(payload));
  }
  const config = env ? await readFleetConfig(env) : { cursorEnabled: false };
  let response = redactCursorPayload(payload as Record<string, any>, config.cursorEnabled);
  if (memberView) response = await filterSnapshotForActor(response, actor, env);
  const responseServer = (response.servers as Array<Record<string, unknown>> | undefined)?.find((s) => s.id === serverId) || snapshot;
  return { server: responseServer, snapshot: response };
}

function writeFailureCode(status: number, data?: Record<string, unknown> | null): { code: string; retryable: boolean } {
  if (status === 401) return { code: "auth_required", retryable: false };
  if (status === 403) return { code: "insufficient_role", retryable: false };
  if (status === 404) return { code: "unsupported", retryable: false };
  if (status === 409) return { code: "disabled", retryable: false };
  if (status === 429) return { code: "throttled", retryable: true };
  if (status === 503) {
    return { code: data?.code === "maintenance" ? "maintenance" : "unavailable", retryable: true };
  }
  if (status === 408 || status === 504) return { code: "timeout", retryable: true };
  if (status >= 500) return { code: "unavailable", retryable: true };
  return { code: "failed", retryable: false };
}

async function pushTargets(env: Env, ids: string[], path:string, body:object) {
  const servers=await readServers(env.KV,env);
  const sync = path === SETTINGS_SYNC_PATH;
  return batch(ids,async id=>{
    const s=servers.find(x=>x.id===id);
    const base={server:s?.name||id,id,ok:false};
    if(!s)return {...base,error:'Unavailable',step:'registry',code:'unavailable',retryable:false};
    if(s.paused)return sync
      ? {...base,error:capabilityErrorText('paused'),step:'registry',code:'paused',retryable:false}
      : {...base,error:'Unavailable'};
    if(sync){
      const cap=await checkTargetCapability(s, proxyAgent, env);
      if(!cap.ok)return {
        ...base,
        step:cap.step,
        code:cap.code,
        ...(cap.status!==undefined?{status:cap.status}:{}),
        retryable:cap.retryable,
        ...(cap.version!==undefined?{version:cap.version}:{}),
        ...(cap.enabled!==undefined?{enabled:cap.enabled}:{}),
        error:capabilityErrorText(cap.code),
      };
    }
    try{
      const response=await proxyAgent(s,path,'POST',body,env);
      if(!sync){
        const data=await readJsonSafe(response) as {ok?:boolean}|null;
        const ok=response.status===200&&!!data&&typeof data==='object'&&data.ok===true;
        return {...base,ok,status:response.status,error:ok?undefined:response.status===401?'Sign in required':'Check destination'};
      }
      const data=await readJsonObject(response);
      if(!data)return {...base,step:'write',code:'unknown_outcome',status:response.status,retryable:false,error:'Unknown outcome — verify destination'};
      const expected=Object.keys(body).filter(k=>k!=='version'&&k!=='request_id'&&(k!=='restart_serve'||(body as {restart_serve?:boolean}).restart_serve===true));
      const applied=Array.isArray(data.applied)
        ? data.applied.filter((item): item is string=>typeof item==='string')
        : [];
      const errors=Array.isArray(data.errors)
        ? data.errors.filter((item): item is string=>typeof item==='string')
        : [];
      const covered=expected.every(item=>applied.includes(item));
      if(response.status===200&&data.ok===true&&covered&&!errors.length){
        return {...base,ok:true,step:'write',code:'applied',status:response.status,retryable:false,applied};
      }
      if(response.status===207||(response.ok&&data.ok===true&&(!covered||errors.length))){
        const partial=response.status===207||applied.length>0;
        return {
          ...base,
          ok:false,
          step:'write',
          code:partial?'partial':'failed',
          status:response.status,
          retryable:true,
          ...(applied.length?{applied}:{}),
          error:partial?'Partially applied':'Check destination',
        };
      }
      if(response.ok&&(data.ok===false||errors.length)&&applied.length>0){
        return {...base,ok:false,step:'write',code:'partial',status:response.status,retryable:true,applied,error:'Partially applied'};
      }
      const failure=writeFailureCode(response.status,data);
      return {
        ...base,
        ok:false,
        step:'write',
        code:failure.code,
        status:response.status,
        retryable:failure.retryable,
        ...(applied.length?{applied}:{}),
        error:capabilityErrorText(failure.code),
      };
    }catch(error){
      return {
        ...base,
        step:'write',
        code:'unknown_outcome',
        retryable:false,
        error:'Unknown outcome — verify destination',
      };
    }
  });
}
function pushSharedToServers(kv:KVNamespace,payload:SyncPayload,ids:string[],restart:boolean,env:Env,requestId?:string){
  return pushTargets(env,ids,'/api/settings/sync',{...payload,restart_serve:restart,request_id:requestId||crypto.randomUUID().replaceAll('-','')});
}

async function pullSharedFromServer(kv: KVNamespace, serverId: string, env: Env) {
  const servers = (await readServers(kv, env));
  const server = servers.find((s) => s.id === serverId);
  if (!server || server.paused) return { error: "unavailable source" };
  try {
    const res = await proxyAgent(server, "/api/settings/sync", "GET", undefined, env);
    const data = (await readJsonSafe(res)) as Record<string, unknown>;
    if (!res.ok || data?.version !== 2 || data.enabled===false) return { error: `Incompatible source or access denied (${res.status})` };
    const credentials = Array.isArray(data.opencode_credentials)
      ? (data.opencode_credentials as SharedCredential[])
      : [];
    const payload: SyncPayload = {
      version: 2,
      opencode_secrets: (data.opencode_secrets || {}) as Record<string, string>,
      opencode_json: (data.opencode_json || {}) as Record<string, unknown>,
      model_store: (data.model_store || {}) as Record<string, unknown>,
      opencode_credentials: credentials,
    };
    const warning =
      typeof data.opencode_credentials_error === "string" && data.opencode_credentials_error
        ? "Accounts unavailable — check source"
        : undefined;
    return { payload, source: server.name, ...(warning ? { warning } : {}) };
  } catch (e) {
    return { error: "Source unavailable" };
  }
}

function serverUrlFor(server: StoredServer): string {
  return server.url.replace(/\/$/, "");
}

async function issueLoginResponse(
  request: Request,
  env: Env,
  data: { remember_device?: unknown; device_label?: unknown },
  extra: Record<string, unknown> = {},
): Promise<Response> {
  const remember = data?.remember_device === true;
  if (remember) {
    const device = await createDeviceSession(env, request, String(data?.device_label || "Personal device"));
    if (!device) return json({ error: "Agent Inbox storage is not configured", code: "inbox_unconfigured" }, 503);
    const response = json({ ok: true, remembered: true, ...extra });
    for (const cookie of device.cookies) response.headers.append("Set-Cookie", cookie);
    return response;
  }
  const token = await createFleetSession(request, env);
  const response = json({ ok: true, ...extra });
  response.headers.append("Set-Cookie", sessionCookie(request, token));
  return response;
}

async function handleApi(request: Request, env: Env, url: URL, ctx?: ExecutionContext): Promise<Response> {
  const path = url.pathname;

  // Machine-to-machine ingest is authenticated by its own HMAC contract and
  // must never pass through the browser session gate.
  if (path === "/api/agent-inbox/v1/events") return handleInboxIngest(request, env, ctx);
  if (path === "/api/agent-inbox/v1/presence") return handlePresenceIngest(request, env);
  if (path === "/api/agent-inbox/v1/diagnostics") return handleInboxDiagnostics(request, env);
  if (path === "/api/agent-inbox/v1/validate-grant") return handleGrantValidation(request, env);

  if (multiUserEnabled(env) && path.startsWith("/api/auth/device/")) {
    return json({ error: "Trusted device login is not available in multi-user mode yet", code: "device_auth_unavailable" }, 409);
  }

  // Trusted-device refresh/logout authenticate with dedicated rolling cookies.
  if (path === "/api/auth/device/refresh" && request.method === "POST") {
    if (!sameOriginRequest(request)) return json({ error: "cross-origin request rejected" }, 403);
    const refreshed = await refreshDeviceSession(env, request);
    if (!refreshed.ok) {
      const response = json({ error: refreshed.code, code: refreshed.code }, refreshed.status);
      for (const cookie of clearDeviceCookies(request)) response.headers.append("Set-Cookie", cookie);
      return response;
    }
    const response = json({ ok: true, replayed: Boolean(refreshed.replayedGrace) });
    for (const cookie of refreshed.cookies) response.headers.append("Set-Cookie", cookie);
    return response;
  }
  if (path === "/api/auth/device/logout" && request.method === "POST") {
    if (!sameOriginRequest(request)) return json({ error: "cross-origin request rejected" }, 403);
    await revokeCurrentDevice(request, env);
    const response = json({ ok: true });
    for (const cookie of clearDeviceCookies(request)) response.headers.append("Set-Cookie", cookie);
    return response;
  }
  if (path === "/api/auth/device/status" && request.method === "GET") {
    return json({ device: Boolean(await getDeviceContext(request, env)) });
  }

  if (path === "/api/version" && request.method === "GET") {
    const version = await getActiveFleetVersion(env.KV);
    return json(version);
  }

  let actor: Actor | null = null;
  let actorUser: UserRecord | null = null;
  if (multiUserEnabled(env)) {
    if (path === "/api/setup/status" && request.method === "GET") return json({ needs_password: false, multiuser: true });
    if (path === "/api/setup" && request.method === "POST") return json({ error: "Multi-user bootstrap is operator-controlled", code: "bootstrap_required" }, 403);
    if (path === "/api/login" && request.method === "POST") {
      if (!sameOriginRequest(request)) return json({ error: "cross-origin request rejected" }, 403);
      return multiLogin(request, env, await request.json().catch(() => ({})));
    }
    if (path === "/api/login/totp" && request.method === "POST") {
      if (!sameOriginRequest(request)) return json({ error: "cross-origin request rejected" }, 403);
      return multiLoginTotp(request, env, await request.json().catch(() => ({})));
    }
    if (path === "/api/invite" && request.method === "POST") {
      if (!sameOriginRequest(request)) return json({ error: "cross-origin request rejected" }, 403);
      return multiInvite(request, env);
    }
    if (path === "/api/invite/totp" && request.method === "POST") {
      if (!sameOriginRequest(request)) return json({ error: "cross-origin request rejected" }, 403);
      return multiInviteTotp(request, env, await request.json().catch(() => ({})));
    }
    if (path === "/api/bootstrap" && request.method === "POST") {
      if (!sameOriginRequest(request)) return json({ error: "cross-origin request rejected" }, 403);
      return bootstrapOwner(env, request);
    }
    if (path.startsWith("/api/auth/device/")) return json({ error: "Trusted device login is not available in multi-user mode yet", code: "device_auth_unavailable" }, 409);
    if (!['GET','HEAD'].includes(request.method) && !sameOriginRequest(request)) return json({error:'cross-origin request rejected'},403);
    const resolved = await resolveActor(request, env);
    if ('error' in resolved) return resolved.error;
    actor = resolved.actor;
    actorUser = resolved.user;
    if (path === "/api/me" && request.method === "GET") return multiMe(env, actor, actorUser);
    if (path === "/api/me/password" && request.method === "POST") return multiChangePassword(request, env, actor, actorUser, await request.json().catch(() => ({})));
    if (path === "/api/me/sessions" && request.method === "GET") return multiMeSessions(env, actor);
    const meSessionMatch = path.match(/^\/api\/me\/sessions\/([^/]+)\/revoke$/);
    if (meSessionMatch && request.method === "POST") return multiMeRevokeSession(env, actor, decodeURIComponent(meSessionMatch[1]));
    if (path === "/api/me/totp/begin" && request.method === "POST") return multiTotpBegin(env, actor, actorUser, await request.json().catch(() => ({})));
    if (path === "/api/me/totp/enable" && request.method === "POST") return multiTotpEnable(env, actor, actorUser, await request.json().catch(() => ({})));
    if (path === "/api/logout" && request.method === "POST") return multiLogout(request, env, actor);
    if (path === "/api/auth/password" || path === "/api/auth/totp" || path.startsWith("/api/auth/totp/") || path === "/api/setup" || path === "/api/setup/status") {
      return json({ error: "Legacy authentication is disabled in multi-user mode", code: "legacy_auth_disabled" }, 403);
    }
    const action = actionForRoute(request.method, path);
    if (!authorizeAction(actor, action)) return json({ error: "forbidden", code: "forbidden" }, 403);
    if (path === "/api/fleet/roles" || path.startsWith("/api/fleet/users") || path === "/api/fleet/audit") {
      return multiUsersApi(env, request, url, actor, async (userId) => {
          const servers = await readServers(env.KV, env);
          await batch(servers, async (server) => {
            try { await proxyAgent(server, "/api/fleet/scoped-launch/revoke", "POST", { user_id: userId }, env); } catch { /* best effort; local sessions may already be gone */ }
          });
        });
    }
  }

  if (path === "/api/update/check" && request.method === "GET") {
    const local = await getActiveFleetVersion(env.KV);
    try {
      const remote = await fetchRemoteFleetVersion();
      return json({
        local,
        remote,
        update_available: versionIsNewer(remote.version, local.version),
      });
    } catch (e) {
      return json({
        local,
        remote: null,
        update_available: false,
        error: String(e),
      });
    }
  }

  if (path === "/api/login" && request.method === "POST") {
    if (!sameOriginRequest(request)) return json({ error: "cross-origin request rejected" }, 403);
    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    if (await env.KV.get(`fleet_lock:${ip}`)) {
      return json({ error: "too many failed attempts — try again in 5 minutes", retry_after: 300 }, 429);
    }
    const data = (await request.json().catch(() => ({}))) as {
      password?: string; totp?: string; login_token?: string;
      remember_device?: boolean; device_label?: string;
    };
    if (!(await fleetPasswordConfigured(env.KV, env))) {
      return json({ error: "setup required", needs_password: true }, 403);
    }

    // Step 2 of a TOTP login: the password step already succeeded and minted a
    // short-lived login_token; the code completes the sign-in.
    if (data.login_token) {
      const consumed = await consumeLoginToken(env, String(data.login_token));
      if (!consumed) return json({ error: "login expired — start again with your password", code: "login_expired" }, 401);
      const totpRecord = await readFleetTotp(env);
      if (!(await fleetTotpEnabled(env))) {
        return json({ error: "authenticator is not enabled", code: "totp_disabled" }, 400);
      }
      if (!(await verifyTotpCode(totpRecord.secret, String(data.totp || "")))) {
        return json({ error: "invalid authenticator code", totp_required: true }, 401);
      }
      return issueLoginResponse(request, env, data, { totp: true });
    }

    const password = data.password || "";
    const result = await verifyFleetPassword(env.KV, env, password);
    if (!result.ok) {
      const now = Date.now();
      const entry = loginAttempts.get(ip) || { count: 0, first: now };
      if (now - entry.first > 300_000) {
        entry.count = 0;
        entry.first = now;
      }
      entry.count += 1;
      loginAttempts.set(ip, entry);
      if (entry.count >= 10) {
        loginAttempts.delete(ip);
        await env.KV.put(`fleet_lock:${ip}`, "1", { expirationTtl: 300 });
        return json({ error: "too many failed attempts — try again in 5 minutes", retry_after: 300 }, 429);
      }
      return json({ error: "wrong password", attempts_left: 10 - entry.count }, 401);
    }
    loginAttempts.delete(ip);
    if (result.legacy) await writeFleetPassword(env.KV, password);
    if (await fleetTotpEnabled(env)) {
      // Do not open a session until the authenticator code is verified.
      const loginToken = await createLoginToken(env);
      return json({ ok: false, totp_required: true, login_token: loginToken }, 401);
    }
    return issueLoginResponse(request, env, data);
  }

  if (path === "/api/login/totp" && request.method === "POST") {
    if (!sameOriginRequest(request)) return json({ error: "cross-origin request rejected" }, 403);
    const data = (await request.json().catch(() => ({}))) as {
      login_token?: string; totp?: string; remember_device?: boolean; device_label?: string;
    };
    const consumed = await consumeLoginToken(env, String(data.login_token || ""));
    if (!consumed) return json({ error: "login expired — start again with your password", code: "login_expired" }, 401);
    const totpRecord = await readFleetTotp(env);
    if (!(await verifyTotpCode(totpRecord.secret, String(data.totp || "")))) {
      return json({ error: "invalid authenticator code", totp_required: true }, 401);
    }
    return issueLoginResponse(request, env, data, { totp: true });
  }

  if (path === "/api/logout" && request.method === "POST") {
    await revokeFleetSession(request, env);
    await revokeCurrentDevice(request, env);
    const response = json({ ok: true });
    response.headers.append("Set-Cookie", sessionCookie(request, "", 0));
    for (const cookie of clearDeviceCookies(request)) response.headers.append("Set-Cookie", cookie);
    return response;
  }

  if (path === "/api/setup/status" && request.method === "GET") {
    const configured = await fleetPasswordConfigured(env.KV, env);
    return json({ needs_password: !configured });
  }

  if (path === "/api/setup" && request.method === "POST") {
    if (!sameOriginRequest(request)) return json({ error: "cross-origin request rejected" }, 403);
    if (await fleetPasswordConfigured(env.KV, env)) {
      return json({ error: "already configured" }, 403);
    }
    const data = (await request.json().catch(() => ({}))) as { password?: string };
    const password = (data.password || "").trim();
    if (password.length < 8) {
      return json({ error: "password must be at least 8 characters" }, 400);
    }
    await writeFleetPassword(env.KV, password);
    const token = await createFleetSession(request, env);
    const response = json({ ok: true });
    response.headers.append("Set-Cookie", sessionCookie(request, token));
    return response;
  }

  if(!['GET','HEAD'].includes(request.method)&&!sameOriginRequest(request))return json({error:'cross-origin request rejected'},403);
  if (!multiUserEnabled(env)) {
    const authErr = await requireFleetAuth(request, env);
    if (authErr) return authErr;
  }

  if (path === "/api/fleet/config" && request.method === "GET") {
    return json({ config: await readFleetConfig(env) });
  }
  if (path === "/api/fleet/config" && (request.method === "POST" || request.method === "PUT")) {
    if (!sameOriginRequest(request)) return json({ error: "cross-origin request rejected" }, 403);
    const data = (await request.json().catch(() => ({}))) as { cursorEnabled?: unknown };
    if (typeof data.cursorEnabled !== "boolean") return json({ error: "cursorEnabled must be boolean" }, 400);
    await writeFleetConfig(env, { cursorEnabled: data.cursorEnabled }, "fleet");
    return json({ ok: true, config: await readFleetConfig(env) });
  }

  if (path.startsWith("/api/fleet/inbox")) {
    const response = await handleInboxApi(request, env, url, ctx, { proxyAgent }, actor);
    if (response) return response;
  }

  // ---- dashboard security: password change + authenticator (TOTP) -----------
  if (path === "/api/auth/status" && request.method === "GET") {
    const record = await readFleetTotp(env);
    return json({ totp_enabled: Boolean(record.enabled && record.secret), totp_pending: Boolean(record.pending) });
  }

  if (path === "/api/auth/password" && request.method === "POST") {
    if (!sameOriginRequest(request)) return json({ error: "cross-origin request rejected" }, 403);
    const data = (await request.json().catch(() => ({}))) as {
      current_password?: string;
      new_password?: string;
      totp?: string;
    };
    const current = String(data.current_password || "");
    const next = String(data.new_password || "").trim();
    if (!(await verifyFleetPassword(env.KV, env, current)).ok) {
      return json({ error: "wrong current password" }, 401);
    }
    if (await fleetTotpEnabled(env)) {
      const record = await readFleetTotp(env);
      if (!(await verifyTotpCode(record.secret, String(data.totp || "")))) {
        return json({ error: "invalid authenticator code", totp_required: true }, 401);
      }
    }
    if (next.length < 8) return json({ error: "password must be at least 8 characters" }, 400);
    await writeFleetPassword(env.KV, next);
    const revoked = await revokeAllSecuritySessions(env);
    await notifyFleet(
      await readNotifyConfig(env.KV),
      "info",
      "Fleet password changed",
      "The Fleet dashboard password was changed; other sessions were signed out.",
    );
    return json({ ok: true, revoked_sessions: revoked });
  }

  if (path === "/api/auth/totp/status" && request.method === "GET") {
    const record = await readFleetTotp(env);
    return json({ enabled: Boolean(record.enabled && record.secret), pending: Boolean(record.pending) });
  }

  if (path === "/api/auth/totp/begin" && request.method === "POST") {
    if (!sameOriginRequest(request)) return json({ error: "cross-origin request rejected" }, 403);
    const record = await readFleetTotp(env);
    if (record.enabled && record.secret) {
      return json({ error: "authenticator already enabled" }, 400);
    }
    const secret = record.pending || generateTotpSecret();
    record.pending = secret;
    await writeFleetTotp(env, record);
    const host = new URL(request.url).hostname;
    return json({ secret, otpauth_uri: provisioningUri(secret, host) });
  }

  if (path === "/api/auth/totp/enable" && request.method === "POST") {
    if (!sameOriginRequest(request)) return json({ error: "cross-origin request rejected" }, 403);
    const data = (await request.json().catch(() => ({}))) as { code?: string };
    const record = await readFleetTotp(env);
    if (!record.pending) return json({ error: "start the authenticator setup first" }, 400);
    if (!(await verifyTotpCode(record.pending, String(data.code || "")))) {
      return json({ error: "invalid authenticator code" }, 401);
    }
    record.secret = record.pending;
    record.pending = "";
    record.enabled = true;
    await writeFleetTotp(env, record);
    // Signing in now needs a fresh code: sign every session and trusted device out.
    const revoked = await revokeAllSecuritySessions(env);
    const response = json({ ok: true, revoked_sessions: revoked });
    response.headers.append("Set-Cookie", sessionCookie(request, "", 0));
    for (const cookie of clearDeviceCookies(request)) response.headers.append("Set-Cookie", cookie);
    return response;
  }

  if (path === "/api/auth/totp/disable" && request.method === "POST") {
    if (!sameOriginRequest(request)) return json({ error: "cross-origin request rejected" }, 403);
    const data = (await request.json().catch(() => ({}))) as { password?: string; code?: string };
    if (!(await verifyFleetPassword(env.KV, env, String(data.password || ""))).ok) {
      return json({ error: "wrong password" }, 401);
    }
    const record = await readFleetTotp(env);
    if (!(await verifyTotpCode(record.secret, String(data.code || "")))) {
      return json({ error: "invalid authenticator code", totp_required: true }, 401);
    }
    record.enabled = false;
    record.secret = "";
    record.pending = "";
    await writeFleetTotp(env, record);
    const revoked = await revokeAllSecuritySessions(env);
    const response = json({ ok: true, revoked_sessions: revoked });
    response.headers.append("Set-Cookie", sessionCookie(request, "", 0));
    for (const cookie of clearDeviceCookies(request)) response.headers.append("Set-Cookie", cookie);
    return response;
  }

  if (path === "/api/update/apply" && request.method === "POST") {
    try {
      const version = await applyFleetUiUpdate(env.KV);
      return json({ status: "updated", version });
    } catch (e) {
      return json({ error: String(e) }, 500);
    }
  }

  if (path === "/api/notifications" && request.method === "GET") {
    const delivery=await batch(await readServers(env.KV,env),async s=>({name:s.name,results:JSON.parse(await env.KV.get(`${KV_HEALTH_STATE}:${s.id}`)||'{}').lastDelivery}));
    return json({ config: publicNotifyConfig(await readNotifyConfig(env.KV)),delivery });
  }

  if (path === "/api/notifications" && request.method === "POST") {
    const current = await readNotifyConfig(env.KV);
    const data = (await request.json().catch(() => ({}))) as Partial<FleetNotifyConfig>;
    const next: FleetNotifyConfig = {
      ...current,
      ...data,
      events: { ...current.events, ...(data.events || {}) },
      channels: {
        webhook: { ...current.channels.webhook, ...(data.channels?.webhook || {}) },
        telegram: { ...current.channels.telegram, ...(data.channels?.telegram || {}) },
      },
    };
    if (!next.channels.webhook.url && next.channels.webhook.enabled) {
      return json({ error: "webhook url required" }, 400);
    }
    if (!next.channels.webhook.secret) next.channels.webhook.secret = current.channels.webhook.secret;
    if (!next.channels.telegram.bot_token) next.channels.telegram.bot_token = current.channels.telegram.bot_token;
    await env.KV.put(KV_NOTIFY, JSON.stringify(next));
    return json({ ok: true, config: publicNotifyConfig(next) });
  }

  if (path === "/api/notifications/test" && request.method === "POST") {
    const config = await readNotifyConfig(env.KV);
    const delivery=await notifyFleet({...config,min_severity:'info'},'info','AgentControl Fleet test','Delivery test');
    const ok=Object.keys(delivery).length>0&&Object.values(delivery).every(d=>d.ok);
    return json({ok,delivery,error:ok?undefined:'No delivery or channel failed'},ok?200:502);
  }

  const healthHistoryMatch = path.match(/^\/api\/fleet\/health\/([^/]+)$/);
  if (healthHistoryMatch && request.method === "GET") {
    if (actor && multiUserEnabled(env) && actor.role !== 'owner') {
      const grants = await getGrants(env, actor.userId);
      if (!canAccessServer(grants, healthHistoryMatch[1])) return json({ error: "not found" }, 404);
    }
    const stateRaw = await env.KV.get(`${KV_HEALTH_STATE}:${healthHistoryMatch[1]}`);
    let stateHistory: unknown[] | null = null;
    try { const parsed = stateRaw ? JSON.parse(stateRaw) : null; if (Array.isArray(parsed?.history)) stateHistory = parsed.history; } catch { /* legacy read below */ }
    if (stateHistory) return json({ points: stateHistory });
    const raw = await env.KV.get(KV_HEALTH_PREFIX + healthHistoryMatch[1]);
    return json({ points: raw ? JSON.parse(raw) : [] });
  }

  if (path === "/api/servers" && request.method === "GET") {
    let servers = await readServers(env.KV, env);
    if (actor && multiUserEnabled(env) && actor.role !== 'owner') {
      const grants = await getGrants(env, actor.userId);
      servers = servers.filter((server) => canAccessServer(grants, server.id));
    }
    return json({ servers: servers.map(publicServer) });
  }

  if (path === "/api/servers" && request.method === "POST") {
    const data = (await request.json()) as { name?: string; url?: string; password?: string; totp?: string };
    const name = (data.name || "").trim();
    const password = (data.password || "").trim();
    const totp = (data.totp || "").trim();
    if (!name || !password) return json({ error: "name and password required" }, 400);
    let baseUrl: string;
    try {
      baseUrl = normalizeUrl(data.url || "");
    } catch (e) {
      return json({ error: String(e) }, 400);
    }

    const result = await addOrReauthServer({ id: "", name, url: baseUrl, password, addedAt: 0 }, password, totp, env);
    if (!result.ok) return json(result.payload, result.status);
    const entry: StoredServer = {
      id: crypto.randomUUID(),
      name,
      url: result.url,
      password: result.storedPassword,
      credential: result.credential,
      credentialType: result.credentialType,
      addedAt: Date.now(),
      lastAccessedAt: Date.now(),
    };
    const servers = await readServers(env.KV, env);
    const duplicate = findDuplicateServer(servers, name, baseUrl);
    if (duplicate) {
      return json(
        {
          error: "A server with this name or URL is already registered",
          server: publicServer(duplicate),
        },
        409,
      );
    }
    servers.push(entry);
    await saveServer(env, servers,entry.id,'create');
    await recordAudit(env, actor?.userId || "legacy", "server.add", { serverId: entry.id, result: "ok" });
    const refreshed = await refreshFleetServer(env.KV, entry.id, true, env);
    if ("error" in refreshed) {
      return json({ server: publicServer(entry), warning: "saved but snapshot refresh failed" });
    }
    return json({ server: publicServer(entry), snapshot: refreshed.snapshot });
  }

  // Re-authenticate an existing server (password + TOTP when the panel needs it).
  const reauthMatch = path.match(/^\/api\/servers\/([^/]+)\/auth$/);
  if (reauthMatch && request.method === "POST") {
    if (!sameOriginRequest(request)) return json({ error: "cross-origin request rejected" }, 403);
    const data = (await request.json().catch(() => ({}))) as { password?: string; totp?: string };
    const servers = await readServers(env.KV, env);
    const server = servers.find((s) => s.id === reauthMatch[1]);
    if (!server) return json({ error: "server not found" }, 404);
    const password = (data.password || "").trim();
    if (!password) return json({ error: "password required" }, 400);
    const result = await addOrReauthServer(server, password, (data.totp || "").trim(), env);
    if (!result.ok) return json(result.payload, result.status);
    server.url = result.url;
    server.password = result.storedPassword;
    server.credential = result.credential;
    server.credentialType = result.credentialType;
    server.authRequired = false;
    await saveServer(env,servers,server.id,'auth');
    await recordAudit(env, actor?.userId || "legacy", "server.reauth", { serverId: server.id, result: "ok" });
    const refreshed = await refreshFleetServer(env.KV, server.id, true, env);
    if ("error" in refreshed) return json({ ok: true, server: publicServer(server) });
    return json({ ok: true, server: publicServer(server), snapshot: refreshed.snapshot });
  }

  const deleteMatch = path.match(/^\/api\/servers\/([^/]+)$/);
  if (deleteMatch && request.method === "DELETE") {
    const id = deleteMatch[1];
    await saveServer(env,await readServers(env.KV,env),id,'delete');
    await removeServerFromSnapshot(env.KV, id);
    await recordAudit(env, actor?.userId || "legacy", "server.delete", { serverId: id, result: "ok" });
    return json({ ok: true });
  }

  const pauseMatch = path.match(/^\/api\/servers\/([^/]+)\/pause$/);
  if (pauseMatch && request.method === "POST") {
    const id = pauseMatch[1];
    const data = (await request.json().catch(() => ({}))) as { paused?: boolean };
    const servers = await readServers(env.KV, env);
    const idx = servers.findIndex((s) => s.id === id);
    if (idx < 0) return json({ error: "server not found" }, 404);
    const nextPaused = data.paused !== undefined ? Boolean(data.paused) : !servers[idx].paused;
    servers[idx].paused = nextPaused;
    await saveServer(env,servers,id,'metadata');
    await recordAudit(env, actor?.userId || "legacy", nextPaused ? "server.pause" : "server.resume", { serverId: id, result: "ok" });
    const refreshed = await refreshFleetServer(env.KV, id, true, env);
    if ("error" in refreshed) {
      return json({ ok: true, server: publicServer(servers[idx]) });
    }
    return json({ ok: true, server: publicServer(servers[idx]), snapshot: refreshed.snapshot });
  }

  if (path === "/api/servers/touch" && request.method === "POST") {
    const data = (await request.json().catch(() => ({}))) as { serverId?: string };
    const serverId = String(data.serverId || "").trim();
    if (!serverId) return json({ error: "serverId required" }, 400);
    await touchServerAccess(env.KV, serverId, env);
    return json({ ok: true });
  }

  if (path === "/api/fleet/snapshot" && request.method === "GET") {
    return json(await buildFleetSnapshot(env.KV, env, actor));
  }

  if (path === "/api/fleet/cache" && request.method === "GET") {
    const cached = await buildFleetSnapshotFromCache(env.KV, env, actor);
    return json({ ...cached, cached: true });
  }

  const serverRefreshMatch = path.match(/^\/api\/fleet\/server\/([^/]+)$/);
  if (serverRefreshMatch && request.method === "GET") {
    const serverId = serverRefreshMatch[1];
    const persist = url.searchParams.get("persist") === "1";
    const result = await refreshFleetServer(env.KV, serverId, persist, env, actor);
    if ("error" in result) return json(result, 404);
    return json(result);
  }

  const legacyBootstrapMatch = path.match(/^\/api\/fleet\/([^/]+)\/legacy-bootstrap$/);
  if (legacyBootstrapMatch && request.method === "POST") {
    if (actor && multiUserEnabled(env) && actor.role !== "owner") return json({ error: "forbidden" }, 403);
    const serverId = legacyBootstrapMatch[1];
    const server = (await readServers(env.KV, env)).find((s) => s.id === serverId);
    if (!server) return json({ error: "Unknown server" }, 404);
    if (server.paused) return json({ error: "Server is paused", code: "paused" }, 409);
    try {
      const probe = await proxyAgent(server, "/api/update/status?runtime=1", "GET", undefined, env, 15000);
      const status = await probe.json().catch(() => ({})) as Record<string, unknown>;
      if (probe.ok && status.protocol === 2) {
        return json({ error: "Panel already supports isolated updates", code: "already_supported" }, 409);
      }
    } catch { /* the terminal attempt below reports the actionable failure */ }
    const result = await legacyBootstrap(server, env);
    await recordAudit(env, actor?.userId || "legacy", "panel.legacy_bootstrap", {
      serverId, result: result.ok ? "started" : "failed",
    });
    if (!result.ok) return json({ error: result.error, code: result.code }, result.status);
    return json({ ok: true, status: "started", serverId }, 202);
  }
  if (path === "/api/fleet/opencode/readiness" && request.method === "GET") {
    let servers: StoredServer[] = [];
    try { servers = await readServers(env.KV, env); } catch { return json({ ok: false, error: 'registry_error', servers: [] }, 502); }
    const results = await batch(servers, async (server) => {
      const base = { id: server.id, name: server.name, paused: Boolean(server.paused) };
      if (server.paused) return { ...base, eligible: false, reason: 'paused', data: null };
      try {
        const res = await proxyAgent(server, '/api/opencode/versions?refresh=1', 'GET', undefined, env, 20000);
        const body = await res.json().catch(() => null) as Record<string, any> | null;
        if (!res.ok || !body || typeof body !== 'object') return { ...base, eligible: false, reason: res.status === 401 ? 'auth_required' : 'unavailable', data: null };
        return {
          ...base,
          eligible: body.eligible === true,
          reason: typeof body.reason_code === 'string' ? body.reason_code : (body.eligible === true ? 'eligible' : 'unverified'),
          data: {
            installed: typeof body.installed === 'string' ? body.installed : '',
            web: typeof body.web === 'string' ? body.web : '',
            running: typeof body.running === 'string' ? body.running : '',
            latest: typeof body.latest === 'string' ? body.latest : '',
            verified: typeof body.verified === 'string' ? body.verified : '',
            update_available: body.update_available === true,
            already_current: body.already_current === true,
            checked_at: typeof body.checked_at === 'number' ? body.checked_at : null,
            policy: body.policy && typeof body.policy === 'object' ? {
              enabled: body.policy.enabled === true,
              allow_major: body.policy.allow_major === true,
              interval: typeof body.policy.interval === 'number' ? body.policy.interval : 0,
            } : null,
            auto: body.auto && typeof body.auto === 'object' ? {
              last_check_at: typeof body.auto.last_check_at === 'number' ? body.auto.last_check_at : null,
              next_check_at: typeof body.auto.next_check_at === 'number' ? body.auto.next_check_at : null,
              last_error: typeof body.auto.last_error === 'string' ? body.auto.last_error : '',
            } : null,
            job: body.job && typeof body.job === 'object' ? {
              id: typeof body.job.id === 'string' ? body.job.id : '',
              version: typeof body.job.version === 'string' ? body.job.version : '',
              stage: typeof body.job.stage === 'string' ? body.job.stage : '',
              error_code: typeof body.job.error_code === 'string' ? body.job.error_code : '',
            } : null,
          },
        };
      } catch { return { ...base, eligible: false, reason: 'unreachable', data: null }; }
    });
    const count = results.filter(r => r.data?.update_available && r.data?.verified).length;
    return json({ ok: true, servers: results, update_count: count });
  }
  if (path === '/api/fleet/opencode/schedule' && (request.method === 'GET' || request.method === 'POST')) {
    if (request.method === 'GET') return opencodePlans(env);
    const response = await enqueueOpencode(env, await request.json().catch(() => ({})));
    await recordAudit(env, actor?.userId || 'legacy', 'opencode.schedule.plan', { result: response.ok ? 'ok' : 'failed' });
    return response;
  }
  if (path === '/api/fleet/opencode/schedule' && request.method === 'DELETE') {
    return json({ error: 'Cancel via operation job ID cancellation endpoint' }, 400);
  }
  const ocUpdateMatch = path.match(/^\/api\/fleet\/([^/]+)\/opencode\/update$/);
  if (ocUpdateMatch && request.method === 'POST') {
    const [, serverId] = ocUpdateMatch;
    const body = await request.json().catch(() => ({})) as Record<string, unknown>;
    if (!body || typeof body !== 'object' || typeof body.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(body.version)) return json({ error: 'Verified release version required', code: 'invalid_version' }, 400);
    const payload: Record<string, unknown> = { version: body.version };
    if (typeof body.id === 'string' && /^[a-f0-9]{32}$/.test(body.id)) payload.id = body.id;
    if (body.apply === true) payload.apply = true;
    const servers = await readServers(env.KV, env);
    const server = servers.find(s => s.id === serverId);
    if (!server) return json({ error: 'Unknown server' }, 404);
    if (server.paused) return json({ error: 'Server is paused', code: 'paused' }, 409);
    const res = await proxyAgent(server, '/api/opencode/update', 'POST', payload, env);
    await recordAudit(env, actor?.userId || 'legacy', 'opencode.update', { result: res.ok ? 'ok' : 'failed', serverId: serverId, detailCode: 'requested' });
    return new Response(res.body, { status: res.status, headers: { 'content-type': res.headers.get('content-type') || 'application/json' } });
  }
  const ocScheduleMatch = path.match(/^\/api\/fleet\/([^/]+)\/opencode\/schedule$/);
  if (ocScheduleMatch && (request.method === 'GET' || request.method === 'POST')) {
    const [, serverId] = ocScheduleMatch;
    const body = request.method === 'POST' ? await request.json().catch(() => ({})) as Record<string, unknown> : undefined;
    if (body && typeof body !== 'object') return json({ error: 'Invalid request' }, 400);
    if (body && body.cancel !== true) {
      const due = typeof body.due_at === 'number' ? body.due_at : NaN;
      if (!Number.isFinite(due) || due < Date.now() / 1000 + 5 || due > Date.now() / 1000 + 35 * 86400) return json({ error: 'Schedule must be within the next 35 days', code: 'invalid_schedule' }, 400);
    }
    const servers = await readServers(env.KV, env);
    const server = servers.find(s => s.id === serverId);
    if (!server) return json({ error: 'Unknown server' }, 404);
    if (server.paused) return json({ error: 'Server is paused', code: 'paused' }, 409);
    const res = await proxyAgent(server, '/api/opencode/schedule', request.method, body, env);
    if (request.method === 'POST') await recordAudit(env, actor?.userId || 'legacy', 'opencode.schedule', { result: res.ok ? 'ok' : 'failed', serverId: serverId });
    return new Response(res.body, { status: res.status, headers: { 'content-type': res.headers.get('content-type') || 'application/json' } });
  }
  const ocAutoMatch = path.match(/^\/api\/fleet\/([^/]+)\/opencode\/auto-update$/);
  if (ocAutoMatch && (request.method === 'GET' || request.method === 'POST')) {
    const [, serverId] = ocAutoMatch;
    const body = request.method === 'POST' ? await request.json().catch(() => ({})) as Record<string, unknown> : undefined;
    if (body && typeof body !== 'object') return json({ error: 'Invalid request' }, 400);
    if (body && request.method === 'POST' && typeof body.enabled !== 'boolean' && typeof body.allow_major !== 'boolean' && typeof body.interval !== 'number')
      return json({ error: 'No auto-update settings supplied', code: 'invalid_settings' }, 400);
    const servers = await readServers(env.KV, env);
    const server = servers.find(s => s.id === serverId);
    if (!server) return json({ error: 'Unknown server' }, 404);
    if (server.paused) return json({ error: 'Server is paused', code: 'paused' }, 409);
    const res = await proxyAgent(server, '/api/opencode/auto-update', request.method, body, env);
    if (request.method === 'POST') await recordAudit(env, actor?.userId || 'legacy', 'opencode.auto_update', { result: res.ok ? 'ok' : 'failed', serverId: serverId });
    return new Response(res.body, { status: res.status, headers: { 'content-type': res.headers.get('content-type') || 'application/json' } });
  }
  if (path === "/api/fleet/rollout/readiness" && request.method === "GET") {
    return json(await rolloutReadiness(env, proxyAgent));
  }
  if (path === "/api/fleet/update-all" && request.method === "POST") {
    const response = await enqueue(env, await request.json().catch(() => ({})));
    await recordAudit(env, actor?.userId || "legacy", "rollout.create", { result: response.ok ? "ok" : "failed" });
    return response;
  }
  if(path==='/api/fleet/jobs'&&request.method==='GET')return history(env);
  const job=path.match(/^\/api\/fleet\/jobs\/([a-f0-9]{32})$/);
  if(job&&['GET','DELETE'].includes(request.method)){
    return jobStatus(env,job[1],request.method==='DELETE');
  }

  if (path === "/api/fleet/proxy/push" && request.method === "POST") {
    const data = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    if(!data||typeof data!=='object')return json({error:'Invalid request'},400);
    const {servers,...config}=data;
    if(!Array.isArray(servers)||!servers.length||servers.length>12||servers.some(id=>typeof id!=='string'))return json({error:'Select servers'},400);
    const results=await pushTargets(env,[...new Set(servers)],'/api/proxy/pool',config);
    return json({ ok: results.every((r) => r.ok), results });
  }

  // ---- shared settings (opencode sync between servers) ----------------------
  if (path === "/api/fleet/settings" && request.method === "GET") {
    const store = await readSharedStore(env.KV);
    return json({ entries: Object.values(store.entries).map(publicSharedEntry) });
  }

  if (path === "/api/fleet/settings" && request.method === "POST") {
    const data = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    const key = sanitizeKey(String(data.key || data.name || ""));
    if (!key) return json({ error: "key or name is required" }, 400);
    const payload = (data.payload || {}) as SyncPayload;
    if (!payload || typeof payload !== "object" || Object.keys(payload).length === 0) {
      return json({ error: "payload is required" }, 400);
    }
    const name = String(data.name || key);
    await putEntry(env.KV, env, {
      key,
      name,
      source: String(data.source || "manual"),
      updatedBy: "fleet",
      payload,
    });
    const store: SharedStore = await readSharedStore(env.KV);
    return json({ ok: true, entries: Object.values(store.entries).map(publicSharedEntry) });
  }

  if (path.startsWith("/api/fleet/settings/") && request.method === "DELETE") {
    const key = path.slice("/api/fleet/settings/".length);
    const removed = await deleteEntry(env.KV, key);
    return json({ ok: removed }, removed ? 200 : 404);
  }

  if (path === "/api/fleet/settings/preview" && request.method === "GET") {
    const serverId = String(url.searchParams.get("server") || "");
    if (!serverId) return json({ error: "server id is required" }, 400);
    const result = await pullSharedFromServer(env.KV, serverId, env);
    if ("error" in result) return json(result, 502);
    return json({
      ok: true,
      source: result.source,
      summary: summarizePayload(result.payload),
      ...(result.warning ? { warning: result.warning } : {}),
    });
  }

  if (path === "/api/fleet/settings/preflight" && request.method === "POST") {
    const data = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (!data || typeof data !== "object" || Array.isArray(data)) return json({ error: "Invalid request" }, 400);
    if (Object.keys(data).some((key) => key !== "source" && key !== "servers")) {
      return json({ error: "Invalid request" }, 400);
    }
    if (typeof data.source !== "string" || !data.source.trim()) return json({ error: "Invalid source" }, 400);
    if (!Array.isArray(data.servers) || !data.servers.length) return json({ error: "Select at least one target" }, 400);
    if (data.servers.some((id) => typeof id !== "string" || !id.trim())) return json({ error: "Invalid targets" }, 400);
    const targets = data.servers as string[];
    if (targets.length > 40) return json({ error: "Select at most 40 servers" }, 400);
    if (new Set(targets).size !== targets.length) return json({ error: "Duplicate targets" }, 400);
    if (targets.includes(data.source)) return json({ error: "Source cannot be a target" }, 400);
    const servers = await readServers(env.KV, env);
    const source = servers.find((s) => s.id === data.source);
    if (!source) return json({ error: "Unknown source" }, 400);
    if (source.paused) return json({ error: "Source is paused" }, 400);
    const resolved = targets.map((id) => servers.find((s) => s.id === id));
    if (resolved.some((s) => !s)) return json({ error: "Unknown target" }, 400);
    const results = await preflightCapabilities(resolved as StoredServer[], proxyAgent, env);
    return json({ ok: results.every((r) => r.ok), results });
  }

  if (path === "/api/fleet/settings/transfer" && request.method === "POST") {
    const data = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    if(!data||typeof data.server!=='string'||!Array.isArray(data.servers)||data.servers.some(id=>typeof id!=='string'))return json({error:'Invalid selection'},400);
    const suppliedRequestId=data.request_id;
    if(suppliedRequestId!==undefined&&(typeof suppliedRequestId!=='string'||!/^[a-f0-9]{32}$/.test(suppliedRequestId)))return json({error:'Invalid request ID'},400);
    const transferId=typeof suppliedRequestId==='string'?suppliedRequestId:'';
    const serverId = data.server;
    const serverIds = data.servers as string[];
    const ids = [...new Set(serverIds)];
    if (!serverId || !ids.length || ids.includes(serverId) || (data.servers as unknown[]).some(id=>typeof id!=='string'||!id)) return json({error:'Select distinct servers'},400);
    const result = await pullSharedFromServer(env.KV, serverId, env);
    if ('error' in result) return json(result,502);
    const payload=directSelection(data.items,result.payload);
    if (!payload || (result.warning && payload.opencode_credentials)) return json({error:'Selection unavailable. Refresh source.'},409);
    if(ids.length>3){
      if(!env.FLEET_ENC_KEY||ids.length>40)return json({error:'Select up to three servers or configure encrypted D1 jobs (max 40).'},409);
      const servers=await readServers(env.KV,env);
      if(ids.some(id=>!servers.find(s=>s.id===id&&!s.paused)))return json({error:'Invalid destinations'},400);
      const summary=summarizePayload(payload);
      const ref={server:serverId,components:summary.components,credential_ids:summary.credentials.map(c=>c.id),restart:data.restart_serve===true,request_id:transferId,fingerprint:await fingerprint(env,payload)};
      return enqueueCopy(env,ids,ref,data.request_id);
    }
    const results=await pushSharedToServers(env.KV,payload,ids,data.restart_serve===true,env,transferId||undefined);
    return json({
      ok: results.length > 0 && results.every((r) => r.ok),
      source: result.source,
      summary: summarizePayload(payload),
      results,
      ...(result.warning ? { warning: result.warning } : {}),
    });
  }

  if (path === "/api/fleet/settings/pull" && request.method === "POST") {
    const data = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    const serverId = String(data.server || "");
    if (!serverId) return json({ error: "server id is required" }, 400);
    const result = await pullSharedFromServer(env.KV, serverId, env);
    if ("error" in result) return json(result, 502);
    const payload = filterPayload(result.payload, parseSelection(data.items));
    if (!hasSyncPayload(payload)) {
      return json({ error: "nothing selected or source has no matching settings" }, 400);
    }
    const key = sanitizeKey(String(data.key || result.source || "shared"));
    await putEntry(env.KV, env, {
      key,
      name: String(data.name || key),
      source: result.source,
      updatedBy: "fleet",
      payload,
    });
    const store = await readSharedStore(env.KV);
    return json({
      ok: true,
      key,
      entries: Object.values(store.entries).map(publicSharedEntry),
      ...(result.warning ? { warning: result.warning } : {}),
    });
  }

  if (path === "/api/fleet/settings/push" && request.method === "POST") {
    const data = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    const key = sanitizeKey(String(data.key || ""));
    const serverIds = Array.isArray(data.servers) ? (data.servers as string[]).map(String) : [];
    if (!key) return json({ error: "key is required" }, 400);
    if (!serverIds.length) return json({ error: "select at least one target server" }, 400);
    const store = await readSharedStore(env.KV);
    const entry = store.entries[key];
    if (!entry) return json({ error: "unknown shared settings key" }, 404);
    const stored = await revealSharedEntry(entry, env);
    if (!hasSyncPayload(stored)) {
      return json({ error: "shared entry is empty or FLEET_ENC_KEY changed" }, 500);
    }
    const payload = filterPayload(stored, parseSelection(data.items));
    if (!hasSyncPayload(payload)) {
      return json({ error: "nothing selected from this entry" }, 400);
    }
    const results = await pushSharedToServers(env.KV, payload, serverIds, Boolean(data.restart_serve), env);
    return json({ ok: results.length > 0 && results.every((r) => r.ok), results });
  }

  const startMatch = path.match(/^\/api\/fleet\/([^/]+)\/start\/([^/]+)$/);
  if (startMatch && request.method === "POST") {
    const [, serverId, project] = startMatch;
    if (!(await readFleetConfig(env)).cursorEnabled) return json({ error: "Cursor is disabled in Fleet", code: "integration_disabled" }, 409);
    const server = (await readServers(env.KV, env)).find((s) => s.id === serverId);
    if (!server || server.paused) return json({ error: "server unavailable" }, 409);
    await touchServerAccess(env.KV, serverId, env);
    await touchRecentProject(env.KV, server, decodeURIComponent(project), true, actor, env);
    await recordAudit(env, actor?.userId || "legacy", "server.start", { serverId, projectId: decodeURIComponent(project), result: "ok" });
    const res = await proxyAgent(server, `/api/start/${encodeURIComponent(decodeURIComponent(project))}`, "POST", undefined, env);
    return json(await readJsonSafe(res), res.status);
  }

  const restartMatch = path.match(/^\/api\/fleet\/([^/]+)\/restart\/([^/]+)$/);
  if (restartMatch && request.method === "POST") {
    const [, serverId, project] = restartMatch;
    if (!(await readFleetConfig(env)).cursorEnabled) return json({ error: "Cursor is disabled in Fleet", code: "integration_disabled" }, 409);
    const server = (await readServers(env.KV, env)).find((s) => s.id === serverId);
    if (!server || server.paused) return json({ error: "server unavailable" }, 409);
    await touchServerAccess(env.KV, serverId, env);
    await touchRecentProject(env.KV, server, decodeURIComponent(project), true, actor, env);
    await recordAudit(env, actor?.userId || "legacy", "server.restart", { serverId, projectId: decodeURIComponent(project), result: "ok" });
    const res = await proxyAgent(server, `/api/restart/${encodeURIComponent(decodeURIComponent(project))}`, "POST", undefined, env);
    return json(await readJsonSafe(res), res.status);
  }

  const stopMatch = path.match(/^\/api\/fleet\/([^/]+)\/stop\/([^/]+)$/);
  if (stopMatch && request.method === "POST") {
    const [, serverId, project] = stopMatch;
    if (!(await readFleetConfig(env)).cursorEnabled) return json({ error: "Cursor is disabled in Fleet", code: "integration_disabled" }, 409);
    const server = (await readServers(env.KV, env)).find((s) => s.id === serverId);
    if (!server || server.paused) return json({ error: "server unavailable" }, 409);
    await touchServerAccess(env.KV, serverId, env);
    await updateRecentProject(env.KV, server, decodeURIComponent(project), { running: false }, actor, env);
    await recordAudit(env, actor?.userId || "legacy", "server.stop", { serverId, projectId: decodeURIComponent(project), result: "ok" });
    const res = await proxyAgent(server, `/api/stop/${encodeURIComponent(decodeURIComponent(project))}`, "POST", undefined, env);
    return json(await readJsonSafe(res), res.status);
  }

  const touchMatch = path.match(/^\/api\/fleet\/([^/]+)\/touch\/([^/]+)$/);
  if (touchMatch && request.method === "POST") {
    const [, serverId, project] = touchMatch;
    const touchData = await request.json().catch(() => ({})) as { purpose?: unknown };
    const purpose = touchData.purpose === "opencode" ? "opencode" : "cursor";
    if (actor && multiUserEnabled(env) && actor.role !== 'owner') {
      if (purpose !== 'opencode') return json({ error: "forbidden" }, 403);
      const grants = await getGrants(env, actor.userId);
      const projectName = decodeURIComponent(project);
      if (!canAccessProject(grants, serverId, projectName)) return json({ error: "not found" }, 404);
    }
    if (purpose === "cursor" && !(await readFleetConfig(env)).cursorEnabled) return json({ error: "Cursor is disabled in Fleet", code: "integration_disabled" }, 409);
    const server = (await readServers(env.KV, env)).find((s) => s.id === serverId);
    if (!server || server.paused) return json({ error: "server unavailable" }, 409);
    await touchServerAccess(env.KV, serverId, env);
    await touchRecentProject(env.KV, server, decodeURIComponent(project), undefined, actor, env);
    await proxyAgent(server, `/api/projects/touch/${encodeURIComponent(decodeURIComponent(project))}`, "POST", undefined, env);
    return json({ ok: true });
  }

  const readyMatch = path.match(/^\/api\/fleet\/([^/]+)\/ready\/([^/]+)$/);
  if (readyMatch && request.method === "GET") {
    const [, serverId, project] = readyMatch;
    if (!(await readFleetConfig(env)).cursorEnabled) return json({ error: "Cursor is disabled in Fleet", code: "integration_disabled" }, 409);
    const server = (await readServers(env.KV, env)).find((s) => s.id === serverId);
    if (!server || server.paused) return json({ error: "server unavailable" }, 409);
    const res = await proxyAgent(server, `/api/ready/${encodeURIComponent(decodeURIComponent(project))}`, "GET", undefined, env);
    return json(await readJsonSafe(res), res.status);
  }

  const opencodeInstallMatch = path.match(/^\/api\/fleet\/([^/]+)\/opencode-install$/);
  if (opencodeInstallMatch && (request.method === "GET" || request.method === "POST")) {
    const [, serverId] = opencodeInstallMatch;
    const server = (await readServers(env.KV, env)).find((s) => s.id === serverId);
    if (!server || server.paused) return json({ error: "server unavailable" }, 409);
    const res = await proxyAgent(server, "/api/opencode/install", request.method, undefined, env);
    return json(await readJsonSafe(res), res.status);
  }

  const opencodeMatch = path.match(/^\/api\/fleet\/([^/]+)\/opencode\/([^/]+)$/);
  if (opencodeMatch && request.method === "POST") {
    const [, serverId, projectSegment] = opencodeMatch;
    const project = decodeURIComponent(projectSegment);
    if (actor && multiUserEnabled(env) && actor.role !== 'owner') {
      const grants = await getGrants(env, actor.userId);
      if (!canAccessProject(grants, serverId, project)) return json({ error: "not found", code: "project_not_found" }, 404);
    }
    const server = (await readServers(env.KV, env)).find((s) => s.id === serverId);
    if (!server || server.paused) return json({ error: "server unavailable" }, 409);
    await touchServerAccess(env.KV, serverId, env);
    await touchRecentProject(env.KV, server, project, true, actor, env);
    if (actor && multiUserEnabled(env)) {
      const launch = await createLaunchGrant(env, actor, server.id, project);
      if (!launch) return json({ error: "Launch storage unavailable", code: "auth_unavailable" }, 503);
      let issued: Response;
      try {
        issued = await proxyAgent(server, "/api/fleet/scoped-launch/issue", "POST", {
          grant_id: launch.id, user_id: actor.userId, project_id: project, project_name: project, expires_at: launch.expiresAt,
        }, env);
      } catch {
        return json({ error: "Panel is unreachable", code: "server_unreachable" }, 502);
      }
      const issuedBody = await issued.json().catch(() => ({})) as Record<string, any>;
      if (issued.status === 404 || issued.status === 409) {
        await recordAudit(env, actor.userId, 'oc.launch', { serverId, projectId: project, result: 'failed', detailCode: 'scoped_launch_unsupported' });
        return json({ error: "This panel does not support scoped Fleet launches", code: "scoped_launch_unsupported" }, 409);
      }
      if (!issued.ok || typeof issuedBody.launch_path !== 'string') {
        await recordAudit(env, actor.userId, 'oc.launch', { serverId, projectId: project, result: 'failed', detailCode: 'scoped_launch_failed' });
        return json({ error: issuedBody.error || "Could not create scoped launch", code: issuedBody.code || 'launch_failed' }, 502);
      }
      await recordAudit(env, actor.userId, 'oc.launch', { serverId, projectId: project, result: 'ok' });
      return json({
        ok: true, status: 'ready', name: project, path: project, opencode_path: issuedBody.launch_path,
        opencode_launch_path: issuedBody.launch_path, opencode_url: server.url.replace(/\/$/, '') + issuedBody.launch_path,
        fleet_opencode_url: server.url.replace(/\/$/, '') + issuedBody.launch_path,
        public_base: server.url.replace(/\/$/, ''), scoped: true,
      });
    }
    const res = await proxyAgent(
      server,
      `/api/opencode/open/${encodeURIComponent(project)}`,
      "POST",
      undefined,
      env,
    );
    const body = await readJsonSafe(res);
    if (body && typeof body === "object") {
      const publicBase =
        "public_base" in body && typeof body.public_base === "string" && body.public_base
          ? body.public_base.replace(/\/$/, "")
          : server.url.replace(/\/$/, "");
      const panelUrl = `${publicBase}/?${new URLSearchParams({ opencode: project })}`;
      if (res.ok && "opencode_launch_path" in body && typeof body.opencode_launch_path === "string") {
        return json(
          {
            ...body,
            fleet_opencode_url: `${publicBase}${body.opencode_launch_path}`,
            fleet_panel_url: panelUrl,
          },
          res.status,
        );
      }
      if (res.ok && "opencode_path" in body && typeof body.opencode_path === "string") {
        return json(
          {
            ...body,
            fleet_opencode_url: `${publicBase}${body.opencode_path}`,
            fleet_panel_url: panelUrl,
          },
          res.status,
        );
      }
      if (res.status === 409 && "status" in body && body.status === "install_required") {
        return json({ ...body, fleet_panel_url: panelUrl }, res.status);
      }
    }
    return json(body, res.status);
  }

  return json({ error: "not found" }, 404);
}

async function prepareCopy(env:Env,ref:CopyRef){
  const fresh=await pullSharedFromServer(env.KV,ref.server,env);
  if('error' in fresh)return null;
  const payload=directSelection(ref,fresh.payload);
  if(!payload||(payload.opencode_credentials&&fresh.warning)||await fingerprint(env,payload)!==ref.fingerprint)return null;
  return async(id:string)=>{
    const [r]=await pushSharedToServers(env.KV,payload,[id],ref.restart,env,ref.request_id);
    if(r.ok)return 'applied';
    const code='code' in r?r.code:undefined;
    if(code==='unknown_outcome')return 'unknown';
    if(code==='partial')return 'partial';
    return 'failed';
  };
}
async function scheduledHealthCheck(env: Env): Promise<void> {
  const config = await readNotifyConfig(env.KV);
  const servers = (await readServers(env.KV, env)).filter((server) => !server.paused);
  await batch(servers,async server=>{
    let observed='offline',health;
    try{
      const r=await proxyAgent(server,'/api/health','GET',undefined,env);
      health=r.ok?await r.json().catch(()=>null):null;
      observed=classify(r.status,health);
    }catch(e){if(e instanceof RegistryError)observed=e.message;}
    await transition(env.KV,`${KV_HEALTH_STATE}:${server.id}`,KV_HEALTH_PREFIX+server.id,config,server.name,observed,health);
  });
}

export default {
  async fetch(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname.startsWith("/api/")) {
      try { return await handleApi(request,env,url,ctx); }
      catch(e){if(e instanceof RegistryError)return json({error:e.message},409);throw e;}
    }

    if (url.pathname === "/inbox-icon.png") return inboxIconResponse(url);

    // Service worker and manifest must be revalidated and served from root scope.
    if (url.pathname === "/sw.js" || url.pathname === "/manifest.webmanifest") {
      const assetResponse = await env.ASSETS.fetch(request);
      const headers = new Headers(assetResponse.headers);
      headers.set("Cache-Control", "no-cache, no-store, must-revalidate");
      if (url.pathname === "/sw.js") {
        headers.set("Service-Worker-Allowed", "/");
        headers.set("Content-Type", "application/javascript; charset=utf-8");
      } else {
        headers.set("Content-Type", "application/manifest+json; charset=utf-8");
      }
      return new Response(assetResponse.body, { status: assetResponse.status, headers });
    }

    if (url.pathname === "/version.json") {
      const version = await getActiveFleetVersion(env.KV);
      return new Response(JSON.stringify(version), {
        headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-cache" },
      });
    }

    if (url.pathname === "/" || url.pathname === "/index.html") {
      if (!(await kvHtmlIsCurrent(env.KV))) {
        try {
          await applyFleetUiUpdate(env.KV);
        } catch {
          /* serve bundled assets below */
        }
      }
      if (await kvHtmlIsCurrent(env.KV)) {
        const cached = await env.KV.get(KV_UI_HTML);
        if (cached) {
          return new Response(cached, {
            headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" },
          });
        }
      }
    }

    return env.ASSETS.fetch(request);
  },

  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    if(_event.cron === '* * * * *'){
      if(env.REGISTRY==='d1')ctx.waitUntil(advance(env,proxyAgent,ref=>prepareCopy(env,ref)));
      // Durable fallback when the scheduler Durable Object alarm is unavailable.
      ctx.waitUntil(dispatchDue(env).then(() => scheduleNextAlarm(env)).catch(() => {}));
      if (Math.random() < 0.05 || new Date().getUTCMinutes() % 5 === 0) ctx.waitUntil(pruneInbox(env));
      if (Math.random() < 0.05) ctx.waitUntil(pruneAudit(env).catch(() => {}));
      if(env.REGISTRY_OPERATION && (env.REGISTRY==='freeze'||env.REGISTRY==='rotate')){
        ctx.waitUntil(executeRegistryOperation(env).then(result=>console.log('registry operation',result)).catch(error=>console.log('registry operation failed',error instanceof Error?error.message:'unknown')));
      }
    }
    else ctx.waitUntil(scheduledHealthCheck(env));
  },
};

import { InboxStore } from "./inbox_store";
import { inboxIconResponse } from "./inbox_icon";
export { InboxScheduler, InboxStore };
