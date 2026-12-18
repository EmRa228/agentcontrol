# AgentControl — agent guide

Host-systemd panel (Flask) that starts/stops Cursor Cloud Agent workers, fronts a
shared OpenCode server, and pairs with an optional Cloudflare Workers **Fleet** UI.

## Efficient Coding Guidelines

- Prioritize task completion speed without
  sacrificing correctness.
- Make the smallest correct change that
  satisfies the request.
- Start implementation as soon as sufficient
  context is available.
- Read only files directly relevant to the
  current task.
- Avoid unnecessary repository-wide exploration.
- Batch independent file reads and searches
  when possible.
- Do not repeatedly inspect unchanged files.
- Do not perform unsolicited audits,
  refactoring, or optimizations.
- Keep reasoning focused and concise.
- Run targeted tests for modified functionality.
- Run broader tests when changes affect shared
  components, security, migrations, or critical paths.
- Avoid repeating successful tests unless
  relevant code has changed.
- Review the final diff once, unless new
  issues require further review.
- Stop when acceptance criteria are satisfied.
- Report tests actually executed and remaining risks.
- Never claim success if relevant tests fail.
- Never commit host-local/untracked artifacts (`PUSH.local.md`, local patch files,
  secrets) — check `git status` before staging.

**Read only what you need.** This file is the index; open one `docs/*.md` when the
task needs depth. The large UI files are `templates/index.html` (~1.2k lines),
`static/panel.js` (~2.6k lines), and `fleet/public/index.html` (~2k lines) — grep
by `id` / function name instead of reading them whole.

| Need | Open |
|---|---|
| Install / update / TLS / rollback / outages / troubleshooting | `docs/OPERATIONS.md` |
| Fleet Shared settings, OpenCode credentials, OpenRouter/OAuth copy, safe sync | `docs/SHARED_SETTINGS.md` |
| Endpoint list + auth model + sync payload contract | `docs/API.md` |
| Config keys, env vars, secrets, state files | `docs/CONFIG.md` |
| Backup config + ops | `docs/CONFIG.md` § Backup, `docs/OPERATIONS.md` § Backup operations |
| Process tree, worker/OpenCode/Fleet flows | `docs/ARCHITECTURE.md` |
| Local dev, tests, Fleet/JS checks, release checklist | `docs/DEVELOPMENT.md` |
| Fleet KV budget, KV keys, polling rules | `fleet/CLOUDFLARE.md` |
| Fleet deploy steps, CI secrets, troubleshooting | `fleet/README.md` |

## Files (verify line counts before reading)

| Area | Files |
|---|---|
| Panel helpers / app factory / hooks | `app.py` (~2.3k lines) |
| Route groups (blueprints) | `panel/routes/{auth,workers,opencode,proxy,settings,system,ops,backup}.py` |
| Typed config + notifications config | `panel/config.py` |
| SQLite (workers, audit, tokens, metrics, health, incidents) | `panel/db.py` |
| Argon2 passwords, API tokens, rate limiting, fail2ban log | `panel/security.py` |
| Audit trail | `panel/audit.py` |
| Telegram/webhook/email/ntfy notifications | `panel/notify.py` |
| Health/cert/disk checks | `panel/health.py` |
| Prometheus + metric samples | `panel/metrics.py` |
| Background monitor + alert transitions | `panel/monitor.py` |
| Admin browser PTY | `panel/terminal.py` |
| Browser sessions (SQLite) | `panel_sessions.py` |
| TOTP state, QR | `panel_totp.py` (`/etc/agentcontrol/totp.json`) |
| Shared OpenCode serve, `/oc/` proxy, credential sync helpers | `opencode_panel.py` |
| Edge bridge / proxy pool / xray | `cursor_bridge.py`, `proxy_pool.py`, `xray_client.py` |
| Git bootstrap / on-demand git details | `worker_git.py` |
| Panel UI (CSP-safe external JS) | `templates/index.html`, `templates/gate_*.html`, `static/panel.js` |
| Public status page | `templates/status.html` |
| HTTPS front + Caddy | `scripts/tls_front.py`, `scripts/install-caddy.sh`, `scripts/enable-caddy.sh` |
| Install / update / maintenance | `install.sh`, `scripts/panel-update.sh`, `bootstrap.sh`, `scripts/maintenance.py`, `scripts/install-fail2ban.sh`, `scripts/install-logrotate.sh`, `agentcontrol-maintenance.*` |
| Backup (nightly dumps + restic) | `scripts/backup.py`, `panel/backup_config.py`, `panel/routes/backup.py`, `agentcontrol-backup.*` |
| OpenCode install/update (pinned) | `scripts/install-opencode.sh`, `scripts/update-opencode.sh`, `scripts/build-opencode-web.sh`, `scripts/opencode-versions.sh`, `scripts/cleanup-builds.sh` |
| Version sync / password reset | `scripts/sync-versions.py`, `scripts/set-password.py` |
| Fleet Worker + UI | `fleet/src/index.ts`, `fleet/src/settings.ts`, `fleet/src/auth.ts`, `fleet/public/index.html`, `fleet/wrangler.jsonc` |
| Tests / CI | `tests/` (especially `tests/test_settings_sync.py`), `.github/workflows/ci.yml`, `.github/workflows/fleet-deploy.yml` |

