# Architecture

Verified against the 1.12.0 working tree. Keep this file in sync with code when a
flow changes.

## Components

```text
Browser ──https──> tls_front.py :30228 ──TLS──> Caddy :30443 ──http──> Flask :30328
   │                                                                    │
   │                                                              /oc/ proxy
   │                                                                    │
   └──── plain http :30228 ──308──> https (bare IP: straight to Flask)  v
                                                          opencode serve :4096
                                                          ├─ ~/.config/opencode/opencode.json
                                                          └─ ~/.local/share/opencode/opencode.db
Fleet (Cloudflare Worker + KV) ──https:30228──> same panel (panel session token / scoped token)
```

| Process | Unit | Bind | Purpose |
|---|---|---|---|
| Flask panel | `agentcontrol.service` | `127.0.0.1:30328` | UI, API, worker supervision, OpenCode proxy, credential sync |
| HTTPS front | `agentcontrol-tls-front.service` | `0.0.0.0:30228` | HTTP→HTTPS redirect, TLS pass-through to Caddy |
| Caddy | `agentcontrol-caddy.service` | `127.0.0.1:30443` | TLS termination, reverse proxy, ACME |
| OpenCode serve | `agentcontrol-opencode.service` or legacy panel child | `127.0.0.1:4096` | shared AI coding backend |
| Cursor workers | `agentcontrol-worker@<uuid>.service` or legacy panel children | per-worker mgmt port | `agent worker` processes |
| Inbox watcher | `agentcontrol-inbox.service` | outbound only | OpenCode events → local outbox → Fleet |
| Fleet Worker | Cloudflare | `*.workers.dev` / custom | optional multi-server dashboard + KV config |

Config: `/etc/agentcontrol/config.yaml` (repo `config.yaml` is a symlink).
Secrets: `/etc/agentcontrol` (`api-key`, `auth-password`, `totp.json`,
`Caddyfile`, `opencode-secrets.json`, `opencode-providers.env`,
`opencode-serve-password`, optional `env`).
State: `/var/lib/agentcontrol` (see `docs/CONFIG.md`).
OpenCode data: `~/.config/opencode/opencode.json`, plus
`~/.local/share/opencode/{opencode.db,auth.json}`. `opencode.db` owns V2
credentials; `auth.json` is legacy V1 input read only by the one-time migration.

## Panel authentication

1. Password lives (hashed) in `auth_password_file`. If missing, `auth_enabled()` is
   false and `GET /` renders `gate_setup.html`; setup endpoints are open until a
   password (and separately an API key) is written. From non-loopback addresses a
   setup token is required.
2. `POST /api/auth/login` verifies Argon2 (upgrading legacy plaintext on success),
   then, when TOTP is enabled, verifies a 6-digit code (`pyotp`, window ±1).
3. Success creates a row in `state_dir/sessions.db`: random 32-byte token, only its
   SHA-256 stored, TTL `session_days` (default 30). Cookie
   `agentcontrol_session` is `HttpOnly`, `SameSite=Lax`, `Secure` when the request
   is HTTPS (ProxyFix trusts one hop when `internal_port` is set).
4. `@app.before_request` guards every `/api/*` route except an explicit open set
   (see `docs/API.md`), enforces same-origin for mutating browser requests, and
   checks the actor role (`read` < `ops` < `admin`). `/oc/*` performs its own
   session + same-origin check.
5. Automation/Fleet use scoped tokens in `X-AgentControl-Token`, or the opaque
   panel session token minted by `POST /api/auth/login` with
   `X-AgentControl-Fleet: 1` and sent as `X-AgentControl-Session`. The panel
   password in `X-AgentControl-Auth`/Bearer works as admin for compatibility
   **only while panel TOTP is disabled**; with TOTP enabled it returns
   `401 code=totp_required`.
6. TOTP: `panel_totp.py` stores `{enabled, secret, pending_secret}` in
   `totp.json` mode 600. A new secret stays pending until a valid code is entered;
   enabling/disabling/rotating revokes sessions.

## Worker lifecycle

- `GET /api/folders` scans `scan_root` (default `/root`), skipping excluded names,
  dot-prefixed entries and folders containing `.agentcontrol-ignore`.
- Integration flags (`cursor_enabled`, `opencode_enabled`) default on. A disabled
  integration hides Cursor/OpenCode controls and rejects stale start/open
  requests with `409 integration_disabled`; it does not kill active processes.
  OpenCode-only login works without a Cursor API key. Flags are strict booleans
  persisted atomically.
- Per-project file locks serialize start/stop/restart; worker rows are updated
  conditionally by generation/identity rather than deleting/replacing all rows.
  Ports are reserved without holding a DB transaction across network waits.
