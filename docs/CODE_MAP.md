# AgentControl code map

A dense router for coding agents. Read `AGENTS.md` first, then use the section
you need here instead of reading the repository top-to-bottom. Keep this file
and `docs/ARCHITECTURE.md` in sync when a module, flow, or invariant changes.
Current code baseline: `1.20.0` (always trust `version.json` over this note).

## Runtime topology

```text
Browser :30228 ──TLS──> agentcontrol-tls-front ──TLS front.sock (fallback :30443)──> Caddy ──HTTP :30328──> Flask (app.py)
   │ same-port HTTP+hostname -> 308 https://HOST:30228
   │ machine paths (/api/, /health, /metrics, /readyz) -> Flask plain HTTP
   └ /oc/* on Flask -> reverse proxy -> opencode serve 127.0.0.1:4096
Fleet Worker (Cloudflare) ──HTTPS:30228/api/...──> Flask via panel session/scoped token
Fleet Worker ── KV (UI/snapshot/alerts/legacy) + D1 (registry/jobs/audit/multi-user) + DO (Inbox)
```

| Piece | Unit / storage | Responsibility |
|---|---|---|
| Flask panel | `agentcontrol.service`, `app.py` | UI, auth/roles, worker lifecycle, OpenCode proxy, config/backup, update trigger |
| TLS front | `agentcontrol-tls-front.service`, `scripts/tls_front.py` | same-port TLS pass-through, HTTP redirect/machine-path split |
| Caddy | `agentcontrol-caddy.service`, generated `Caddyfile` | ACME/TLS termination and reverse proxy to loopback Flask |
| OpenCode | isolated `agentcontrol-opencode.service` or legacy Flask child | one shared `opencode serve` on `127.0.0.1:4096` |
| Cursor worker | isolated `agentcontrol-worker@<uuid>.service` or legacy Flask child | per-project `agent worker` process + management port |
| Inbox watcher | `agentcontrol-inbox.service`, `scripts/agent-inbox.py` | OpenCode SSE → local outbox → Fleet signed ingest |
| Fleet | `fleet/src/*.ts`, built `fleet/public/index.html` | multi-server dashboard, rollouts, settings transfer, Inbox hub |

Host systemd only: `app.py:ensure_host_panel()` rejects Docker; Docker files
are deprecated. Default loopback ports: front `30228`, Caddy upstream `30443`,
Flask `30328`, OpenCode `4096`.

## Python panel (`/` and `panel/`)

| File | Role / key symbols | Watch-outs |
|---|---|---|
| `app.py` (~2450 L) | Config load, `STATE_DIR`, auth/role hooks (`require_panel_auth`, `required_role`, `resolve_actor`, `same_origin_ok`), version/update trigger (`start_panel_update`), worker lifecycle (`reconcile_state`, `_start_worker`, `_stop_worker`, readiness), health snapshot (`panel_health_snapshot`), scheduled OpenCode callback, blueprint registration, `/api/v1` aliases, `app.run` main | Keep `_live.py` globals live; don't duplicate config defaults; changing restart/update path affects live hosts |
| `panel/routes/_live.py` | `LiveProxy` + `install()`: route modules resolve mutable app globals/functions dynamically | Tests monkeypatch `app.*`; route modules must not cache globals at import |
| `panel/routes/auth.py` | `/`, login/logout, sessions list/revoke, auth/setup status, first-run password/API-key setup | Open endpoints are explicitly allowlisted in `app.py`; preserve same-origin/TOTP behavior |
| `panel/routes/workers.py` | Folders, start/restart/stop, hide/unhide, details, logs, `/api/status`, `/api/ready/<name>` | Validate names through `folder_path`; stop must confirm exit |
| `panel/routes/opencode.py` | OpenCode status/ensure/install/versions/update/schedule/restart/open; `/oc` proxy, bridge JS and terminal WS | `/oc` is CSP/auth/same-origin boundary; credentials and sessions are sensitive |
| `panel/routes/settings.py` | Integration flags, bridge/model settings, OpenCode secrets/network model-store sync, TOTP lifecycle | Shared settings must remain OpenCode-only; never copy panel auth/config/Cursor settings |
| `panel/routes/proxy.py` | Xray client and proxy-pool settings/actions | Network mode writes `/etc/hosts`; proxy settings change serve env |
| `panel/routes/backup.py` | Backup status/history/settings, manual run, test alert | Schedule changes rewrite systemd timer drop-ins; use shared backup lock |
| `panel/routes/ops.py` | Audit + CSV, API tokens, notification settings/history/test, health/incidents, admin terminal WS | Admin-gated mutations; audit every mutation |
| `panel/routes/system.py` | Fleet bundle, agent status/update, SSO handoff, Caddy allow, ready/system/version/update/status/health/public status/OpenAPI/metrics | `/api/update/status?runtime=1` is internal updater channel; `/api/caddy/allow` is loopback-only |
| `panel/routes/inbox.py` | Local Inbox capabilities/pair/unpair/open/relay-ntfy/bridge presence | Pairing file contains HMAC secret; never expose it or put it in Shared settings |
| `panel/routes/scoped.py` | Multi-user scoped launch capabilities/issue/redeem/revoke | `ac_scoped` cookie is not a panel admin session; restrict to `/oc` |
| `panel/routes/__init__.py` | Blueprint list consumed by `app.py` | New route modules also need install loop in `app.py` |