## Runtime (do not change without updating docs/OPERATIONS.md)

```text
30228 public  agentcontrol-tls-front (scripts/tls_front.py)
   TLS        -> 127.0.0.1:30443  Caddy -> 127.0.0.1:30328 Flask
   plain HTTP -> 308 https://HOST:30228   (bare IP -> 30328, no ACME)
4096 loopback shared `opencode serve` (Basic auth from opencode-serve-password)
```

- Flask binds `bind_host: 127.0.0.1` on `internal_port`; Caddy never binds 80/443
  for the site (port 80 only for ACME HTTP-01).
- `public_hostname` set -> fixed ACME cert. Empty -> Caddy On-Demand TLS, approved
  per hostname by `GET /api/caddy/allow` (loopback only).
- Install/update order: `enable-caddy.sh` **before** restarting Flask,
  `install-caddy.sh` **after**.
- Never restart `agentcontrol` blindly: the shared OpenCode serve and Cursor
  workers run in its cgroup. Check running workers first. Restarting only
  `opencode serve` (`POST /api/opencode/restart` / sync `restart_serve`) does not
  restart panel login, but interrupts active OpenCode sessions.
- Services: `agentcontrol`, `agentcontrol-caddy`, `agentcontrol-tls-front`,
  `agentcontrol-inbox` (local Agent Inbox watcher; waits quietly until paired);
  timers: `agentcontrol-maintenance.timer`, `agentcontrol-backup.timer`,
  `agentcontrol-backup-maintain.timer`.
- Fleet Agent Inbox uses SQLite Durable Object `INBOX_STORE`, scheduler
  `INBOX_SCHEDULER`, optional D1 `INBOX_DB`, VAPID secrets, and panel watcher
  modules under `panel/agents/`; see `docs/OPERATIONS.md` § Agent Inbox and
  `fleet/README.md` § Agent Inbox.

## Hard invariants

- Host systemd only. `/etc/agentcontrol/HOST_ONLY` guards against Docker; the
  `Dockerfile`/`docker-compose.yml` are legacy and deprecated.
- Worker name `agentcontrol-<folder>`; ID is UUID v5 under a fixed
  `WORKER_NAMESPACE` — changing it breaks existing Cursor workers.
- Scan root defaults to `/root`; `.agentcontrol-ignore` (or `POST /api/hide/<name>`)
  hides a folder; `exclude_prefixes`/`exclude_dirs` filter names.
- Readiness prefers loopback `/readyz`; idle release defaults to 12 h.
- `panel-update.sh` runs `git reset --hard origin/main`: **push before rollout**.
- Panel UI polls every 2 s and pauses during modals; action buttons inside
  refreshed lists must use event delegation (`data-action`), never inline
  `onclick` (panel CSP blocks inline handlers). Fleet UI is one inline-script HTML
  file and does use `onclick`/delegated inline handlers — keep that separate.
- Panel password is an **Argon2 hash** in `auth-password`; reset with
  `scripts/set-password.py`. The API key stays plaintext in `api-key`.
  Never log or commit secrets (`api-key`, `auth-password`, `totp.json`,
  `notifications.yaml`, `opencode-secrets.json`, `env`, `.env`,
  `~/.local/share/opencode/opencode.db`, `~/.local/share/opencode/auth.json`).
