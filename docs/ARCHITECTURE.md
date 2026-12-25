# Architecture

Current code baseline: `1.19.5` (trust `version.json`). For the per-module map,
symbols, routes, state files, and change recipes see `docs/CODE_MAP.md`. Keep both
files in sync with code when a flow changes.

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
Fleet (Cloudflare Worker + KV/D1/DO) ──https:30228──> same panel
```

| Process | Unit | Bind | Purpose |
|---|---|---|---|
| Flask panel | `agentcontrol.service` | `127.0.0.1:30328` | UI, API, worker supervision, OpenCode proxy, settings sync, panel update trigger |
| HTTPS front | `agentcontrol-tls-front.service` | `0.0.0.0:30228` | HTTP→HTTPS redirect, TLS pass-through to Caddy, plain-HTTP machine paths |
| Caddy | `agentcontrol-caddy.service` | `127.0.0.1:30443` | TLS termination, reverse proxy, ACME HTTP-01 |
| OpenCode serve | `agentcontrol-opencode.service` or legacy panel child | `127.0.0.1:4096` | one shared AI coding backend |
| Cursor workers | `agentcontrol-worker@<uuid>.service` or legacy panel children | per-worker mgmt port | `agent worker` processes |
| Inbox watcher | `agentcontrol-inbox.service` | outbound only | OpenCode events → local outbox → Fleet |
| Backup/maintenance | `agentcontrol-backup*.service`, `agentcontrol-maintenance.service` | oneshot | nightly backup/verify/maintain, retention/alerts/version notice |
| Fleet Worker | Cloudflare | `*.workers.dev` / custom | optional multi-server dashboard, rollouts, settings transfer, Inbox hub |

Config: `/etc/agentcontrol/config.yaml` (repo `config.yaml` is normally a symlink
managed by the installer). Secrets: `/etc/agentcontrol` (`api-key`,
hashed `auth-password`, `totp.json`, `Caddyfile`, `opencode-secrets.json`,
`opencode-providers.env`, `opencode-serve-password`, `.env` bridge, optional `env`
systemd EnvironmentFile). State: `/var/lib/agentcontrol` (see `docs/CONFIG.md`).

Host systemd only: `app.py:ensure_host_panel()` refuses Docker. Isolated units
are used when `AGENTCONTROL_UNITS=1`; otherwise workers/OpenCode can still be
legacy children of the Flask panel cgroup. Worker/OpenCode IDs in `panel.db`
remain stable UUIDv5 values across migration.

## Panel authentication and authorization

1. Password lives hashed (Argon2) in `auth_password_file`. Missing password means
   `auth_enabled()` false and `GET /` renders `gate_setup.html`; setup endpoints
   stay open until configured (non-loopback setup requires `/etc/agentcontrol/setup-token`).
2. `POST /api/auth/login` verifies password (upgrading legacy plaintext on success),
   then optional TOTP (`pyotp`/configured TOTP file, ±1 window).
3. Successful login creates a row in `state_dir/sessions.db`: opaque random token,
   only SHA-256 stored, TTL `session_days` (default 30). Cookie
   `agentcontrol_session` is HttpOnly/SameSite=Lax/Secure on HTTPS (ProxyFix trusts
   one hop when `internal_port` is set).
4. `@app.before_request` guards `/api/*` except explicit open endpoints, validates
   same-origin for browser mutations, resolves actor and checks role
   (`read < ops < admin`). `/oc/*` has its own session/same-origin check.
5. Automation/Fleet use scoped tokens (`X-AgentControl-Token`, roles), panel
   session tokens from `POST /api/auth/login` with `X-AgentControl-Fleet: 1`
   (`X-AgentControl-Session`), or legacy password header/Bearer **only while TOTP
   is disabled**; enabled TOTP returns `401 code=totp_required`.
6. Every `/api/*` panel route is also aliased under `/api/v1/*`; route modules in
   `panel/routes/` resolve `app.py` globals through `routes/_live.py` so tests and
   runtime reassignments stay live. Every mutation is audited through
   `panel/audit.py` and same-origin checked.
7. Fleet dashboard has its own PBKDF2 password + optional TOTP, HttpOnly sessions,
   same-origin checks, AES-GCM encrypted server credentials/Inbox secrets when
   `FLEET_ENC_KEY` is set, and opt-in multi-user `owner`/`member` roles with
   explicit server/project grants and mandatory TOTP.

## Worker lifecycle

- `GET /api/folders` scans `scan_root` (default `/root`), skipping excluded names,
  dot-prefixed entries, and folders containing `.agentcontrol-ignore`.
- Integration flags (`cursor_enabled`, `opencode_enabled`) default on. Disabled
  integrations hide controls and reject stale mutation/open requests with
  `409 integration_disabled`; they do not kill active processes. OpenCode-only
  login works without a Cursor API key.
- Per-project locks serialize start/stop/restart; worker rows are updated
  conditionally by generation/identity rather than replacing all rows. Ports are
  reserved without holding a DB transaction across network waits.
- Optional isolated units (`AGENTCONTROL_UNITS=1`) run
  `agentcontrol-worker@<uuid>.service` and `agentcontrol-opencode.service` with
  root-owned descriptors in `/run/agentcontrol-services`; they are not `PartOf`
  the panel and do not auto-start after intentional stop/idle/reboot.
- Readiness prefers loopback `/readyz` and isolated unit MainPID match; stop waits
  for confirmed exit or bounded timeout and never signals a recycled PID. Legacy
  ownership falls back to process identity checks and log parsing only.
- Start (`POST /api/start/<name>`): validate folder/agent/API key/runtime
  requirements (`project_needs_docker` checks Docker socket for compose repos),
  resolve git origin (`ensure_worker_git`), choose management port, start isolated
  unit or detached `agent worker` process, persist worker row.
- `reconcile_state()` prunes only dead/old generations and never deletes new rows;
  it is synchronized per project. Intentional stop/idle release is not reported as
  an unexpected crash; unexpected failures may be restarted within limits.

## OpenCode

- One `opencode serve` on `127.0.0.1:4096`, started lazily or at panel startup by
  `ensure_serve()`; state/log in `state_dir/opencode-serve.json|.log`. A healthy
  running binary is never killed merely because a newer upstream release exists.
  Disabled OpenCode keeps `/oc/` available for existing sessions; new actions are
  gated.
- `scripts/update-opencode.sh` stages only the official binary (upstream bundles
  its web UI; no source patch/frontend build) and `--check` resolves the current
  stable upstream release. There is no pinned version or reviewed compatibility
  catalog. At runtime `panel/releases.py` resolves the latest stable official
  release directly from GitHub (`releases`, asset digest or `SHA256SUMS`,
  immutable tag revision), caches it in `state_dir/opencode-upstream.json`, and
  smoke-tests locally before activation.
- `candidate()` returns the cached upstream target when newer; `current_release()`
  recognizes an upstream release matching the installed version.
- `GET /api/opencode/versions` returns installed/web/running/latest,
  `verified`, `eligible`, `update_available`, `already_current`, `reason_code`,
  `checked_at`, policy/auto state, upstream metadata and durable job summary.
  `already_current` is distinct from `preflight_required` (UI shows **Already current**).
- Automatic official updates are controlled by `state_dir/opencode-update-policy.json`
  (`enabled` default true, `interval` default 21600s, `allow_major` default true)
  through `GET/POST /api/opencode/auto-update`. Monitor `auto_tick()` checks due
  upstream metadata, queues a job when newer, stages/smokes without interrupting
  active sessions, applies when `idle()`, and records state in
  `opencode-auto.json`. Manual `/api/opencode/update`, `/api/opencode/schedule`,
  and Fleet canary plans remain available.
- Prepare/apply execution (`releases.execute`) stages into `oc-releases/<job>`,
  validates archive/binary digests, revision, schema compatibility and smoke,
  requires no active sessions/PTY (`idle()`), snapshots OpenCode data, atomically
  flips `oc-releases/current`, restarts only OpenCode, verifies live
  version/API/web, and rolls back to `previous` on failure. Smoke accepts
  additive SQLite migrations only when the previous binary still starts on the
  migrated disposable copy; the target schema hash is journaled so rollback can
  keep additive data. Ambiguous state is `manual_recovery_required`; recovery
  never loops blindly.
- `/oc` and `/oc/<path>` proxy to OpenCode with prefix handling, auth/same-origin,
  SSE/WS and same-origin bridge injection (`__agentcontrol_bridge.js`) for mobile
  composer/deep links/presence. Official mode proxies OpenCode's own bundled web
  UI; legacy mode serves an existing local web build. Navigation injects the
  same-origin theme bootstrap; asset responses negotiate Brotli/Gzip and private
  cache headers while API/HTML/SSE/errors remain `no-store`.
- Launch handoff: when auth is enabled, `open` returns a one-time
  `/api/fleet/sso?token=…` path (TTL 60 s in runtime) unless TOTP blocks it;
  `opencode_sso_with_totp` (default true) controls TOTP launch support. Scoped
  multi-user launches use a separate short-lived grant/`ac_scoped` cookie and
  ownership checks.
- Provider keys managed by the panel live in `opencode-secrets.json` /
  `opencode-providers.env`; `apply_provider_config()` writes env references into
  `~/.config/opencode/opencode.json` and preserves permissions/model. OpenCode V2
  integration credentials live in `~/.local/share/opencode/opencode.db` table
  `credential`; the panel never edits that DB directly, using the loopback
  `/api/credential` API through `opencode_panel.py`. Legacy `auth.json` is
  imported once by migration and ignored afterward.

## Shared settings sync (Fleet ↔ panel)

Full contract and safety rules: `docs/SHARED_SETTINGS.md`.

- Panel `GET /api/settings/sync` (admin) exports OpenCode secrets, global
  `opencode.json`, model store and live credentials; `?capabilities=1` returns
  only `{version, enabled}`. `POST /api/settings/sync` applies only selected
  non-empty components and returns `applied`/`errors` (200/207/400); optional
  32-hex `request_id` makes retries idempotent and rejects changed payload reuse.
- Fleet `preview` returns public metadata only; `preflight` validates explicit
  target capability (`version:2, enabled:true`, typed error codes), and
  `transfer` copies directly to explicit targets. Large selections use encrypted
  D1 copy jobs (`fleet/src/jobs.ts:enqueueCopy`/`advanceCopy`) with source
  re-verification per batch; `pull`/`push`/saved-entry APIs remain deprecated
  compatibility only.
- Credentials merge through loopback APIs: identical entries reused, key entries
  with same ID replaced in place, OAuth entries never deleted (new active
  connection may be added); panel login/TOTP/sessions/tokens/config/Cursor
  settings are never copied. `restart_serve` restarts only target OpenCode.

## Security, audit and monitoring

- `panel/security.py`: Argon2 password hashing/upgrade, SHA-256 scoped tokens
  (`ac_<id>_<secret>`), sliding-window login limiter (10 failures / 5 min), and
  `state_dir/auth.log` for fail2ban.
- `panel/db.py`: `state_dir/panel.db` holds workers, audit, tokens, metrics,
  health, incidents, notify log, backup runs, meta plus Inbox local tables and
  scoped ownership tables (`panel/ownership.py`, `panel/agents/store.py`).
- Every mutating route calls `panel.audit.record`; `/api/audit` + CSV expose it.
- Monitor thread (`panel/monitor.py`) samples metrics, checks disk/cert/workers/
  updates, persists health, emits throttled alerts; notification channels live in
  `panel/notify.py`. `/metrics` exposes Prometheus text; `/status` is public
  read-only; `/api/terminal/ws` is admin-only PTY (config-switchable). The panel
  terminal uses vendored xterm.js/addon-fit loaded on demand, with paste,
  resizing (JSON resize messages to the PTY), light/dark theme and fullscreen.
- Backup/maintenance: `scripts/backup.py` host-native DB dumps + restic status/
  verify/maintain; `scripts/maintenance.py` retention, state backups, build
  cleanup, disk/cert/version notifications. Only fully successful daily runs
  advance success; verify results are separate.

## Fleet (Cloudflare Worker)

- Browser → Worker `/api/*` with HttpOnly session cookie (or `X-Fleet-Password`
  only while Fleet TOTP is disabled). Dashboard password is PBKDF2-hashed in KV;
  optional TOTP lives in `fleet_totp`. Server credentials and Inbox/settings
  secrets are AES-GCM encrypted when `FLEET_ENC_KEY` is set.
- Adding a server signs in to the panel with password (+ TOTP when needed) and
  stores the returned opaque panel session token; legacy `ac_…` tokens/password
  entries still work. Revoked panel session → Re-auth UI.
- Storage is pluggable: legacy KV registry (`servers` JSON) or D1 registry
  (`REGISTRY=d1`, `DB` binding, migrations `0001`–`0003`) with row revisions,
  encrypted credentials, activity, jobs and multi-user tables. Missing DB/key/
  schema fails closed rather than showing an empty server list. KV still handles
  UI, snapshots, health history, alerts and legacy shared entries.
- 5-minute cron checks authenticated `/api/health`, normalizes safe reason codes,
  stores hourly samples and sends transition alerts with per-channel retry/
  recovery semantics; 1-minute cron advances durable D1 jobs (`advance` leases,
  max 3 concurrent targets) and Inbox dispatch/alarm fallback.
- Durable rollout jobs (`POST /api/fleet/update-all`) are canary-first: required
  target SHA/instance/process status and health, then up to 3 parallel targets
  with 3 stable samples over 30s; failure/rollback/unknown state stops pending
  sends. Readiness (`GET /api/fleet/rollout/readiness`) is read-only and checks
  D1 migrations, immutable release metadata, protocol/SHA/isolation/health.
- Panel update dialog/POST uses explicit target selection; no implicit all-server
  fallback on empty selection; retries only confirmed failed/rolled-back targets
  on same SHA; cancels queued targets only. TOTP-enabled panels need signed-in
  Fleet dashboard; CI treats `totp_required` as manual warning.
- Settings copy: preview metadata only; preflight; direct transfer ≤3 inline or
  encrypted D1 copy job up to 40; typed codes/retryable/unknown_outcome; never
  automatic retry of ambiguous writes. UI lives in modular `fleet/ui/*`, built by
  `fleet/build.mjs` into single-file `fleet/public/index.html`.
- KV keys/limits/polling rules: `fleet/CLOUDFLARE.md`.

## Update path and one-time isolation bootstrap

`POST /api/update/apply` receives `{}` (UI/manual) or `{target, request_id}`
(Fleet protocol-2). `app.start_panel_update` launches `scripts/panel-update.sh`
through `systemd-run` in a transient unit outside the panel cgroup; targeted jobs
write a one-shot 0600 `state_dir/update-runtime-token` and `update-job.json`.
`panel/updates.py` validates immutable target/request IDs and dedupes retries.

`scripts/panel-update.sh` fetches `origin/main` (or verifies `AC_TARGET`), does
`git reset --hard` to the resolved immutable SHA, refreshes units/pip/backup
schedules, calls `enable-caddy.sh` with updater env, restarts `agentcontrol`,
polls `/health`, and for targeted jobs runs `verify_panel_update.py` against the
loopback runtime-only status endpoint using the token/job/updater PID, then
checks running process SHA/version/instance. Failure resets to `PREV_SHA` and
marks job `rolled_back`/`failed`; it never deploys moving `main`.

One-time isolation migration (`scripts/bootstrap_isolation.py`) runs from the
`enable-caddy.sh` hook only when the updater passes `AC_TARGET`+`AC_JOB_ID` or a
legacy updater sets `AC_ISOLATED=1` (hook resolves current HEAD and mints a job
ID). Direct manual `enable-caddy.sh` calls without those markers remain no-ops.
When not already isolated, helper backs up env/units/panel.db/sessions.db under
`state_dir/isolation-backup-*`, stops legacy panel-cgroup children (interrupting
active OpenCode/workers), installs the isolated units, atomically enables
`AGENTCONTROL_UNITS=1` in `/etc/agentcontrol/env`, logs
`isolation-bootstrap.log`; repeated runs are no-ops. Panels older than 1.19.3
(e.g. v1.18.0) reject updates before the updater can run; they require one local
root bootstrap/update. Never run helper/tests against live panel cgroups.

## Agent Inbox (local watcher → Fleet → devices)

```text
OpenCode serve (loopback)
  └─ scripts/agent-inbox.py / agentcontrol-inbox.service
       ├─ SSE /api/event + periodic /api/session reconciliation
       ├─ panel.db agent_runs / agent_requests / agent_events (dedup)
       └─ agent_outbox (seq, HMAC-signed batches) ──HTTPS──► Fleet /api/agent-inbox/v1/events
                                                              └─ INBOX_STORE DO (default) or optional INBOX_DB D1:
                                                                 sources, events, tasks, runs, deliveries, devices, preferences, presence
                                                                   └─ InboxScheduler DO: alarms + WebSocket invalidation
                                                                   └─ Web Push (VAPID/RFC 8291) / Telegram / ntfy
                                                                        └─ PWA / Fleet UI → one-click scoped or SSO panel launch
```

- Panel `/oc/` injects same-origin bridge JS for visibility/focus presence and
  deep-link navigation; never shares Fleet cookies or writes OpenCode sessions.
- Local watcher is event-driven plus bounded reconciliation; `agent_sources`
  tracks generation/sequence; `agent_requests` tracks permission/form prompts;
  `agent_events` dedups; outbox batches are HMAC-signed and retried. Pairing file
  (`/etc/agentcontrol/agent-inbox.json`) contains only source/key IDs, generation,
  Fleet HTTPS origin and ingest secret (0600, excluded from Shared settings/backups
  copying OpenCode data).
- Fleet Inbox stores durable DO/D1 state; `attention_rev` is separate from
  `revision`; `seen_rev`/`done_rev` are monotonic hi-water marks. Delivery
  dispatch uses leases/backoff/Retry-After, Web Push default, Telegram/ntfy with
  configurable delay/fallback, cancellation on read/open/done/state changes;
  ntfy relays through a paired panel's egress when available (shared Worker IPs
  are rate limited), direct publish only fallback. Device login uses short
  sessions + rotating opaque refresh tokens; revocation disables subscriptions.

## Multi-user Fleet and scoped OpenCode (opt-in)

Multi-user is off by default; requires `MULTIUSER=1`, registry D1 with
`migrations/0003_multiuser.sql`, verified Owner, and updated panels supporting
scoped launch. Missing DB/schema/session/policy fails closed; legacy password-only
Fleet sessions are not accepted while enabled.

- Roles are exactly `owner` and `member`; one active Owner enforced; grants are
  `all_projects` or explicit server/project IDs. Members see only granted
  projects/servers; personal Inbox, devices, channels/preferences and security are
  private even from Owner. Owner manages infrastructure/users/grants/audit.
- Login is password + mandatory TOTP or recovery code, single-use challenges,
  session revocation on auth/scope/epoch changes. Multi-user device login returns
  `device_auth_unavailable` (not supported yet).
- Scoped OpenCode launch: Fleet creates short grant bound to user/session/epoch/
  scope/server/project/session; panel issues one-time ≤60s ticket, redeems into
  distinct `ac_scoped` cookie (never admin cookie), limits to `/oc`/bridge and
  owned sessions; every request/SSE block revalidates local session/ownership.
- Shared OpenCode is a trusted-teammate boundary, not OS/process isolation; files
  and service credentials remain shared.
- Inbox adds additive per-user ownership columns/`unassigned_events`; signed
  ingest events without/conflicting owner are quarantined while source sequence
  advances; notifications resolve owner channels/preferences and check grants at
  dispatch/retry. Audit is Owner-only with bounded keyset/CSV export.
- Migration rehearsal tool `fleet/scripts/migrate-multiuser.mjs` operates only on
  local snapshots with operator operation IDs/checkpoints; never expose migration
  routes publicly. Rollback after personal writes requires fail-closed maintenance
  and compatible build, never flattening users back to shared auth.