### Panel support modules

| File | Role / key symbols |
|---|---|
| `panel/config.py` | Typed `Settings`, `NotificationConfig`, validation/defaults; config search `/etc/agentcontrol/config.yaml` → repo symlink → `config.example.yaml` |
| `panel/db.py` | `Store` over `state_dir/panel.db`: workers, audit, tokens, metrics, incidents, health, notify_log, backup_runs, meta |
| `panel/security.py` | Argon2 hashing/upgrade, scoped token create/verify (`ac_<id>_<secret>`), role hierarchy `read < ops < admin`, `LoginLimiter`, `auth.log` for fail2ban |
| `panel_sessions.py` | `SessionStore` over `state_dir/sessions.db`: opaque session, SHA-256 at rest, TTL, revoke/prune |
| `panel_totp.py` | Optional TOTP state in `/etc/agentcontrol/totp.json` (`enabled`, `secret`, pending); verification/recovery lifecycle |
| `panel/workers.py` | `AGENTCONTROL_UNITS` switch, per-project file locks, `/proc` identity, systemd `Managed` units, descriptors under `/run/agentcontrol-services`, stop/reap semantics |
| `panel/updates.py` | Process identity (`VERSION`, `SHA`, random `INSTANCE`), protocol-2 status/journal, one-shot runtime token, `request_job()` immutable target/request-id checks |
| `panel/releases.py` | Official upstream resolver (`refresh_upstream`, `read_upstream`), upgrade target (`candidate`, `current_release`), auto-update policy/state (`opencode-update-policy.json`, `opencode-auto.json`, `auto_tick`), artifact/digest validation, smoke/idle/schema checks, snapshot + atomic `current` switch + rollback, durable `opencode-job.json`, standalone idle-safe schedule (`opencode-schedule.json`, `scheduled_tick`) |
| `opencode_panel.py` | Official/legacy binary discovery, web/root/version, secrets + provider config, serve start/kill/health, `/oc` HTTP/SSE/WS proxy, launch SSO paths, loopback `/api/credential` list/apply, remote URL refresh |
| `opencode_network.py` | OpenCode network mode `direct`/`bridge`/`xray`, managed `/etc/hosts` block, serve env proxy vars, route tests/status |
| `cursor_bridge.py` | Cursor edge bridge config in `/etc/agentcontrol/.env`, hosts entry, bridge env, connectivity test |
| `proxy_pool.py` | Proxy-pool YAML config, subscription/link parsing, refresh/failover/health, `cursor_urlopen` |
| `xray_client.py` | Xray client config/status/tests, VLESS/share URL import, writes `/etc/agentcontrol/env` proxy vars |
| `worker_git.py` | Git remote template/override resolution, per-project git status/details, `.agentcontrol-git-remote` |
| `panel/health.py` | Disk/cert checks and health snapshot collection |
| `panel/metrics.py` + `panel/diskstats.py` | Metric sampling/persistence, bounded history, Prometheus text, per-device disk busy accounting |
| `panel/monitor.py` | Background monitor loop: health, worker/update notifications, metrics sampler; `PANEL_DISABLE_BACKGROUND=1` disables |
| `panel/notify.py` + `panel/audit.py` | Multi-channel notifications/history; audit record helper |
| `panel/system_info.py` | Process-local single-flight sampling cache (CPU/RAM/disk/net/container stats) |
| `panel/terminal.py` | Admin PTY WebSocket server using `pty.fork`/`simple-websocket`; panel UI renders it with vendored xterm.js (`static/vendor/xterm/`) |
| `panel/backup_config.py` + `panel/backup_files.py` | Backup config defaults/validation/masking/timer drop-ins; dump writer, checksum, retention; actual CLI in `scripts/backup.py` |
| `panel/ownership.py` | Multi-user scoped launch grants, `scoped_sessions`, `session_ownership`, `run_ownership` tables in `panel.db`; ownership checks/revocation |
| `panel/agents/opencode_v2.py` | Minimal loopback OpenCode V2 HTTP/SSE client (sessions, permissions/forms, SSE parser) |
| `panel/agents/watcher.py` | Standalone Inbox watcher loop: SSE + periodic reconciliation + signed outbox + presence |
| `panel/agents/tracker.py` | Maps OpenCode events/session snapshots to local runs, requests, stalled checks; emits outbox events |
| `panel/agents/store.py` | Local Inbox SQLite tables in `panel.db`: `agent_*` meta/sources/runs/events/requests/outbox/errors |
| `panel/agents/outbox.py` | HMAC-SHA256 signed HTTPS outbox batches to Fleet ingest, retries/backoff/presence |