- Fleet Shared settings may copy **only** OpenCode data. It must never touch panel
  login/TOTP/sessions/tokens/config/Cursor settings. OpenCode V2 credentials live
  in `~/.local/share/opencode/opencode.db` (`credential` table) — use the loopback
  `/api/credential` API via `opencode_panel.py`, never direct SQLite writes, and
  never delete OAuth credentials to replace them (provider revoke can invalidate
  shared refresh tokens). See `docs/SHARED_SETTINGS.md`.

## Auth

- `POST /api/auth/login` (password, then TOTP when enabled) creates a server-side
  session cookie (default 30 days, hashed tokens in `state_dir/sessions.db`).
- 10 failed attempts per client → 5-minute lockout (in-process) plus a fail2ban
  jail reading `state_dir/auth.log` (installed by `scripts/install-fail2ban.sh`).
- Automation/Fleet should use scoped tokens: `X-AgentControl-Token: ac_…` with
  roles `read` < `ops` < `admin`, or the opaque panel session token returned by
  `POST /api/auth/login` with `X-AgentControl-Fleet: 1` (sent as
  `X-AgentControl-Session`). **When panel TOTP is enabled, raw password header
  auth is closed** (`401 code=totp_required`); Fleet re-authenticates with
  password + TOTP and stores the session token.
- `/oc/*` requires a panel session/header and same-origin requests.
- First-run setup needs `/etc/agentcontrol/setup-token` from non-loopback clients
  (`?setup=TOKEN`); loopback is always allowed.
- TOTP setup is server-side: Settings -> authenticator -> QR -> verify 6 digits ->
  all sessions revoked. `pending_secret` stays inactive until verified.
- Fleet dashboard login has its own PBKDF2 password + optional TOTP in KV; while
  Fleet TOTP is enabled the `X-Fleet-Password` header path is closed.

## Security / operations

- `panel.db` (SQLite) holds workers, audit, tokens, metrics, health and incidents;
  `workers.json` is only a legacy import.
- Audit every mutating action (`panel.audit.record`); the UI reads `/api/audit`.
- The monitor thread (`panel/monitor.py`) checks disk/cert/workers/updates and
  sends Telegram/webhook/email/ntfy alerts from `notifications.yaml`.
- CSP uses a per-request nonce; panel JavaScript is external (`static/panel.js`).
  `TEMPLATES_AUTO_RELOAD` + `Cache-Control: no-store` let template/JS edits take
  effect without restart; Python changes still need a safe restart.
- `agentcontrol-backup.timer` runs `scripts/backup.py` nightly: DB dumps via
  `docker exec` (postgres/pgvector, mariadb, mysql, mongo, redis) + host restic.
  Config: nested `backup:` in `config.yaml`; secrets in `backup.restic.env_file`
  (`/etc/agentcontrol/backup.env`, 0600). Status: `state_dir/backup-status.json`,
  `backup_runs` table; the `backup` health check drives monitor alerts.
- A daily `agentcontrol-maintenance.timer` prunes metrics/health/audit, backs up
  `/etc/agentcontrol` + SQLite, cleans old OpenCode builds and checks versions.
- OpenCode upgrades go through `scripts/update-opencode.sh` (digest verification,
  3-way patch, build/smoke, atomic swap, rollback). No auto-apply.
- Fleet server credentials and Shared settings entries live in KV; set
  `FLEET_ENC_KEY` (base64 32 bytes) so they are AES-GCM encrypted at rest. Rotating
  it requires a migration plan.

## OpenCode

One shared `opencode serve` on loopback 4096. `POST /api/opencode/open/<name>`
ensures it and returns `/oc/?directory=…`. The patched frontend is built by
`scripts/build-opencode-web.sh` and must match the pinned source. Always read the
current pin from `scripts/opencode-versions.sh` (currently OpenCode 2.4.6, Bun
1.4.4, patch `scripts/opencode-web-2.4.6.patch`; older patches are kept for
upgrade/reuse). Mismatch returns `install_required`; install is async and logged to
`state_dir/opencode-install.log`. Upgrades: `scripts/update-opencode.sh --check` /
`--version X`, and `POST /api/opencode/update` (admin). It needs a matching
`scripts/opencode-web-<version>.patch`; `--reuse-patch` tries an older patch with
3-way apply. After a binary upgrade call `POST /api/opencode/restart`.

Provider/credential state:

- Panel-managed provider keys live in `/etc/agentcontrol/opencode-secrets.json` and
  `opencode-providers.env`; `opencode_panel.apply_provider_config()` merges
  provider env references into `~/.config/opencode/opencode.json`.