- Optional independent systemd units (`AGENTCONTROL_UNITS=1`) run
  `agentcontrol-worker@<uuid>.service` and `agentcontrol-opencode.service` with
  root-owned descriptors in `/run/agentcontrol-services`; they are not
  `PartOf` the panel and do not auto-start after intentional stop/idle/reboot.
  Readiness prefers loopback `/readyz` and matches the unit MainPID. Stop waits
  for confirmed exit or a bounded timeout and never signals a recycled PID.
- Start (`POST /api/start/<name>`):
  1. validate folder, agent binary, API key, proxy/bridge/runtime (Docker socket).
  2. `ensure_worker_git()` may set `origin` from `git_remote_template` /
     `git_remote_overrides` / `.agentcontrol-git-remote`.
  3. run `agent worker --worker-dir <path> --data-dir state_dir/worker-data/<name>
     --name agentcontrol-<name> --idle-release-timeout <s>
     --management-addr 127.0.0.1:<hash port> start --verbose`, detached
     (`start_new_session`), output appended to `state_dir/<name>.log`.
  4. environment: `CURSOR_API_KEY`, `CURSOR_AGENT_WORKER_ID` (UUID v5 of folder),
     `CURSOR_MODEL` when `default_model` is set, plus proxy/bridge env.
  5. persist `{pid, worker_id, started_at, log_file, mgmt_port}` in `workers.json`.
- Readiness: loopback `/readyz` on the management port; with isolated units the
  unit MainPID must match. Fallback log parsing applies only to legacy ownership.
  The UI reports `starting/running/stopped/unknown` rather than treating a PID as
  proof of readiness.
- Stop: isolated unit stop or verified process-group `SIGTERM`, wait for exit,
  then conditionally delete the row. Restart = confirmed stop + start. Intentional
  stop and idle release are not reported as crashes; unexpected unit failure may
  trigger bounded restart. Idle release remains enforced by the agent CLI.
- `reconcile_state()` prunes only dead/old generations and never deletes a new
  generation row; it is synchronized per project.

## OpenCode

- One `opencode serve` on `127.0.0.1:4096`, started lazily by `ensure_serve()`;
  state/log in `state_dir/opencode-serve.{json,log}`. A healthy running pair is
  never killed just because the repository pin changed. Disabled OpenCode keeps
  `/oc/` and the serve available for active/existing sessions; only new UI opens
  and automatic actions are gated.
- The repository pin and matching patch describe the initial/paired build; the
  active verified pair lives in `state_dir/oc-releases/current` and the previous
  verified pair in `previous`. `scripts/opencode-verified.json` is the reviewed
  catalog (empty until a compatibility build is manually reviewed). Each entry
  binds version, source revision, architecture, panel version, binary/web/patch
  digests and reversible schema compatibility. Upstream `latest` is only cached
  display metadata and never an automatic apply target.
- `GET /api/opencode/versions` returns old fields plus `running`, `verified`,
  `eligible`, `reason_code`, `checked_at`, and the durable job summary.
  Preparation stages an empty versioned directory only after digest/build/smoke
  checks; apply is explicit admin action, waits for idle, snapshots data,
  atomically switches `current`, restarts only OpenCode, verifies live
  version/auth/web/API, and rolls back on failure. Journal
  `opencode-job.json` survives reload/crash; recovery never loops blindly.
- `POST /api/opencode/open/<name>` returns 409 `install_required` only when the
  binary or web build is missing (or `integration_disabled` when switched off).
  Install is asynchronous (`POST /api/opencode/install`), guarded by the shared
  `opencode-install.lock`, logged to `opencode-install.log`.
- `/oc/` serves the patched SPA, proxies API/SSE to 4096 with Basic auth, and bridges
  terminal WebSockets. Navigation falls back to `index.html`; missing `assets/*` 404.
- Launch handoff: when auth is enabled, `open` returns `opencode_launch_path`
  (`/api/fleet/sso?token=…`, TTL 180 s, single use) when TOTP is disabled **or**
  `opencode_sso_with_totp` is true (default true; set false to force interactive
  login on TOTP panels). The token endpoint signs the browser in and redirects to
  `/oc/?directory=…`.
- Provider keys managed by the panel live in `opencode-secrets.json` /
  `opencode-providers.env`; `apply_provider_config()` writes env references into
  `~/.config/opencode/opencode.json` and preserves existing permissions/model.