### Worker lifecycle (exact chain)

1. `list_folders()` scans `scan_root`, excludes dot names/`exclude_prefixes`/
   `exclude_dirs`/`.agentcontrol-ignore`.
2. `POST /api/start/<name>` → `_start_worker`: validates folder, integration flag,
   agent binary/API key, runtime requirements (`project_needs_docker`), resolves
   git remote (`ensure_worker_git`), chooses a free loopback management port.
3. If `processes.enabled()` (`AGENTCONTROL_UNITS=1`), `processes.Managed` writes
   `/run/agentcontrol-services/<unit>` descriptor and starts
   `agentcontrol-worker@<worker_id>.service` via systemd; otherwise starts a
   `Popen(..., start_new_session=True)` child in the panel cgroup.
4. Persists row in `panel.db` workers table (`pid`, `identity`, `worker_id`,
   `log_file`, `mgmt_port`, generation). `worker_id_for(name)` is stable UUIDv5;
   preserve it across restarts/migrations.
5. `worker_ready()` probes loopback `/readyz` on the management port; in
   isolated mode unit MainPID must match; log heuristics are fallback only.
6. `POST /api/stop/<name>` → `_stop_worker` stops unit/process group only after
   identity verification, waits for exit, deletes row. Never signal recycled PID.
   Restart is confirmed stop + start. Idle release is enforced by the agent CLI.
7. `reconcile_state()` prunes dead/old rows conditionally (`worker_delete` checks
   identity) and reconciles unit PIDs in isolated mode.

### OpenCode lifecycle and official releases

- `scripts/update-opencode.sh` is the single official staging resolver/installer
  (`--check` resolves latest stable, `--version X --dry-run` validates without
  touching active binaries, `--version X --stage EMPTY_DIR` stages the official
  binary; no source frontend patch/build). There is no pinned version file or
  reviewed compatibility catalog. `panel/releases.refresh_upstream()` resolves
  the latest stable official release directly from GitHub (asset digest/
  `SHA256SUMS` fallback, immutable tag revision), caches it in
  `state_dir/opencode-upstream.json`, and local `validate()`/`smoke()` gate
  activation. Smoke accepts additive schema migrations only after verifying the
  previous binary still starts on the migrated disposable copy, and records the
  target schema hash in `opencode-job.json` so rollback can keep additive data;
  destructive schema changes still fail as `migration_not_reversible`.
  Auto-update waiting/policy and retry state live in
  `opencode-update-policy.json`, `opencode-auto.json`, `opencode-schedule.json`
  and `opencode-job.json`. When OpenCode is enabled, the panel header shows its
  version next to the panel version and the ⟳ refresh button checks both panel
  and OpenCode updates.
- `panel/releases.candidate(installed, root)` returns the cached upstream release
  only when it is newer; `current_release(installed, root)` recognizes an
  installed version matching that release. `/api/opencode/versions` returns
  `installed`, `web`, `running`, `latest`, `verified`, `eligible`,
  `update_available`, `already_current`, `install_required`, `reason_code`,
  `policy`, `auto`, `upstream`, `checked_at` and durable job summary. When the
  integration is enabled, panel load shows an update banner under the panel
  update banner (`Update now` / `Update when idle`) or an `Install now` banner
  with polling when `install_required` is true. `GET/POST
  /api/opencode/auto-update` persists `opencode-update-policy.json` (default
  enabled, 6-hour interval, major allowed); monitor `auto_tick()` checks, stages
  and applies official updates when idle, retries stuck queued jobs and starts
  `running` stages again after a crash.
