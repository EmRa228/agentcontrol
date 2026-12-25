# Configuration, secrets, state

Config search order (`load_config`): `/etc/agentcontrol/config.yaml` →
`<repo>/config.yaml` (symlink) → `<repo>/config.example.yaml`. Missing keys get the
defaults below; environment variables can override several.

## `config.yaml`

| Key | Default | Notes |
|---|---|---|
| `port` | `30228` (`PORT`) | public HTTPS port (front + Fleet URLs) |
| `internal_port` | unset / `0` (`INTERNAL_PORT`) | Flask loopback port; unset = Flask serves `port` directly (no Caddy) |
| `https_internal_port` | `30443` (`HTTPS_INTERNAL_PORT`) | Caddy TLS upstream |
| `bind_host` | `""` (`BIND_HOST`) | set to `127.0.0.1` by `enable-caddy.sh` |
| `public_hostname` | `""` (`PUBLIC_HOSTNAME`) | fixed ACME name; empty = On-Demand TLS |
| `tls_cert_file`, `tls_key_file` | `""` | reuse an existing certificate |
| `acme_email` | `""` (`ACME_EMAIL`) | Let's Encrypt account email |
| `session_days` | `30` (`SESSION_DAYS`) | browser session TTL |
| `cursor_enabled` | `true` | boolean UI/API switch for Cursor worker actions; doesn't stop running processes |
| `opencode_enabled` | `true` | boolean UI/API switch for OpenCode actions; panel login remains independent |
| `max_login_attempts` | `10` | failures before a lockout |
| `lockout_seconds` | `300` | lockout duration |
| `monitor_interval_seconds` | `60` | health/alert loop |
| `metrics_interval_seconds` | `15` | metric sample interval |
| `metrics_retention_hours` | `168` | metric retention |
| `update_check_seconds` | `21600` | background update check |
| `disk_warn_percent` / `disk_crit_percent` | `85` / `95` | alert thresholds |
| `cert_warn_days` / `cert_crit_days` | `21` / `7` | certificate thresholds |
| `status_page_enabled` | `true` | public `/status` + `/api/public/status` |
| `metrics_public` | `false` | `/metrics` without token/loopback |
| `terminal_enabled` | `true` | admin browser terminal |
| `terminal_shell` | `/bin/bash` | PTY shell |
| `terminal_max_seconds` | `3600` | terminal session cap |
| `notifications_file` | `/etc/agentcontrol/notifications.yaml` | alert channels |
| `scan_root` | `/root` (`SCAN_ROOT`) | project folders = direct children |
| `idle_release_seconds` | `43200` (`IDLE_RELEASE_SECONDS`) | passed to `agent worker` |
| `worker_ready_timeout` | `45` (`WORKER_READY_TIMEOUT`) | readiness fallback window |
| `exclude_prefixes` | `["."]` | skip names starting with these |
| `exclude_dirs` | `[]` | skip exact names |
| `api_key_file` | `/etc/agentcontrol/api-key` (`API_KEY_FILE`) | Cursor key |
| `auth_password_file` | `/etc/agentcontrol/auth-password` (`AUTH_PASSWORD_FILE`) | panel password |
| `state_dir` | `/var/lib/agentcontrol` (`STATE_DIR`) | state/logs |
| `agent_bin` | `""` (`AGENT_BIN`) | empty = search PATH / `~/.local/bin` |
| `default_model` | `""` (`DEFAULT_MODEL`) | appended to the Cursor URL + `CURSOR_MODEL` |
| `git_remote_template` | `""` (`GIT_REMOTE_TEMPLATE`) | e.g. `git@host:org/{name}.git` |
| `git_remote_overrides` | `{}` | per-folder origin map |
| `opencode_bin` | `""` (`OPENCODE_BIN`) | empty = managed binary in `state_dir/opencode-bin` |
| `opencode_port` | `4096` (`OPENCODE_PORT`) | loopback only |
| `opencode_hostname` | `127.0.0.1` (`OPENCODE_HOSTNAME`) | keep loopback |
| `opencode_config_file` | `""` | optional override for OpenCode global config; empty = `$OPENCODE_CONFIG` or `~/.config/opencode/opencode.json` |
| `opencode_secrets_file` | `/etc/agentcontrol/opencode-secrets.json` | panel-managed provider keys/default model |
| `opencode_env_file` | `/etc/agentcontrol/opencode-providers.env` | provider env for `opencode serve` |
| `opencode_serve_password_file` | `/etc/agentcontrol/opencode-serve-password` | Basic auth for loopback serve |
| `opencode_sso_with_totp` | `true` | when false, TOTP panels disable the one-time Fleet OpenCode launch token and force normal login |
| `opencode_network_mode` | `direct` | `direct` / `bridge` / `xray` routing for OpenCode model traffic |
| `opencode_network_bridge_ip` | `193.163.201.14` | bridge host used in `bridge` mode |
| `opencode_network_domains` | `["api.opencode.ai","opencode.ai","models.dev"]` | domains routed in bridge/xray mode |
| `caddy_bin` | `""` | optional external Caddy (installer default: `state_dir/bin/caddy`) |