- OpenCode V2 integration credentials (`openrouter`, `openai`, `opencode`, etc.)
  live in `~/.local/share/opencode/opencode.db` table `credential`. The shared
  serve exposes `/api/credential` (list/create/activate/update label/remove) on
  loopback with Basic auth. `opencode_panel.list_credentials()` and
  `apply_credentials()` use that API; the panel never edits OpenCode's SQLite DB
  directly. Legacy `auth.json` is imported only once by the v1→v2 migration.

## Shared settings sync (Fleet ↔ panel)

Feature contract and safety rules: `docs/SHARED_SETTINGS.md`.

```text
Fleet UI (Shared settings)
  ├─ GET  /api/fleet/settings/preview?server=S ──> panel S GET /api/settings/sync
  │      returns summary metadata only (no secret values)
  ├─ POST /api/fleet/settings/transfer {server:S, servers:[T…], items}
  │      Fleet pulls full payload from S, filters by items, pushes to each T
  ├─ POST /api/fleet/settings/pull {server:S, key, items}
  │      saves filtered payload encrypted in KV fleet_shared_settings (+ summary)
  └─ POST /api/fleet/settings/push {key, servers:[T…], items}
         reveals KV entry, filters by items, pushes to each explicit T
```

- Panel `GET /api/settings/sync` (admin) exports panel OpenCode secrets, global
  `opencode.json`, model store and live OpenCode credentials.
- Panel `POST /api/settings/sync` (admin) applies only components present in the
  request. Credentials merge via `opencode_panel.apply_credentials()`: reuse
  identical entries, replace key credentials in place, never delete OAuth rows
  (provider revoke risk), activate entries active on the source.
- Target lists are explicit and non-empty; paused/unknown servers are reported
  per-target. Partial panel apply (HTTP 207 with `ok:false`) marks that target
  failed in `results`.
- Shared settings never touches panel login/TOTP/sessions/tokens/config/Cursor
  settings.

## Security, audit and monitoring

- `panel/security.py`: Argon2 password verifies and upgrades legacy plaintext on
  first login; scoped tokens (`ac_<id>_<secret>`, SHA-256 at rest); a sliding-window
  login limiter (10 failures / 5 min) that also writes `state_dir/auth.log` for the
  fail2ban jail.
- `panel/db.py`: SQLite (`state_dir/panel.db`) for workers, audit, tokens, metrics,
  health samples and incident state. `workers.json` is imported once.
- Every mutating route calls `panel.audit.record`; `/api/audit` + CSV expose it.
- The monitor thread (`panel/monitor.py`) samples metrics every 15 s, checks
  disk/cert/workers/updates every minute, persists health every 5 min and emits
  alerts with throttling. Channels live in `panel/notify.py`.
- `/metrics` exposes Prometheus text; `/status` is a public read-only page;
  `/api/terminal/ws` is an admin-only PTY (config-switchable).

## Fleet (Cloudflare Worker)

- Browser → Worker `/api/*` with an HttpOnly session cookie (or `X-Fleet-Password`
  while Fleet TOTP is disabled). Dashboard password is PBKDF2-hashed in KV; optional
  dashboard TOTP lives in `fleet_totp`. Server credentials and Shared settings
  entries are AES-GCM encrypted when `FLEET_ENC_KEY` is set.
- Adding a server signs in to the panel with password (+ TOTP when the panel needs
  it) and stores the returned panel session token (legacy `ac_…` tokens and
  password-only entries still work). If the panel session is revoked Fleet shows
  Re-auth.
- A 5-minute cron checks authenticated `/api/health`, classifies
  auth/permission/rate-limit/network/5xx/invalid JSON/critical/warning/healthy,
  keeps hourly samples (including failures), and sends down/recovery alerts
  through independently retried channels only after actual delivery. Fixed
  states do not rewrite KV unnecessarily. A separate 1-minute cron advances
  durable D1 jobs with leases; browser tabs poll active jobs lightly and abort on
  page hide.
- Optional D1 registry (`REGISTRY=d1`) stores server metadata, encrypted
  credentials, activity and jobs with revisions/idempotency constraints; KV
  remains for snapshots/ui and legacy mode. Missing binding/key fails closed.
  Operator-only freeze/cutover/rotation/export runs through scheduled handler
  variables and never via an HTTP mutation. No decryption occurs for list views;
  cached snapshots contain only public DTO fields.
- “Update all panels” is a durable canary-first job: one target must be on the
  exact immutable commit with a fresh process SHA/instance and three stable
  healthy samples over 30 s; then at most three concurrent, each verified before
  next batch. Failures stop new sends and mark pending targets skipped. Source
  changes between copy batches stop and require review. Sensitive proxy pushes
  stay bounded in-request with explicit target IDs.