- `/oc/` public static assets are served with upstream `br`/`gzip` negotiation
  and private caching (immutable only with the build token; otherwise no-cache),
  while API/SSE/HTML/SSO stay `no-store`. Navigation HTML injects the external
  same-origin theme bootstrap so fresh OpenCode sessions default to light, and a
  launch bootstrap so `?directory=` still opens the requested project after
  official OpenCode restores its last active session.
- Fleet legacy panel repair `POST /api/fleet/:id/legacy-bootstrap`: owner-only
  fixed admin-terminal `systemd-run` command for pre-1.19.3 panels; it resets to
  `origin/main` and runs `install.sh`, which passes the updater target/job to
  `enable-caddy.sh` → `bootstrap_isolation.py` automatically. No hand-run SSH
  migration is required.
  validates digests/schema/smoke, waits for `idle()` (no active sessions/PTY),
  snapshots `~/.local/share/opencode`, atomically flips `oc-releases/current`,
  restarts only `agentcontrol-opencode.service`, verifies runtime/version/web/API,
  and rolls back to `oc-releases/previous` on failure. Ambiguous state is
  `manual_recovery_required`; never loop blindly.
- Standalone idle-safe scheduling: `GET/POST /api/opencode/schedule` persists
  `state_dir/opencode-schedule.json`; monitor's `scheduled_tick` handles manual
  schedules first and then `auto_tick` for automatic official updates, downloading/
  staging without interrupting active sessions and applying only when due and
  idle. `POST /api/opencode/update` with `force: true` (UI/Fleet **Update now**)
  skips idle checks and restarts OpenCode immediately, interrupting active
  sessions. Fleet has a separate D1 sequential canary plan
  (`fleet/src/jobs.ts:enqueueOpencode`/`advanceOpencode`) with optional `force`.
- `ensure_serve()` starts one shared serve lazily (or at panel startup), using
  `OPENCODE_SERVER_PASSWORD` from `opencode-serve-password`; state/log in
  `opencode-serve.json`/`.log`. `/oc` proxy strips hop headers, enforces panel
  session/same-origin, preserves SSE/WS, injects `<base href="/oc/">` so deep
  session routes load relative assets, and injects `__agentcontrol_bridge.js`.
  Provider secrets live in `opencode-secrets.json` + `opencode-providers.env`;
  `apply_provider_config()` writes provider references into
  `~/.config/opencode/opencode.json`. V2 credentials live in
  `~/.local/share/opencode/opencode.db` and are accessed only through loopback
  `/api/credential` helpers in `opencode_panel.py`.

### Panel update and one-time isolation bootstrap

1. `POST /api/update/apply` (`panel/routes/system.py`) accepts empty body (UI
   manual update) or `{target: 40-hex, request_id: 32-hex}` (Fleet protocol-2).
   `app.start_panel_update` checks OpenCode operation stage, update lock, script
   presence, runtime token for targeted; it launches `systemd-run` transient unit
   outside the panel cgroup with `AC_TARGET`, `AC_JOB_ID`, `AC_ISOLATED=1`,
   `INSTALL_DIR`, `STATE_DIR`, `CONFIG_DIR`.
2. `panel/updates.request_job()` validates immutable target/request ID, dedupes
   retry, checks `git ls-remote origin main`, writes `update-job.json`, launches.
3. `scripts/panel-update.sh` fetches/resolves `origin/main` (or verifies
   `AC_TARGET`), `git reset --hard`, installs/refreshes units, pip deps, backup
   schedules, calls `scripts/enable-caddy.sh`, restarts `agentcontrol`, verifies
   `/health` and (targeted) `scripts/verify_panel_update.py` using runtime token +
   matching job/lock PID. On failure resets to `PREV_SHA`; never deploys moving
   `main`.
4. `scripts/enable-caddy.sh` hook invokes `scripts/bootstrap_isolation.py` only
   during an updater run: newer updater passes `AC_TARGET`+`AC_JOB_ID`; legacy
   updaters set `AC_ISOLATED=1` (and omit target/job), so the hook resolves current
   checkout SHA and mints a 32-hex job ID. Direct Caddy refreshes without those
   env values are no-ops.