Per-project overrides: `<folder>/.agentcontrol-ignore` hides a folder;
`<folder>/.agentcontrol-git-remote` sets its origin (first line wins).
`exclude_dirs` in the shipped example contains incident/scratch names — treat it as
host-local policy, not product behavior.

## Backup (`backup:` in `config.yaml`)

Host-native backups: DB dumps via `docker exec` (no runner image to build) plus
host `restic`. Installed by `install.sh` (`agentcontrol-backup.timer` nightly,
`agentcontrol-backup-maintain.timer` weekly forget+prune; schedules editable in
Settings → Backup via timer drop-ins).

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | master switch; timers are disabled when `false` |
| `schedule` | `*-*-* 02:15:00` | systemd OnCalendar (server TZ; `timezone` overrides) |
| `maintain_schedule` | `Sun *-*-* 04:30:00` | restic forget+prune cadence |
| `verify_schedule` | `Sun *-*-* 05:00:00` | isolated restore/checksum verification cadence |
| `timezone` | `""` | optional, e.g. `Asia/Tehran` |
| `dump_dir` | `/var/backups/agentcontrol` | logical dumps per container |
| `keep_dumps_days` | `7` | local dump retention |
| `require_databases` | `false` | fail daily backup if discovery finds no databases (set true when DB backup is required) |
| `alert_on_failure` | `true` | alerts via `notifications.yaml` (`backup` event) |
| `healthcheck_url` | `""` | optional ping (`/fail` suffix on failure) |
| `databases.auto_discover` | `true` | find DB containers automatically |
| `databases.containers` | `[]` | explicit list overrides discovery |
| `databases.skip` | `[]` | container names to skip |
| `databases.include_redis` | `false` | opt-in Redis dumps; excluded by default because Redis is usually cache/ephemeral state |
| `databases.image_substrings` | postgres, pgvector, mariadb, mysql, mongo, redis | discovery matchers |
| `restic.repository` | `""` | `s3:` / `sftp:` / `rest:` / local path |
| `restic.password` | `""` | repo password (prefer `env_file`) |
| `restic.env_file` | `""` | file with `RESTIC_*`/`AWS_*` keys (0600) |
| `restic.paths` | see example | host paths in every snapshot |
| `restic.excludes_file` | `""` | restic exclude patterns |
| `restic.keep_last/daily/within_*` | 1 / 7 / 30d / 90d | retention |
| `restic.maintain_check_mode` | `none` | `metadata` / `subset` restic check |
| `restic.verify_mode` | `snapshots` | post-run verification level |

State: `state_dir/backup-status.json` (independent `daily`, `verify`, `maintain`
results and `running`/busy state), `backup.log`, `backup_runs` table in
`panel.db` (60 days; `ok`, `partial`, `failed`, `busy`). Only a fully successful
daily run advances `daily.last_success`; verify is scheduled by
`agentcontrol-backup-verify.timer` and rotates a dump sample (or `state.tar.gz`
when no dump exists) with SHA-256 verification. Restic snapshots are tagged
`agentcontrol:backup` and retention groups by `host,tags` so variable run paths
do not create unbounded groups. Health check `backup` appears in `/api/health`
and drives monitor alerts. CLI: `scripts/backup.py run [--maintain|--verify-only]`,
`discover`, `apply-schedule`, `import-legacy /opt/dockerbackup/.env`, `status`.

## Environment variables

