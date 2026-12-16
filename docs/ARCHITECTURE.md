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
| OpenCode serve | child of panel | `127.0.0.1:4096` | shared AI coding backend |
| Cursor workers | detached children | per-worker mgmt port | `agent worker` processes |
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
- Readiness: loopback `/readyz` on the management port; fallback scans the current
  log session for known success/error markers; last resort is `worker_ready_timeout`
  (45 s default, capped at 25 s for the log fallback).
- Stop: `SIGTERM` to the process group, then the entry is removed. Restart = stop +
  start. Idle release is enforced by the agent CLI itself.
- `reconcile_state()` prunes entries whose PID is gone; every listing calls it.

## OpenCode

- One `opencode serve` on `127.0.0.1:4096`, started lazily by `ensure_serve()`; PID
  and log in `state_dir/opencode-serve.json` / `opencode-serve.log`.
- Binary and web build are pinned in `scripts/opencode-versions.sh` (currently
  OpenCode 2.4.6 + Bun 1.4.4, patch `scripts/opencode-web-2.4.6.patch`). The
  private binary lives in `state_dir/opencode-bin/`; the frontend is `opencode-web`
  → `.opencode-web-builds/<version>.<random>`. Older patches stay in `scripts/`
  for upgrade reuse.
- `POST /api/opencode/open/<name>` returns 409 `install_required` only when the
  binary or web build is missing. A running build that differs from the pin keeps
  working; the newer version is offered as an optional, non-blocking upgrade
  (`GET /api/opencode/versions`, `POST /api/opencode/update`). Install is
  asynchronous (`POST /api/opencode/install`), guarded by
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
- A 5-minute cron checks `/api/health`, keeps hourly samples, and sends
  down/recovery alerts from the Fleet alert config.
- “Update all panels” is canary-first: the first server must return a new version
  and healthy `/health` before the rest are updated.
- Shared settings store: `fleet/src/settings.ts` owns KV
  `fleet_shared_settings`, payload filtering (`filterPayload`), public summaries
  (`summarizePayload`) and selection parsing (`parseSelection`). UI state lives in
  `fleet/public/index.html` (single inline script).
- KV keys/limits and polling rules: `fleet/CLOUDFLARE.md`.

## Update path

`POST /api/update/apply` → detached `scripts/panel-update.sh` (via `systemd-run` when
available, so the panel restart cannot kill it) → git fetch + `reset --hard
origin/main` → pip install → `enable-caddy.sh` → restart → `/health` poll → on
failure reset to the previous commit → `install-caddy.sh` + logrotate/fail2ban.
Progress/lock in `update.log` / `update.lock`. The UI polls `/api/update/status`.
Fleet's “Update all panels” updates one canary first and stops on failure.