- OpenCode V2 integration credentials (OpenRouter key, OpenAI/OpenCode OAuth) live
  in `~/.local/share/opencode/opencode.db` table `credential`, accessed through the
  loopback `/api/credential` API. `auth.json` is legacy V1 input imported only once
  by migration; editing it later has no effect after migration. The panel's
  `GET/POST /api/settings/sync` exports/applies these credentials for Fleet.
- Error `401 {"error":{"message":"No cookie auth credentials found"}}` from
  OpenRouter means tracked OpenCode is sending no `Authorization` header because
  the target credential is missing/inactive; see `docs/SHARED_SETTINGS.md` and
  `docs/OPERATIONS.md` troubleshooting.

## Fleet

Hostname URLs only (Workers cannot fetch raw IPs). The dashboard password is hashed
in KV (`fleet_auth`; legacy `fleet_password`); browsers use an HttpOnly session
cookie; optional dashboard TOTP lives in `fleet_totp`. Per-server credentials live
in KV (panel session token preferred, legacy `ac_…` tokens/password still work) and
are forwarded as `X-AgentControl-Session` / `X-AgentControl-Token` /
`X-AgentControl-Auth` as appropriate. Cached first load (`/api/fleet/cache`), one
visible tab per 60 s, hidden tabs stop polling. A 5-minute cron checks `/api/health`,
stores hourly samples and sends down/recovery alerts (`/api/notifications`).
“Update all panels” is canary-first: one server must become healthy before the rest
are updated. Estimate KV writes before changing polling/caching: see
`fleet/CLOUDFLARE.md`.

**Shared settings** (`fleet/src/settings.ts`, Shared settings modal in
`fleet/public/index.html`): copies OpenCode settings and credentials between
servers with per-item and per-target selection. `GET /api/fleet/settings/preview`
returns metadata (never secrets); `POST /api/fleet/settings/transfer` copies
directly source → explicit targets; `pull` saves an encrypted entry in KV;
`push` sends selected items from an entry to explicit targets. Only OpenCode data
is touched. Full contract, credential merge rules, and troubleshooting:
`docs/SHARED_SETTINGS.md`.

Deploy: CI `.github/workflows/fleet-deploy.yml` deploys the Worker and syncs UI
to KV on `fleet/**` changes; `.github/workflows/ci.yml` runs Python tests, version
sync, Fleet TypeScript check and Wrangler dry-run.

## Verify

```bash
cd /opt/agentcontrol
./venv/bin/python -m unittest discover -s tests          # full suite (~144 tests, ~15 s)
./venv/bin/python -m unittest tests.test_settings_sync -v # sync/credential tests
cd fleet && npx tsc --noEmit && npx wrangler deploy --dry-run --outdir /tmp/fleet-dryrun-dist
curl -s http://127.0.0.1:30328/health
curl -s -o /dev/null -w '%{http_code} %{redirect_url}\n' http://127.0.0.1:30228/health
curl -s https://<public_hostname>:30228/health
curl -s https://<public_hostname>:30228/api/public/status
systemctl status agentcontrol agentcontrol-caddy agentcontrol-tls-front
systemctl list-timers agentcontrol-maintenance.timer
fail2ban-client status agentcontrol        # when installed
journalctl -u agentcontrol -u agentcontrol-caddy -u agentcontrol-tls-front -n 50
tail -n 50 /var/lib/agentcontrol/update.log
```

Browser work: verify a saved-session reload, `/oc/` assets, SSE
(`/oc/global/event`), and terminal WebSocket traffic. For Fleet HTML changes,
extract the inline `<script>` and run `node --check` on it.

## Release

1. Bump `version.json`, then run `python scripts/sync-versions.py` (updates
   `fleet/version.json`, `fleet/public/version.json`, `fleet/package.json`,
   `fleet/package-lock.json`). Docs-only changes do not need a version bump.
2. Run tests (`./venv/bin/python -m unittest discover -s tests`) and
   `npx tsc --noEmit` + `npx wrangler deploy --dry-run` in `fleet/`; update
   `docs/` and README if behavior changed.
3. Commit and push to `main` (CI runs tests, deploys Fleet on `fleet/**` changes,
   and can trigger panel rollout).
4. Roll out panels from Fleet (canary first) or `POST /api/update/apply`, then
   confirm `/health` and `update.log`.

User-visible behavior changes without a version bump are incomplete.