`PORT`, `SCAN_ROOT`, `IDLE_RELEASE_SECONDS`, `API_KEY_FILE`, `AUTH_PASSWORD_FILE`,
`STATE_DIR`, `AGENT_BIN`, `WORKER_READY_TIMEOUT`, `DEFAULT_MODEL`,
`GIT_REMOTE_TEMPLATE`, `OPENCODE_BIN`, `OPENCODE_PORT`, `OPENCODE_HOSTNAME`,
`OPENCODE_CONFIG`, `OPENCODE_SECRETS_FILE`, `OPENCODE_ENV_FILE`,
`OPENCODE_SERVE_PASSWORD_FILE`,
`INTERNAL_PORT`, `BIND_HOST`, `PUBLIC_HOSTNAME`, `TLS_CERT_FILE`, `TLS_KEY_FILE`,
`ACME_EMAIL`, `SESSION_DAYS`, `INSTALL_DIR`, `AGENTCONTROL_GITHUB_RAW`,
`AGENTCONTROL_TOTP_FILE`, `PROXY_POOL_FILE`, `PROXY_POOL_STATUS_FILE`,
`XRAY_CONFIG`, `XRAY_CLIENT_FILE`, `XRAY_STATUS_FILE`, `GIT_FETCH_TIMEOUT`,
`NOTIFICATIONS_FILE`, `PANEL_DISABLE_BACKGROUND`, `AGENTCONTROL_UNITS` (`1` opts
into independent systemd services for workers/OpenCode; drain legacy processes
before enabling, or let one owner-approved panel update bootstrap it with
backup/stop/atomic flag via `scripts/bootstrap_isolation.py`),
`AC_TARGET`/`AC_JOB_ID`/`AC_ISOLATED` (set by the panel/updater; newer updaters
pass target+job, legacy updaters only `AC_ISOLATED=1` and the hook resolves HEAD
+ mints a job ID to authorize the one-time isolation bootstrap),
`AC_REVISION`/`AC_BINARY_HASH` (OpenCode candidate staging checks).
`AGENTCONTROL_PROXY_MODE`/`CURSOR_BRIDGE_*`/`CURSOR_API_ENDPOINT` are runtime
routing values managed by xray/bridge settings and `/etc/agentcontrol/.env`.

Fleet Worker variables (operator-only, not exposed through API): `MULTIUSER`
(multi-user gate; default off; requires registry D1 and `0003_multiuser.sql`),
`FLEET_BOOTSTRAP_TOKEN` (operator bootstrap), `REGISTRY`
(`kv` default, `freeze`, `d1`, `rotate`), `KEY_VERSION`, `PREVIOUS_ENC_KEY`,
`REGISTRY_OPERATION` (`verify`/`apply`, or `export-verify`/`export-apply` for
D1→KV rollback sync; under `rotate` only `verify`/`apply` are valid),
`REGISTRY_OPERATION_ID` (required for `apply` and `export-apply`; one run per ID
is recorded in KV, repeat cron ticks are skipped), and `FLEET_ENC_KEY` (base64
32 bytes). Unknown operation values fail closed and log an error. D1 binding `DB` must
exist before selecting `d1`; missing binding/key fails closed rather than showing
an empty server list.

Installer-only: `CURSOR_API_KEY`, `PANEL_PASSWORD`, `AGENTCONTROL_REPO`,
`AGENTCONTROL_NETWORK_MODE` (`1` direct / `2` xray), `AGENTCONTROL_PROXY_PORT`,
`WIZARD`, `CONFIG_DIR`, `CADDY_VERSION`, `BUN_BIN`.

## Secrets (`/etc/agentcontrol`, never in Git/logs)

| File | Content |
|---|---|
| `api-key` | Cursor personal API key |
| `auth-password` | panel password (**Argon2 hash**, 600) |
| `setup-token` | first-run token for non-loopback setup |
| `notifications.yaml` | alert channels/events/thresholds |
| `totp.json` | `{enabled, secret, pending_secret}` |
| `opencode-secrets.json` | OpenAI/Anthropic/OpenCode Go keys |
| `opencode-providers.env` | provider env for `opencode serve` |
| `opencode-serve-password` | Basic auth password for port 4096 |
| `Caddyfile` | generated by `install-caddy.sh` |
| `.env` | Cursor edge bridge (`CURSOR_BRIDGE_*`, `CURSOR_API_ENDPOINT`) |
| `proxy-pool.yaml`, `xray-client.yaml` | proxy/xray settings |
| `totp.json`, `env` | optional systemd EnvironmentFile |
| `HOST_ONLY` | guard: panel must not run in Docker |