5. `bootstrap_isolation.py` if `AGENTCONTROL_UNITS!=1` backs up env/units/
   `panel.db`/`sessions.db` under `state_dir/isolation-backup-*`, stops legacy
   panel-cgroup children (interrupting active OpenCode/workers), installs the
   three units, atomically writes `AGENTCONTROL_UNITS=1` to `/etc/agentcontrol/env`,
   logs `state_dir/isolation-bootstrap.log`; repeated calls are no-ops on error it
   restores env and never blocks the authorized updater.
6. Live safety: never run the helper or tests against the live panel cgroup;
   tests must mock `stop_legacy_processes` and `subprocess.run`. Panels older than
   `1.19.3` (e.g. `1.18.0`) reject update before the updater runs and cannot be
   fixed remotely without a one-time local root bootstrap.

### Auth, roles, ownership, UI

- `require_panel_auth()` in `app.py` resolves actors from browser session,
  scoped token `X-AgentControl-Token`, panel session token
  `X-AgentControl-Session` (Fleet login), legacy `X-AgentControl-Auth`/Bearer
  password (closed when TOTP enabled → `401 code:totp_required`). Open routes are
  allowlisted; `/api/v1/*` aliases mirror all `/api/*` Flask rules; mutations
  require same-origin browser requests and `audit.record`.
- Panel pages: `templates/index.html` markup + inline CSS, external
  `static/panel.js` and `static/settings-nav.js` (CSP-safe; delegated
  `data-action`, no inline JS). `TEMPLATES_AUTO_RELOAD` + `no-store` on `/`.
- Multi-user scoped launch lives in `panel/routes/scoped.py` +
  `panel/ownership.py`: Fleet creates short-lived grant (60 s), panel redeems to
  distinct `ac_scoped` cookie, only `/oc`/bridge allowed; ownership checked on
  every proxied OpenCode request/SSE block. Shared OpenCode is a
  trusted-teammate boundary, not OS isolation.

## Fleet Worker (`fleet/src/`)

| File | Role / key symbols |
|---|---|
| `index.ts` (~2400 L) | Worker entry, `Env`, routing/auth/role gates, proxy helpers, server CRUD/reauth, snapshots/cache, notifications, settings transfer, OpenCode control, scheduled handler (5-min health, 1-min jobs/Inbox) |
| `auth.ts` | Fleet dashboard password PBKDF2 + TOTP, HttpOnly sessions, login challenges, AES-GCM `protectSecret`/`revealSecret`, same-origin |
| `identity.ts` | Multi-user schema access, users/roles/grants, password+TOTP login challenges, opaque sessions, recovery codes, rate limits, scoped launch grants, audit retention |
| `multi_http.ts` | Multi-user HTTP handlers (`/api/me*`, users/invite/bootstrap/roles, TOTP, password, sessions) and authorization helpers |
| `registry.ts` | `REGISTRY` modes (`kv`/`freeze`/`d1`/`rotate`), D1 server/credential rows, row-revision writes, migration/rotation/export |
| `jobs.ts` | D1 rollout jobs (canary-first, 3 concurrent, stable samples, regression), OpenCode sequential plans, large settings copy jobs, `advance` leases/cron |
| `capabilities.ts` | Settings-sync target capability preflight `{version:2,enabled}` and typed error/retry codes |
| `settings.ts` | Shared settings payload sanitize/filter/summary, encrypted legacy/shared KV store, explicit `directSelection` |
| `health.ts` | Normalize panel health into safe reason codes/severity; rollout eligibility/regression |
| `totp.ts` | WebCrypto TOTP generation/verification RFC 6238 |
| `webpush.ts` | WebCrypto RFC 8291/8292 VAPID push encryption/send |
| `device.ts` | Remember-device short sessions + rotating refresh tokens in D1, revocation |
| `inbox.ts` (~2400 L) | Agent Inbox ingest/HMAC, task projection/actions, delivery dispatch/backoff, Web Push/Telegram/ntfy, Durable Object `InboxScheduler`, Fleet Inbox API, grant validation |
| `inbox_store.ts` / `inbox_schema.ts` | SQLite Durable Object `InboxStore` with D1-compatible facade; schema exported to migrations |
| `inbox_icon.ts` | Deterministic per-chat PNG icon |
| `batch.ts` / `http.ts` | Bounded concurrency helper / JSON response helper |
| `notify.ts` | Fleet alert delivery/backoff |