- Shared settings direct copy: `fleet/src/settings.ts` owns payload filtering
  (`filterPayload`), public summaries (`summarizePayload`) and explicit
  `directSelection`; metadata-only preview never returns secret values. UI lives
  in modular `fleet/ui/*`, built deterministically to `fleet/public/index.html`.
- KV keys/limits and polling rules: `fleet/CLOUDFLARE.md`.

## Update path

`POST /api/update/apply` → durable `update-job.json` → detached
`scripts/panel-update.sh` (via `systemd-run`, outside the panel cgroup) → git
fetch/resolve the immutable target (refuse if main moved) → `reset --hard
<target>` → install units + pip deps → `enable-caddy.sh` → restart → `/health` poll → on
failure reset to the previous commit → `install-caddy.sh` + logrotate/fail2ban.
Progress/lock in `update.log` / `update.lock`; durable job state in
`update-job.json`. The UI polls `/api/update/status`; new protocol exposes
startup process SHA/version/instance and requires an immutable target +
request_id. A targeted updater reads a one-shot 0600 `update-runtime-token` and
queries the loopback status endpoint with matching job ID and updater lock PID;
the new process checks that local credential, job and lock owner before the
updater accepts it. Normal API auth remains required for every other request.
The updater validates the running process SHA after restart and rolls back
within the same target on failure. Fleet's “Update all panels” uses this
protocol and only verifies after the updater exits, the lock is gone and three
samples pass; a healthy old version or same process is never accepted as
success. Rollback is only to a verified previous pair/schema.

## Agent Inbox (local watcher → Fleet → devices)

```
OpenCode serve (loopback)
  └─ scripts/agent-inbox.py / agentcontrol-inbox.service
       ├─ SSE /api/event + periodic /api/session reconciliation
       ├─ panel.db agent_runs / agent_requests / agent_events (dedup)
       └─ agent_outbox (seq, HMAC-signed batches) ──HTTPS──► Fleet /api/agent-inbox/v1/events
                                                              └─ INBOX_STORE (DO SQLite) or optional INBOX_DB (D1): sources, events, tasks, runs, deliveries, devices, preferences, presence
                                                                   └─ Durable Object InboxScheduler: alarms + websocket invalidation
                                                                   └─ Web Push (VAPID/RFC 8291) / Telegram / ntfy
                                                                        └─ PWA / Fleet UI → one-click panel SSO → /oc/ session route
```

- The panel route `/oc/` injects a same-origin bridge (`__agentcontrol_bridge.js`)
  for visibility/focus presence and deep-link navigation. It never shares Fleet
  cookies or writes OpenCode sessions.
- `agent_sources` keeps the local pairing generation/sequence; `agent_requests`
  tracks permission/form prompts; `agent_events` is the dedup ledger. Fleet stores
  `attention_rev` separately from `revision`; `seen_rev`/`done_rev` are monotonic
  hi-water marks so stale device actions cannot read/dismiss newer results.
- In `fleet/src/inbox.ts`, `buildDeliveryStatements` schedules Push immediately.
  For a normal `ready` event with Push available, Telegram/ntfy wait
  `delaySeconds` (default 30). Urgent events and events without Push skip this
  delay. Opening, reading or completing the task cancels pending fallback for
  that attention revision.
- `dispatchDue` leases deliveries and checks current task state and preferences.
  `relayNtfyThroughPanel` prefers the task's panel; no available panel or a
  missing relay route (404) allows direct publishing. A relay network failure
  is retried. `scheduleNextAlarm` uses Inbox storage; the 1-minute cron backs it up.
- Trusted devices use short Inbox sessions plus rotating refresh families; regular
  browser sessions remain KV-backed for compatibility. Password/TOTP changes
  revoke both KV sessions and trusted devices/subscriptions.


## Multi-user Fleet and scoped OpenCode (phase 3)

Fleet supports an opted-in multi-user mode with D1 registry tables for users,
opaque sessions, challenges, recovery codes, grants, recent projects, audit and
launch grants (`fleet/migrations/0003_multiuser.sql`). Login is password then
mandatory TOTP, with single-use recovery codes. The server resolves an
`Actor = {userId, role, sessionId, authEpoch, scopeVersion}` on every request;
routes use a default-deny policy and personal resources always require the
acting user's ID. Panel OpenCode access uses short-lived scoped launch grants
and a distinct panel `ac_scoped` cookie restricted to owned sessions/project
streams; it is not a panel admin session. Panel-local ownership and scoped
sessions live in `panel.db`; Inbox storage remains the existing DO or optional
Inbox D1 with additive per-user ownership columns and an unassigned quarantine.
Shared OpenCode remains a trusted-teammate boundary, not OS isolation.