## OpenCode data and credentials (`~/.config/opencode`, `~/.local/share/opencode`)

`scripts/update-opencode.sh --check` resolves the current stable upstream release;
the upstream binary bundles its own web UI, so no source patch or frontend build
is required. There is no pinned version or compatibility catalog. Official
install/update resolves the latest stable release dynamically from GitHub
(published asset digest/`SHA256SUMS`, immutable tag revision), caches it in
`state_dir/opencode-upstream.json`, and locally smoke-tests before activation.
New official releases require no matching catalog entry or panel version.

| Path | Purpose |
|---|---|
| `~/.config/opencode/opencode.json` | global OpenCode config (providers/default model/permissions; synced by Fleet) |
| `~/.local/share/opencode/opencode.db` | OpenCode SQLite DB; table `credential` stores V2 integration credentials (OpenRouter API keys, OAuth accounts) |
| `~/.local/share/opencode/auth.json` | legacy V1 credentials; imported once by migration `20260805200742_import_legacy_credentials`, ignored afterwards |
| `state_dir/oc-releases/current/` | active verified pair (official: `opencode`, `release-kind`, `revision`; legacy: `opencode`, `web/`, etc.) |
| `state_dir/oc-releases/previous/` | previous verified pair used for rollback |
| `state_dir/opencode-model-store.json` | panel-managed model favorites/recent store (synced by Fleet) |

Never write `opencode.db` directly while `opencode serve` is running and never rely
on editing `auth.json` after migration. Use OpenCode's loopback `/api/credential`
API (through `opencode_panel.py` / `GET/POST /api/settings/sync`) or the OpenCode
CLI (`opencode auth list|export|import|login --server http://127.0.0.1:4096` with
`OPENCODE_SERVER_PASSWORD` from `opencode-serve-password`). Fleet Shared settings
covers selective credential copies; see `docs/SHARED_SETTINGS.md`.

> OpenRouter error `401 {"error":{"message":"No cookie auth credentials found"}}`
> means its request had no `Authorization` header because the active `openrouter`
> credential is missing in `opencode.db` — copy it via Shared settings or
> `opencode auth import`, not by restoring `auth.json`.

## State (`/var/lib/agentcontrol`)

| Path | Purpose |
|---|---|
| `panel.db` | SQLite: workers, audit, tokens, metrics, health, incidents, notify_log, backup_runs, meta, scoped ownership tables (`launch_grants`, `scoped_sessions`, `session_ownership`, `run_ownership`) and local Agent Inbox `agent_*` tables |
| `workers.json` | legacy worker state (imported once) |
| `sessions.db` | SQLite browser sessions (hashes only, WAL) |
| `auth.log` | failed logins for fail2ban |
| `notifications.yaml` | in `/etc/agentcontrol`, not state |
| `recent-touches.json` | last manual/UI activity per project |
| `<project>.log` | worker stdout/stderr (appended per start, marker-separated) |
| `worker-data/<project>/` | `--data-dir` for the Cursor agent |
| `update.log`, `update.lock`, `rollout.flock` | panel update output/locks |
| `update-job.json`, `update-runtime-token` | durable protocol-2 rollout job and one-shot 0600 loopback verification token |
| `isolation-backup-*`, `isolation-bootstrap.log` | pre-migration env/unit/DB backups and bootstrap audit log |
| `opencode-bin/`, `opencode-serve.json`, `opencode-serve.log` | legacy managed OpenCode pair and serve state/log |
| `oc-releases/current`, `oc-releases/previous`, `oc-releases/<job>`, `oc-releases/snapshot-<job>`, `oc-releases/legacy-*` | verified active/previous/staged OpenCode pairs, quiescent data snapshots and pre-release legacy backup |
| `opencode-job.json`, `opencode-schedule.json`, `opencode-update-policy.json`, `opencode-auto.json`, `opencode-upstream.json` | durable OpenCode prepare/apply/verify/rollback journal, standalone idle-safe schedule, automatic update policy/state, and cached resolved upstream release metadata |
| `opencode-model-store.json` | panel OpenCode model favorites/recent store |
| `opencode-install.log`, `opencode-install.lock` | async installer |
| `bin/caddy`, `caddy/` | bundled Caddy binary + data |
| `backup-status.json`, `backup.log`, `backup.lock.flock` | backup status/log/lock |
| `proxy-pool-status.json`, `xray-status.json`, `opencode-network.json` | proxy/xray/OpenCode network status caches |
| `agent-inbox.json` (in `/etc/agentcontrol`), `panel.db` `agent_*` tables | local Inbox pairing/outbox state |