**Storage modes:** KV-only legacy (`servers` JSON, `fleet_ui_html/version`,
snapshot/health/notify/shared settings) or D1 registry (`REGISTRY=d1`, `DB`
binding, `servers` + encrypted `server_credentials` + `activity` + `registry_state`
+ `jobs` + `job_targets`, optional multi-user tables from `0003_multiuser.sql`).
D1 jobs/rollouts/copy are durable and leased; `advance()` runs on the 1-minute
cron and is idempotent. Inbox defaults to DO `INBOX_STORE` + `INBOX_SCHEDULER`
(alarms/WS invalidation), with optional independent `INBOX_DB` D1; never reuse
registry `DB`. Missing binding/key/schema fails closed, never acts as empty list.

### Fleet UI (`fleet/ui/` → `fleet/public/index.html`)

- Sources: `index.html` (markup + `<!-- include:foo.js -->` markers),
  `core.js` (cache/snapshot state), `boot.js` (bootstrap), `dashboard.js`
  (servers/health), `projects.js` (project actions/auth/device), `workers.js`,
  `operations.js` (rollout jobs/update/readiness), `opencode.js` (OpenCode
  schedules/plans), `copy.js` (shared settings transfer), `distribution.js`
  (alerts/proxy push), `settings.js` (server/security), `users.js` (multi-user
  management/audit), `inbox.js` (tasks/sources/devices/push/channels), `pwa.js`
  (install/service-worker/version watchdog).
- `fleet/build.mjs` inlines includes, replaces `__FLEET_VERSION__`, validates
  inline script syntax, writes single-file `public/index.html`; `--check` fails
  on drift. Never edit generated `fleet/public/index.html` directly.
- Browser deps live outside repo (`BROWSER_DEPS=/tmp/ac-browser` or
  `/tmp/opencode/ac-browser`): `tests/browser.mjs` panel/Fleet UI,
  `tests/multiuser.mjs` O/A/B/X isolation, `tests/loopback.mjs` Flask synthetic
  OpenCode proxy/SSE/WS.

## Scripts, systemd units, workflows

| Path | Purpose |
|---|---|
| `bootstrap.sh` | root fetch/reset current repo + `exec install.sh` (install path, not `panel-update.sh`) |
| `install.sh` / `install-wizard.sh` | host install, packages, venv, config/secrets, units, Caddy, backups, maintenance; wizard writes config |
| `scripts/panel-update.sh` | updater fetch/verify/reset/install/restart/verify/rollback; invokes `enable-caddy.sh` with updater env |
| `scripts/enable-caddy.sh` / `scripts/install-caddy.sh` | config internal ports + Caddy setup; install Caddy binary/Caddyfile/TLS front + units |
| `scripts/bootstrap_isolation.py` | one-time update-authorized legacy → isolated units migration with backups |
| `scripts/verify_panel_update.py` | loopback runtime SHA/job/lock/token verification |
| `scripts/update-opencode.sh` / `scripts/install-opencode.sh` | resolve/stage official OpenCode candidates / install latest official binary |
| `scripts/activate-opencode.py` | systemd `agentcontrol-oc-update.service` entrypoint; resume/execute journal and rollback |
| `scripts/backup.py` / `scripts/maintenance.py` | nightly DB/restic backup + verify/maintain / daily retention, cleanup, alerts, version notification |
| `scripts/agent-inbox.py` | entrypoint for `agentcontrol-inbox.service` (calls `panel/agents/watcher.py`) |
| `scripts/tls_front.py` | same-port TLS pass-through + HTTP splitter |
| `scripts/sync-versions.py` / `scripts/set-password.py` | version file synchronization / Argon2 password setter |
| `scripts/service-exec.py` | reads root-owned `/run/agentcontrol-services/<unit>` descriptor for isolated units |
| `scripts/cleanup-builds.sh` / `scripts/install-logrotate.sh` / `scripts/install-fail2ban.sh` | maintenance helpers |
| `scripts/migrate-from-docker.sh` / `scripts/setup-xray-proxy.sh` / `scripts/apply-xray-client.py` | migration/legacy network helpers |
| root `agentcontrol*.service` / `*.timer` | panel, TLS front, Caddy, isolated worker/OpenCode/update, backup daily/maintain/verify, maintenance, Inbox |
| `.github/workflows/ci.yml` | panel ruff/compile/version/unittest, Fleet build/test/tsc/browser/loopback/wrangler dry-run, shell syntax |
| `.github/workflows/fleet-deploy.yml` | deploy Worker/UI to Cloudflare/KV/D1 migrations; optional Fleet `/api/fleet/update-all` (TOTP panels require signed-in dashboard) |
| `.github/workflows/fleet-d1.yml` | manual/operator D1 provision/activation workflow |