Disk growth watch: worker logs are never rotated by the panel (largest files in
practice), and `caddy/` keeps ACME state. Back up `/etc/agentcontrol` plus
`opencode` config/data before service changes.

## Agent Inbox

Panel local state is stored in `state_dir/panel.db` tables prefixed `agent_*`
(local runs, event dedup, open permission/form requests, retryable outbox).
Pairing material is written atomically to `agent_inbox_config_file` (default
`/etc/agentcontrol/agent-inbox.json`, mode `0600`) and contains only the source
ID, key ID, generation, pinned Fleet HTTPS origin, and per-source ingest secret.
It is intentionally excluded from Shared settings and backups that copy OpenCode
data. Env/config overrides:

- `AGENT_INBOX_CONFIG` (or `agent_inbox_config_file`): pairing file path.
- `AGENT_INBOX_FLEET_ORIGIN` (or `agent_inbox_fleet_origin`): optional pinned Fleet
  HTTPS origin. If omitted, the first authenticated pairing request pins that
  HTTPS origin; use **Revoke** (or change config) and re-pair to move domains.
- `AGENT_INBOX_DB` (watcher CLI `--store`): SQLite file, default `panel.db`.

Fleet Worker bindings/secret values:

- `INBOX_STORE`: SQLite-backed Durable Object `InboxStore` (default storage for
  Inbox state, requires no separate database provisioning).
- `INBOX_DB` (optional): independent D1 database (`fleet/migrations/inbox/`) if
  the deployment wants D1 instead; never reuse the registry `DB`.
- `INBOX_SCHEDULER`: Durable Object `InboxScheduler` binding for alarms and
  authenticated WebSocket invalidations; the store remains the durable queue.
- `INBOX_PUBLIC_ORIGIN` (optional): click/Open URL origin embedded in push, Telegram
  and ntfy notifications. If omitted on first deploy, it is captured automatically
  from the first public HTTPS request to the Worker; set it explicitly if the
  Worker is only reached through a custom domain later.
- `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT`, optional `VAPID_KID`:
  real Web Push (RFC 8291/8292) configuration. Use `wrangler secret put` for the
  private key/subject and keep `VAPID_PUBLIC_KEY` available to the UI. Missing
  VAPID disables Push cleanly while Inbox/Telegram/ntfy remain available.
- Multi-user enables per-user Inbox deliveries/channels/devices, `0003_multiuser.sql`,
  `migrations/inbox/0002_multiuser.sql` (or automatic idempotent schema check),
  and scoped panel launch cookies (`ac_scoped`). `CLOUDFLARE_D1_DATABASE_ID` is
  optional CI binding setup for the registry DB; never commit the ID.
- `FLEET_ENC_KEY` is mandatory for pairing source secrets, push subscriptions and
  rotating refresh-token replacement values; without it those endpoints return
  `encryption_key_required` rather than storing plaintext.
- Telegram/ntfy channel tokens are configured through the Inbox settings UI and
  stored in D1 `meta.channels`, AES-GCM protected when `FLEET_ENC_KEY` is set.
- Task retention is fixed at 10 days: stale tasks (and their runs, changes,
  deliveries, events and presence rows) are pruned by the 1-minute Worker cron,
  while the single most recent task is retained even when every task is stale.
- `POST /api/fleet/inbox/tasks/bulk` powers Mark all read / Done all / Reopen
  all; it accepts the same `view/server/project/state/q` filters as task listing.
- CPU pressure is averaged over roughly 60 seconds (`cpu.window_seconds=60`),
  falling back to `load_1` per core for the first 30 seconds after panel start;
  short spikes no longer mark a server as high CPU in Fleet.
- The bundled Caddy front disables HTTP/3/`Alt-Svc` (the loopback 30443 port is
  not reachable from browsers) and `tls_front.py` caps per-connection socket
  buffers (`AGENTCONTROL_TLS_BUFFER_BYTES`, default 131072) to avoid multi-second
  head-of-line delays while a large `/oc/` WASM asset downloads.