## Data inventory (details in `docs/CONFIG.md`)

- `state_dir/panel.db`: `workers`, `audit`, `tokens`, `metrics`, `incidents`,
  `health`, `notify_log`, `backup_runs`, `meta`, `agent_*` Inbox local tables,
  `launch_grants`, `scoped_sessions`, `session_ownership`, `run_ownership`.
- `state_dir/sessions.db`: browser session token hashes/TTLs.
- `state_dir` files: `update.log`, `update.lock`, `rollout.flock`,
  `update-job.json`, `update-runtime-token`, `isolation-backup-*`,
  `isolation-bootstrap.log`, `opencode-job.json`, `opencode-schedule.json`,
  `opencode-update-policy.json`, `opencode-auto.json`, `opencode-upstream.json`,
  `opencode-serve.json|log`, `opencode-model-store.json`, `opencode-install.log`,
  `oc-releases/current|previous|<job>|snapshot-<job>`, `backup-status.json`,
  `backup.log`, proxy/xray status caches, Inbox pairing in
  `/etc/agentcontrol/agent-inbox.json` (`0600`).
- `/etc/agentcontrol`: `config.yaml`, `api-key`, hashed `auth-password`,
  `setup-token`, `totp.json`, `opencode-secrets.json`,
  `opencode-providers.env`, `opencode-serve-password`, `.env` (bridge),
  `env` (systemd/AGENTCONTROL_UNITS), `Caddyfile`, backup env.
- OpenCode: `~/.config/opencode/opencode.json`,
  `~/.local/share/opencode/opencode.db` (`credential`), legacy `auth.json`.
- Fleet KV: UI HTML/version, snapshots, health/notify state, legacy shared
  settings, dashboard auth/TOTP/sessions/login-lock keys, legacy registry list.
- Fleet D1 (`DB`, registry): `servers`, `server_credentials`, `activity`,
  `registry_state`, `jobs`, `job_targets`, multi-user users/sessions/challenges/
  recovery/grants/audit/launch grants (`0003_multiuser.sql`).
- Agent Inbox DO (`INBOX_STORE`) or optional `INBOX_DB`: `sources`, `events`,
  `tasks`, `task_runs`, `task_changes`, `deliveries`, `devices`, `device_sessions`,
  `refresh_tokens`, `preferences`, `presence`, `subscriptions`, `action_tokens`,
  `audit`, `idempotency`, `unassigned_events`; `INBOX_SCHEDULER` holds alarms/WS.

## Test map

| Suite | Covers |
|---|---|
| `tests/test_web_routes.py`, `test_security.py`, `test_panel_totp.py`, `test_api_key_setup.py` | panel auth/roles/CSP/routes/setup/TOTP |
| `test_lifecycle.py`, `test_worker_*`, `test_opencode_panel.py`, `test_official_*` | worker lifecycle, OpenCode serve/proxy/oauth credentials, official releases, update trigger |
| `test_bootstrap_isolation.py` | mocked helper + legacy hook fallback; **never** real processes |
| `test_settings_sync.py` | Shared settings export/apply, credential merge/idempotency, preflight and retry safety |
| `test_agent_inbox.py`, `test_agent_inbox_routes.py` | watcher/tracker/outbox/pairing/open |
| `test_scoped_launch.py`, `test_multiuser_migration.py` | scoped launch ownership, local migration rehearsal |
| `test_backup*`, `test_notifications.py`, `test_caddy_allow.py`, `test_tls_front.py`, `test_host_runtime.py`, `test_opencode_network.py`, `test_proxy_*`, `test_share_url.py`, `test_diskstats.py` | host/network/backup/health boundaries |
| `fleet/test.mjs`, `fleet/test-inbox.mjs` | Worker/D1/storage/rollouts/settings/Inbox/push/multiuser via Node `node:sqlite` fixture |
| `tests/browser.mjs`, `tests/multiuser.mjs`, `tests/loopback.mjs` | Playwright synthetic UI + Flask synthetic OpenCode/SSE/WS |

Run from repo root with isolated state:

```bash
PANEL_DISABLE_BACKGROUND=1 STATE_DIR="$(mktemp -d)" ./venv/bin/python -m unittest discover -s tests
(cd fleet && npm test && npx tsc --noEmit && npx wrangler deploy --dry-run --outdir /tmp/fleet-dryrun-dist)
BROWSER_DEPS=/tmp/ac-browser node tests/browser.mjs
BROWSER_DEPS=/tmp/ac-browser node tests/multiuser.mjs
PYTHON=/opt/agentcontrol/venv/bin/python BROWSER_DEPS=/tmp/ac-browser node tests/loopback.mjs
```

Backup/restore tests skip real Restic when unavailable (report BLOCKED, not PASS).
For targeted work use the module's test name(s), then broaden for shared code,
migrations, auth/security, update flow, or OpenCode release changes.

## Release / deploy pipeline

1. User-visible change: update `version.json` (`version`, `updated`), run
   `python3 scripts/sync-versions.py`, then `npm --prefix fleet run build`
   (updates `fleet/version.json`, `fleet/public/version.json`,
   `fleet/package.json`, `fleet/package-lock.json`, generated UI version).
   Docs-only change: no version bump.
2. Run local checks; stage **explicit files only** (never stage local ignored
   files or credentials). Commit and push to `main`; updater `git reset --hard`
   discards uncommitted local changes.
3. GitHub Actions on exact SHA:
   - `CI`: panel ruff/compile/version/tests + Fleet build/test/tsc/browser/loopback/dry-run + shell syntax.
   - `Deploy Fleet Worker`: build/test/deploy Worker + sync UI to KV; applies
     idempotent D1 migrations; optional `/api/fleet/update-all` (TOTP panels return
     `totp_required` — owner must run signed-in dashboard update).
   - `fleet-d1.yml`: manual D1 provisioning/activation; never point `REGISTRY=d1` at missing DB.
4. Live deploy: update checkout (or let updater resolve target), restart/verify
   `/health`, `/api/version`, running process SHA, `update.log`, active
   OpenCode/worker PIDs where applicable. Panel updates never claim success from
   stale checkout or old process; rollback requires verified previous pair and
   data-schema compatibility.

## Change recipes and invariants

- **New panel endpoint:** add blueprint handler in `panel/routes/<group>.py`
  (use `_live` globals), register blueprint in `app.py` if new module; rely on
  `require_panel_auth` unless adding to explicit open allowlist; enforce
  role/same-origin/validation; `audit.record` mutations; add row to
  `docs/API.md` and test in `tests/`.
- **Config/env/state:** update `app.py:load_config`/`config.example.yaml`,
  `docs/CONFIG.md`, and reload/restart impact. Keep secrets 0600 and out of logs.
- **Worker/OpenCode lifecycle:** preserve stable UUIDv5 IDs, PID identity checks,
  per-project locks, isolation switch; never kill/reuse unrelated PIDs; never
  write OpenCode `opencode.db` directly; route credential changes through
  loopback API/helpers; idle check before OpenCode switch.
- **Panel updater/bootstrap:** keep target/request validation, runtime token,
  lock/verification, rollback; never invoke `bootstrap_isolation.py` against a
  live cgroup outside an explicit update; keep direct `enable-caddy.sh` no-op
  unless updater env is present.
- **Fleet storage/jobs:** preserve KV read cost rules; no secret values in
  snapshots/previews/responses; D1 writes leased/idempotent/actor-scoped; check
  `fleet/CLOUDFLARE.md` for quota implications; never add IP URLs to Fleet.
- **UI:** edit `fleet/ui/*`, build to `public/index.html`; panel UI edit
  `templates/index.html` + `static/panel.js` respecting CSP/delegated actions.
- **Inbox:** keep dedup/gap/HMAC/sequence semantics, delivery leases/backoff,
  actor ownership and push privacy; use synthetic fixtures only.
- **Docs:** keep `AGENTS.md`, this map, `docs/ARCHITECTURE.md`, `docs/API.md`,
  `docs/CONFIG.md`, `docs/OPERATIONS.md`, `docs/DEVELOPMENT.md`,
  `docs/SHARED_SETTINGS.md`, `README.md`, `fleet/README.md` aligned with code.
