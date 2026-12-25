# Operations

Host-only systemd install. Docker files exist but are deprecated; the panel refuses
to start in a container (`HOST_ONLY` guard) because workers need the host Docker
socket and process tree.

## Install

```bash
sudo bash -c 'git clone https://github.com/EmRa228/agentcontrol.git /opt/agentcontrol && /opt/agentcontrol/bootstrap.sh'
sudo CURSOR_API_KEY=... PANEL_PASSWORD=... /opt/agentcontrol/install.sh   # non-interactive
sudo /opt/agentcontrol/install-wizard.sh                                  # interactive (direct/xray)
```

`install.sh` removes the legacy `agentstart` unit, installs `python3-venv rsync git
curl`, installs the Cursor `agent` CLI when missing, resets `/opt/agentcontrol` to
`origin/main`, creates the venv + deps, seeds `/etc/agentcontrol/config.yaml`,
installs the unit, runs `enable-caddy.sh`, restarts the panel, writes `HOST_ONLY`,
then runs `install-caddy.sh`.

Firewall: allow the public `port` (30228) and **80** for ACME HTTP-01. Keep
`internal_port`, `https_internal_port` and 4096 loopback-only.

## Update

Three owner-approved update paths, with two different entrypoints:

- UI **Update panel** / `POST /api/update/apply` → `scripts/panel-update.sh`
- Fleet **Update all panels** (explicit target selection + canary; see below) →
  `/api/update/apply {target, request_id}` → `scripts/panel-update.sh`
- `sudo /opt/agentcontrol/bootstrap.sh` → fetch/reset current checkout +
  `install.sh` (full host install; does not run the updater verification journal)

For the first two, `panel-update.sh` resolves a fetched `origin/main` commit and
checks it equals the immutable `AC_TARGET` passed by Fleet/the panel before
`git reset --hard`.
It installs/refreshes units (including backup verify timer), upgrades pip deps,
refreshes backup timer drop-ins, runs `enable-caddy.sh`, restarts the unit, then
verifies the **running process SHA**, matching durable job ID, updater lock PID
and `/health` version (not the checkout on disk). For targeted rollouts the panel
writes a random 0600 `state_dir/update-runtime-token`; the new process exposes
the check only to a loopback GET carrying that token, matching job and live
updater PID, and removes it on exit. Normal authenticated `/api/update/status`
never exposes the lock PID. Fleet still requires the job to be finished with the
lock released and three healthy samples. Only after verification does the script
refresh Caddy/logrotate/fail2ban. A failure resets to the previous SHA and marks
the job `rolled_back` or `failed`; it never deploys a different latest commit.

The panel starts the updater outside its cgroup via `systemd-run`. Owner-approved
UI and Fleet updates run `panel-update.sh`; after resetting to the resolved
commit, the script passes that SHA plus a job ID to `enable-caddy.sh`, so the
updater runs `scripts/bootstrap_isolation.py` when the panel is not yet isolated.
Legacy updater scripts that only set `AC_ISOLATED=1` are also covered:
`enable-caddy.sh` resolves the current checkout SHA and mints a job ID itself. The
helper backs up `/etc/agentcontrol/env`, unit files,
`state_dir/panel.db` and `sessions.db` under `state_dir/isolation-backup-*`,
stops legacy workers/OpenCode in the panel cgroup (active OpenCode sessions are
interrupted), installs the isolated units, atomically enables
`AGENTCONTROL_UNITS=1`, and logs to `state_dir/isolation-bootstrap.log`. Repeated
calls are no-ops; the following panel restart starts isolated services and
preserves data/sessions. Direct `enable-caddy.sh` calls without updater env
remain no-ops. Never run this helper manually against a live panel cgroup. Back
up `/etc/agentcontrol` and state before a risky rollout. Lock/PID:
`state_dir/rollout.flock`, `update.lock`; output: `update.log`. It rewrites SSH
origins to HTTPS because SSH is often blocked.

Fleet `POST /api/fleet/update-all` creates a durable D1 job: one canary must reach
the exact target SHA with three stable healthy samples over at least 30 seconds;
then at most three targets run concurrently. Any canary failure, rollback, old
process/version, timeout or unknown state stops new sends and marks pending
targets `skipped`. `already_current` does not count as canary proof. Target
verification is based on process startup SHA and `instance_id`, never mtime or
checkout files.

Fleet requires the registry D1 binding (`REGISTRY=d1`, `DB`) for rollout jobs.
`GET /api/fleet/rollout/readiness` is read-only and reports storage/migration
readiness, the immutable release SHA/version, and per-server protocol, SHA,
isolation, busy state and rollout eligibility. The **Update all panels** dialog
uses that response to show explicit target checkboxes, excluded reasons and an
eligible canary dropdown; it never falls back to all servers on an empty
selection. Docker/CI binding may be injected from the deployment secret
`CLOUDFLARE_D1_DATABASE_ID` (optional `CLOUDFLARE_D1_DATABASE_NAME`, default
`agentcontrol-fleet`) with `fleet/scripts/configure-d1.mjs`; never commit the ID.
Migrations `fleet/migrations/0001_registry.sql` and
`0002_rollout_guard.sql` are idempotent, and the second adds the one-active-
rollout constraint. The dialog keeps operation results in
`#panel-update-results` outside transient messages, resumes by job ID after
reload, disables the start button immediately, cancels queued targets only,
and retries confirmed failed/rolled-back IDs only on the same release SHA.
Manual **Refresh** uses one snapshot request, keeps the last good snapshot on
failure, and always restores its button/polling in `finally`.

### Health reasons and rollout eligibility

Fleet normalizes `/api/health` into safe reason codes (never arbitrary panel
messages, paths, hostnames or secrets) for fresh snapshots, cached snapshots
and single-server refresh. Unknown/missing checks are `unknown`, never healthy.
Reason codes include `disk_warning`/`disk_critical`, `certificate_expiring`,
`certificate_unknown`, `opencode_unhealthy`, `workers_unavailable`,
`backup_failed`, `backup_stale`, `backup_incomplete`, `backup_no_run`, and
`unclassified_warning`; disabled integrations and intentionally unconfigured or
disabled backups are informational and do not create warnings. An available
panel update is informational only. Missing TLS certificate data is reported as
`certificate_unknown`, not as a verified expiry.

The Server health panel shows compact counts, groups repeated reasons (sorted
critical first) and expands affected servers on click; paused servers are shown
separately. Rollout eligibility is separate from global health classification:
unknown/stale data, auth/offline, critical findings, unsafe disk, backup
failures and unclassified warnings block an update by default. Only tested
advisories such as an available update or a still-valid soon-expiring
certificate pass; post-update checks are compared with the pre-update check so a
new regression fails the target even if the aggregate status is unchanged.

> `git reset --hard` discards local changes. Commit and push before rolling out.
> Pushing `fleet/**` to `main` auto-deploys via CI; do not push uncommitted or
> unverified changes there.

### Rollback

A failed single update with a target automatically resets to its previous SHA.
For manual panel rollback first confirm no legacy worker/OpenCode shares the
panel cgroup (or set `AGENTCONTROL_UNITS=1` and verify the isolated units), then:

```bash
cd /opt/agentcontrol
git fetch origin main
git reset --hard <previous-sha>        # or a tag/release commit
./venv/bin/pip install -r requirements.txt
sudo bash scripts/enable-caddy.sh
sudo systemctl restart agentcontrol
sudo bash scripts/install-caddy.sh
curl -fsS http://127.0.0.1:30328/api/update/status?runtime=1
```

Back up `/etc/agentcontrol` and `state_dir/{panel,sessions}.db` before a risky
change. Rollback requires an explicit compatible data recovery plan; the
updater never deletes newer data.

### Independent worker and OpenCode units (opt-in)

Units `agentcontrol-worker@.service`, `agentcontrol-opencode.service`, and
`agentcontrol-oc-update.service` are installed by `install.sh`/the updater. They
read root-owned descriptors from `/run/agentcontrol-services` and receive
secrets through the service environment, not unit text or command lines.
The runtime switch is `AGENTCONTROL_UNITS=1`; migrate in a maintenance window
(or let an owner-approved panel update perform the one-time bootstrap described
above; active OpenCode sessions are interrupted and data is preserved):

1. Back up state and verify `systemd-analyze verify` on the two installed units.
2. Wait until no Worker or OpenCode session is active; do not run both owners.
3. Install/refresh units and add `AGENTCONTROL_UNITS=1` to `/etc/agentcontrol/env`.
4. Restart `agentcontrol`, then start a project and verify its unit PID,
   `/readyz`, direct `/oc/` access, SSE and terminal WebSocket behavior. Panel
   restart must leave worker/OpenCode PIDs unchanged.
5. To roll back, stop new units deliberately (`systemctl stop`), confirm no
   process remains, remove the flag, and restart the panel; old state rows are
   reconciled before new starts. Never run the old and new managers together.

Panels older than 1.19.3 reject a targeted update before the updater runs when
isolation is off; older untargeted UI updates (for example v1.18.0) also refuse
while legacy workers/OpenCode share the panel cgroup. Fleet's panel Update/Rollout
checks expose **Repair panel** for these hosts. The owner-only
`POST /api/fleet/:id/legacy-bootstrap` route opens the legacy panel's admin
terminal and sends one fixed detached `systemd-run` command that resets to
`origin/main` and runs `install.sh`; the new installer passes the updater
target/job to `enable-caddy.sh` → `bootstrap_isolation.py`. No separate SSH
migration command is required.

Restarting only OpenCode does not restart panel login, but interrupts active
OpenCode sessions. An owner-approved panel update now bootstraps isolation and
replaces legacy panel-cgroup children on restart; direct updater/UI updates on
current code no longer require a separate drain step.

## Shared settings / OpenCode credential transfer

Fleet **Shared settings** copies OpenCode-only state between servers: panel OpenCode
provider keys/default model, `opencode.json`, model store, and live OpenCode
credentials (OpenRouter key, OpenAI/OpenCode OAuth accounts). It never touches panel
password, TOTP, sessions, tokens, panel config, or Cursor settings. Full contract:
`docs/SHARED_SETTINGS.md`.

Operational flow:

1. Open Fleet → **Copy OpenCode settings** → choose a **source server**; Fleet
   loads available items and credentials (metadata only, no secrets).
2. Tick the components/credentials to copy, select target servers, choose whether
   to restart OpenCode serve on targets, then wait for the live per-target
   preflight checks. The Copy button stays disabled while checks are pending or a
   selected target is invalid; auth/role/settings findings link to the existing
   re-authentication/settings flows and never enable the integration automatically.
3. Click **Copy** explicitly. Check the per-target status
   (pending/applied/failed/partial/unknown) and completion count. Only confirmed
   failures/partial targets remain selected for retry; unknown outcomes require
   verification first and are never automatically retried. Partial panel apply
   returns HTTP 207 and is shown as partial/failed, not success.

Notes / cautions:

- Restarting OpenCode serve (`restart_serve` or `POST /api/opencode/restart` on the
  target) does not restart Flask/panel login or Cursor workers, but it briefly
  interrupts active OpenCode sessions/terminals on that target. Credential
  create/activate normally takes effect without a restart.
- Moved OAuth credentials: Fleet reuses identical credentials, replaces key
  credentials in place, and never deletes an existing OAuth connection (deleting
  can revoke the shared refresh token remotely); changed OAuth credentials are
  added as a new active connection and the old row stays inactive.
- Back up `~/.local/share/opencode/opencode.db` and `~/.config/opencode/` before
  risky credential work (nightly restic usually covers `/root`). Do not hand-edit
  `opencode.db` while serve is running; use the loopback `/api/credential` API or
  OpenCode CLI (`opencode auth list|export|import|login --server
  http://127.0.0.1:4096` with `OPENCODE_SERVER_PASSWORD` from
  `/etc/agentcontrol/opencode-serve-password`).
- Legacy `/root/.local/share/opencode/auth.json` is imported once by the v1→v2
  migration; editing/restoring it later does not change active credentials.
- Secrets are encrypted in Fleet KV only when `FLEET_ENC_KEY` is set.

## TLS / Caddy layout

```text
30228 tls_front.py
  TLS        -> 127.0.0.1:30443 Caddy -> 127.0.0.1:30328 Flask
  HTTP+host  -> 308 https://HOST:30228 (browser pages)
  HTTP+host+API path (/api/, /health, /metrics, /readyz) -> 127.0.0.1:30328
  HTTP+bare IP -> 127.0.0.1:30328 (no ACME for IPs)
```

- `enable-caddy.sh` only enables the layout when port 80 is free (or `tls_cert_file`
  is set) and assigns loopback ports if `internal_port` is empty.
- `public_hostname` → fixed ACME cert. Empty → On-Demand TLS: the first handshake
  for a DNS-matched name triggers issuance; Caddy asks
  `/api/caddy/allow` (loopback only), which checks that the name resolves here.
- **HTTP redirect:** the same-port front answers plain HTTP for a hostname with
  `308 https://HOST:30228/…`; bare IPs stay on plain HTTP because ACME does not
  issue certificates for IPs. Machine API requests (`/api/…`, `/health`,
  `/metrics`, `/readyz`) are proxied to Flask over plain HTTP instead, so the
  Fleet worker and other automation keep working even when HTTPS to the server
  is unreachable. Browser pages are always redirected onto TLS.
- **Auto-renew:** Caddy renews the ACME certificate automatically about 30 days
  before expiry (ARI-aware). It uses the HTTP-01 challenge, so **port 80 must stay
  free**; do not run another service there. TLS-ALPN is disabled because the site
  listens on a custom port. Caddy binds port 80 only during the challenge and
  closes it afterwards. `scripts/maintenance.py` alerts if the certificate is close
  to expiry while port 80 is occupied.
- This was verified with a staging CA: Caddy served the HTTP-01 key authorization
  and obtained a certificate. Keep `auto_https disable_redirects` in the Caddyfile —
  the same-port front performs the redirect; a persistent listener on 80 would
  break renewal.
- If you need `http://HOST` (port 80) to redirect instead, an external ACME setup
  (for example certbot webroot + static `tls_cert_file`) is required, because Caddy
  must own port 80 for HTTP-01.
- Port 80 busy and no cert → the installer logs a warning and leaves the panel
  directly on `port` (HTTP only). Provide `tls_cert_file`/`tls_key_file` instead.
- Caddy binary is pinned (`CADDY_VERSION`, default 2.11.9) and downloaded with
  checksums to `state_dir/bin/caddy`.

## Diagnostics

Fleet snapshot health reasons and rollout readiness are available only through
authenticated Fleet routes (`GET /api/fleet/cache`, `/api/fleet/snapshot`,
`/api/fleet/server/:id`, `/api/fleet/rollout/readiness`); raw panel messages are
not exposed. A single refresh failure leaves the last good snapshot visible with
a durable error and timestamp.

```bash
curl -s http://127.0.0.1:30328/health
curl -s -o /dev/null -w '%{http_code} %{redirect_url}\n' http://127.0.0.1:30228/health
ss -ltnp | grep -E '30228|30328|30443|4096'
systemctl status agentcontrol agentcontrol-caddy agentcontrol-tls-front
journalctl -u agentcontrol -u agentcontrol-caddy -u agentcontrol-tls-front -n 100
tail -n 100 /var/lib/agentcontrol/update.log
tail -n 100 /var/lib/agentcontrol/opencode-install.log
curl -s -H "X-AgentControl-Token: $TOKEN" \
  http://127.0.0.1:30328/api/status
```

## Backup operations

- Nightly: `agentcontrol-backup.timer` → `scripts/backup.py run` (dumps +
  state snapshot + restic snapshot verification). Weekly:
  `agentcontrol-backup-maintain.timer` → `run --maintain` (forget + prune), and
  `agentcontrol-backup-verify.timer` → `run --verify-only` (isolated restore of a
  rotating dump sample with manifest SHA-256 check). Manual: panel → Backups →
  Run now / Verify / Retention. Daily, verify, and maintain keep separate
  results; a successful verify never makes a failed daily backup appear healthy.
  `partial` dump runs are recorded separately from `failed` and `busy` lock
  collisions; only a fully successful daily run advances `daily.last_success`.
- Status: panel Backup modal, `/api/backup`, `state_dir/backup-status.json`,
  `journalctl -u agentcontrol-backup.service`, `state_dir/backup.log`.
- Discovered DB containers: `scripts/backup.py discover`. Engines: postgres /
  pgvector (`pg_dump -Fc` + globals), mariadb / mysql (all-databases dump),
  mongo (archive), and opt-in redis (`BGSAVE`; volume file is in the restic
  paths). Redis is excluded by default (`backup.databases.include_redis: false`)
  because it usually holds cache/ephemeral state; enable the checkbox in
  Settings → Backup only when Redis holds data that must be restored.
- Restic operations first run `restic unlock` (removes only stale locks; active
  locks are refreshed by running restic processes). Post-backup validation uses
  `restic ls --recursive` so nested dump paths are checked. The cross-process
  backup lock is `state_dir/backup.lock.flock` for both the script and panel API.
- Each run has `dump_dir/<UTC-run>/<container>/` plus `manifest.json` with
  timestamps, engine, sizes, counts and SHA-256; `state.tar.gz` contains
  `/etc/agentcontrol` and WAL-consistent `panel.db`/`sessions.db` backups.
- Restore a DB dump: `docker exec -i <container> pg_restore -U <user> -d <db>
  --clean < dump.dump` (pg) or `mariadb < all-databases.sql`. Restore host files
  in an empty staging directory:
  `restic restore latest --target /tmp/restore --include <path>` (repository and
  password from `backup.restic.env_file`). Verify the manifest and run a restore
  drill (`scripts/backup.py run --verify-only`) before deleting old runs. Do not
  restore over live databases or delete newer data blindly.
- Migrating from the old `/opt/dockerbackup` setup: `install.sh` imports
  `/opt/dockerbackup/.env` (repository, AWS keys, retention) into
  `config.yaml backup:` + `/etc/agentcontrol/backup.env` and disables the
  legacy `vps-backup-*` timers automatically.
- Timer drop-in layout is one directory per timer:
  `/etc/systemd/system/agentcontrol-backup.timer.d/schedule.conf`,
  `agentcontrol-backup-maintain.timer.d/schedule.conf`, and
  `agentcontrol-backup-verify.timer.d/schedule.conf`. Each resets `OnCalendar=`
  and inherits its service target from the unit (no `Unit=` in drop-ins).
  `scripts/backup.py apply-schedule` (run by install/update) migrates legacy
  broken daily drop-ins and reloads/restarts active timers.
- Restic snapshots use the stable tag `agentcontrol:backup`; retention runs
  `forget --tag agentcontrol:backup --group-by host,tags`, so a run path that
  varies per day is not treated as a new retention group. Old snapshots created
  before this tag are left intact for manual review.
- The runner needs no Docker image and no build step — dumps use `docker exec`
  and restic runs from the host (`/usr/bin/restic`). If restic is missing,
  install the static binary before enabling backups.
- Failures alert via the `backup` event in `notifications.yaml` and store
  incidents; a stale status (>3 days) also warns in `/api/health`.

## Common failures

| Symptom | Check |
|---|---|
| 502 / connection refused on 30228 | `agentcontrol-tls-front` up? Caddy up? Flask on 30328? journal |
| Certificate error | DNS points here, inbound 80 open, Caddy journal (`journalctl -u agentcontrol-caddy`) |
| Panel loops on login | password file readable, cookie not blocked, TOTP clock drift |
| TOTP lost | root: remove/rename `/etc/agentcontrol/totp.json` (disables 2FA), then re-enrol |
| Update busy | PID in `state_dir/update.lock`; stale lock is ignored if the PID is gone |
| Update fails | `update.log`; origin must reach `origin/main`; venv exists |
| OpenCode button returns `install_required` repeatedly | `opencode-install.log`; needs GitHub + package registry; check network and latest-release resolution |
| `/oc/` is blank | binary missing or OpenCode serve unhealthy; check `opencode-install.log`/`opencode-serve.log`, run `scripts/install-opencode.sh` if binary missing, hard reload; official releases use upstream bundled UI |
| OpenRouter returns `401 No cookie auth credentials found` | Request had no `Authorization` header: active `openrouter` credential is missing from `~/.local/share/opencode/opencode.db` (restoring `auth.json` will not help after v1→v2 migration). Copy it via Fleet Shared settings or run `opencode auth export/import`/login against the panel's serve; verify with `opencode auth list --server http://127.0.0.1:4096`. |
| Fleet Shared settings preview shows no credentials | Source/target `opencode serve` is down or its `/api/credential` API failed; check `opencode_credentials_error` warning, port 4096, `state_dir/opencode-serve.log`, `systemctl status agentcontrol`. |
| Fleet sync succeeded but target still uses old provider key/OAuth | Credential was inactive on source, activation failed (`results[].body.errors`), or OpenCode serve needs refresh/restart; check target `opencode auth list` and DB credential `active`. |
| Worker fails to start | `agent` binary, `/etc/agentcontrol/api-key`, Docker socket for compose repos, proxy listening |
| Disk fills | worker logs in `state_dir/*.log` (no rotation), `caddy/`, opencode logs |
| Fleet returns 429 | KV free-tier writes; read `fleet/CLOUDFLARE.md` |
| Fleet cannot reach panel | hostname (not IP), grey-cloud DNS, port open, wrong/missing server password |

## Security operations

- **First-run race:** non-loopback setup needs `/etc/agentcontrol/setup-token`
  (`https://HOST:30228/?setup=TOKEN`). Configure before exposing the port.
- Reset the password with
  `sudo /opt/agentcontrol/venv/bin/python /opt/agentcontrol/scripts/set-password.py`
  (Argon2; `cat auth-password` shows only a hash). Then revoke sessions.
- Failed logins: 10 per client → 5-minute in-process lockout; `auth.log` feeds the
  fail2ban jail (`maxretry=10`, `bantime=300`). Check with
  `fail2ban-client status agentcontrol`.
- Prefer scoped API tokens (Settings → API tokens) for Fleet/automation instead of
  the panel password.
- OpenCode updates: `scripts/update-opencode.sh --check` resolves the current
  stable official release; `--version X --dry-run` validates a candidate without
  touching active binaries, and `--version X --stage EMPTY_DIR` stages the
  official binary (upstream bundles its own web UI; no source patch/rebuild and
  no pinned version or catalog). Activation resolves the latest stable official
  release directly from GitHub (release digest/`SHA256SUMS`, immutable tag
  revision), stages and smoke-tests it locally. Automatic updates are enabled by
  default (`opencode-update-policy.json`: 6-hour checks, stable releases, major
  allowed), can be changed in Settings or `GET/POST /api/opencode/auto-update`,
  and wait for no active sessions. Idle apply waits for no active sessions
  (`session/active` and PTY checks), snapshots OpenCode data in a quiescent
  state, switches the single `oc-releases/current` pointer atomically, restarts
  only the OpenCode service, verifies live version/API/web and rolls back on
  failure. Additive SQLite migrations are allowed when the previous binary still
  starts against the migrated copy; incompatible migrations are rejected as
  `migration_not_reversible`. When OpenCode is enabled, the panel header shows
  its version and the ⟳ refresh button also checks OpenCode updates. An explicit
  **Update now** action (`force: true`) bypasses the idle
  wait, interrupts active OpenCode sessions and restarts OpenCode immediately;
  automatic and scheduled `Update when idle` paths never force-restart active
  sessions. When OpenCode is not installed yet but the integration is enabled,
  each panel load offers **Install now** in the same banner and polls the
  existing install job with progress/retry feedback.
- `agentcontrol-maintenance.timer` runs daily at 04:00: retention, `/etc` + SQLite
  backups (`state_dir/backups`), verified-build cleanup guarded by the update
  lock, disk/cert/version alerts. Its version notice only reports upstream; it
  never applies an unverified OpenCode release.
- Terminal: admin-only, disabled with `terminal_enabled: false`; every open is
  audited.
- Rotate `FLEET_ENC_KEY` only with an operator D1 rotation run and previous-key
  retention (`REGISTRY=rotate`, `REGISTRY_OPERATION=verify` then `apply`,
  `REGISTRY_OPERATION_ID` unique for each apply, `KEY_VERSION`,
  `PREVIOUS_ENC_KEY`); verify reads before removing the old key. D1→KV rollback
  uses `REGISTRY=freeze` with `REGISTRY_OPERATION=export-verify` then
  `export-apply` and a distinct operation ID; repeat cron ticks with the same ID
  are no-ops. Export writes a protected backup copy, compares count/IDs/metadata/
  activity/credentials, and restores the previous KV value on verification error.
  Server passwords/session credentials are AES-GCM encrypted at rest and
  decryption failure is reported as `credential_error`, never as an empty list.
  Registry D1 setup for rollouts: apply `fleet/migrations/0001_registry.sql` and
  `fleet/migrations/0002_rollout_guard.sql`, bind `DB`, and set `REGISTRY=d1`;
  keep the migration/export rehearsal and unique operation IDs documented in
  `fleet/CLOUDFLARE.md`. Never provision an empty `DB` with `REGISTRY=d1`.

- OpenCode local recovery (when the journal says `manual_recovery_required` or
  the service cannot start): panel login and the independently served panel
  remain available; do not loop retries. Inspect
  `state_dir/opencode-job.json` and `state_dir/opencode-serve.log`, ensure the
  data snapshot `oc-releases/snapshot-<id>` is compatible with the previous
  release, then as root:

  ```bash
  systemctl stop agentcontrol-opencode.service
  STATE_DIR=/var/lib/agentcontrol ./venv/bin/python scripts/activate-opencode.py
  systemctl start agentcontrol-opencode.service
  curl -fsS -u "opencode:$(cat /etc/agentcontrol/opencode-serve-password)" http://127.0.0.1:4096/api/info
  ```

  `activate-opencode.py` resumes a durable journal/rolls back only to the
  verified previous pair, and refuses an incompatible schema; a corrupted or
  schema-changed database requires a protected restore in a separate directory.
  Never delete newer credentials or restore over data without an explicit plan.

## Agent Inbox (Fleet hub + per-panel watcher)

1. Deploy the Worker with its SQLite-backed Durable Object `INBOX_STORE` and
   alarm/WebSocket coordinator `INBOX_SCHEDULER` (both configured in
   `fleet/wrangler.jsonc`; no Cloudflare D1 provisioning is required). Set
   `VAPID_PUBLIC_KEY`/`VAPID_PRIVATE_KEY`/`VAPID_SUBJECT` with `wrangler secret
   put` (public key may be a plain var) and keep `FLEET_ENC_KEY`. An optional
   independent D1 `INBOX_DB` binding is also supported for deployments that
   prefer D1. The Worker retains the existing 5-minute health cron and uses the
   1-minute cron as the scheduler alarm fallback.
2. Update panels normally (never restart `agentcontrol` blindly; check running
   workers first). `install.sh` and `scripts/panel-update.sh` install
   `agentcontrol-inbox.service`, which runs `scripts/agent-inbox.py` with a
   single-instance lock against `state_dir/panel.db`. It only reads OpenCode via
   loopback; it never starts/stops the shared serve. It waits quietly until the
   panel is paired.
3. Open your Fleet URL (custom domain) → Inbox settings → **Enable on all eligible
   servers** (or pair one server first as canary). Pairing requires panel admin
   auth and a panel updated with `/api/agent-inbox/pair`; older panels report
   `upgrade_required`.
4. On each phone/desktop, sign in with **Remember this device** to get a
   revocable `__Host-` device login, install the PWA (iOS 16.4+ via Share → Add
   to Home Screen), then **Enable push on this device**. Use Telegram/ntfy as
   fallback channels. Test with **Send test notification**.
5. Verify: complete a task on a canary server, close the browser/computer, confirm
   the Inbox retains the item and the phone receives Push; click Open and verify
   the exact session route `/<base>/server/<server-key>/session/<session>` loads.
   Check `journalctl -u agentcontrol-inbox -n 100`, `GET
   /api/agent-inbox/capabilities` (outbox/lastSync), and Fleet → Inbox settings
   source `lastSeq`/`lastError`.

Rollback: disable Push/notifications first; revoke a bad source in Fleet settings
(panel unpair endpoint is called best-effort) and leave the local watcher running
to buffer events. Restore the previous Worker/UI pair as usual; D1 migrations are
additive and do not delete existing tasks. To rotate an ingest key use **Rotate
key**; to reset a broken sequence use **Resync** (generation increments; local
outbox unacked rows are cleared and current state is re-sent; Fleet task
read/done history is preserved). Never delete the local pairing secret while
trying to debug—revoke and re-pair explicitly.

Panel `/oc/` is network-first for the app shell: the panel serves an inert
`/oc/sw.js` that clears OpenCode's precached shell and reloads controlled tabs
once after an update, so navigation always gets the bridge (deep links, presence
and mobile viewport sizing). Fleet polls `/api/version` against the build
version embedded in the page and reloads automatically after a deploy (with a
short guard against reload loops); it does not depend on a Service Worker
change. The bundled Caddy config only enables HTTP/1.1 + HTTP/2 (no unreachable
HTTP/3 `Alt-Svc` on the loopback `30443` port). The TLS front prefers Caddy's
root-only Unix socket `state_dir/caddy/front.sock` to avoid the multi-MB TCP
send queue that delayed small HTTP/2 responses behind WASM downloads. It falls
back to loopback TCP if the socket is missing or refuses connections. TLS still
terminates at Caddy. Check `ss -xnp` for active socket connections during a
download. Plain machine requests still use Flask directly.
`/api/version` reports the running process version (checkout version
is exposed as `checkout_version` with `runtime_mismatch: true` when files were
updated without a restart); Fleet's legacy repair runs `sudo -n` when the panel
terminal is a non-root `ubuntu` login. ntfy publishes through a paired panel's `/api/agent-inbox/relay/ntfy`
using the panel's own egress IP when available because ntfy.sh rate-limits the
shared Cloudflare Worker IP pool (`HTTP 429`); direct publish is only a fallback.
Fleet → Inbox settings → **Delivery diagnostics** shows recent delivery rows,
ntfy configuration presence, scheduler alarm and last error codes (including
`http_429`, `seen`, `state_changed`, `preferences`).

Inbox UI behavior: toasts are deduplicated per task/attention revision,
auto-dismiss after 8 seconds with a smooth shrinking progress line, and load
failures render an explicit retry state instead of an empty-list message.
Bulk actions (Mark all read / Mark all done / Reopen all) honor the current
filters. Tasks untouched for more than 10 days are deleted by retention, except
the latest task when every task is stale. CPU pressure in Fleet/panel is a
rolling ~60 second average (with `load_1` per-core fallback during warm-up), so
short CPU spikes no longer trigger health warnings.

Known operational constraints: sessions are matched to allowed panel project
directories (`scan_root`/`list_folders`), Cursor workers report end-of-task as
unsupported because there is no verified task outcome API, and WebPush delivery
is at-least-once across provider timeouts (use stable tags and Inbox state).
Official OpenCode releases use the upstream bundled web UI (no local source
patch/build); the watcher negotiates via `/api/info` and the documented V2 event
schema and does not force an upgrade. OpenCode intentionally persists unsent
per-session drafts (text and attachments) in browser storage; once the composer
toolbar is visible they can be sent or removed, and notification deep links open
that same session with its existing timeline and draft.

## Multi-user Fleet (phase 3, opt-in)

Multi-user Fleet is **off by default**. Enable it only after the registry D1
database (`DB`), migration `0003_multiuser.sql`, a verified Owner, and updated
paired panels are in place; set the server-side Worker variable
`MULTIUSER=1` (or `MULTIUSER_ENABLED=1`). Missing `DB`, schema, a verified
session, a policy row or a panel scoped-launch capability fails closed; legacy
single-factor/password-only Fleet sessions are not accepted while enabled.

- Roles are exactly **Owner** and **Member** (panel roles are independent). One
  active Owner is enforced in D1 and API; promotion to Owner is not offered.
  Members only receive explicit server/project grants (`all_projects` includes
  future projects; empty/no grant denies). Personal Inbox, devices, notification
  channels, preferences, recent projects and security are private to each user,
  including from the Owner. The Owner can manage infrastructure, users, grants,
  Cursor, global alerts, copy/settings and audit; never read another user's
  private Inbox or act as them.
- Login is two-step: `POST /api/login {username,password}` validates the password
  and returns only a short-lived purpose-bound challenge; `POST /api/login/totp`
  validates the mandatory TOTP (single-use time-step replay protection) or one
  recovery code and issues an opaque HttpOnly session cookie (rotated on login).
  Legacy setup/password/TOTP/remembered-device bypass paths and the legacy login
  headers are rejected in multi-user mode. Sessions are revoked immediately on
  password/TOTP reset, disable, logout or scope/epoch change.
- Panel access uses a scoped launch: Fleet creates a short-lived grant bound to
  the user, Fleet session, epoch/scope version, server, canonical project and
  optional exact OpenCode session; the paired panel issues a one-time ≤60s
  ticket, redeems it into a distinct `ac_scoped` HttpOnly cookie (never a panel
  admin session), and limits it to the OpenCode/bridge routes for that project
  and owned session. Admin and scoped cookies may not share a browser context
  for scoped access; use a separate browser context for a direct panel login.
  Every panel request (including SSE) revalidates the local scoped session and
  ownership; revocation closes active scoped sessions.
- OpenCode session ownership is panel-local and immutable (session and run IDs,
  project, parent, creation evidence). Creating/listing/opening/forking sessions
  and event streams are authorized against the scoped actor; foreign session
  content is never forwarded. Shared OpenCode is a trusted-teammate model, not
  OS isolation: files, tools and service credentials remain shared at the
  process level.
- Inbox storage adds additive per-user columns/`unassigned_events` via
  `ensureInboxSchema` (existing SQLite DO and optional Inbox D1); legacy rows are
  backfilled to the initial Owner only by an explicit migration. Signed events
  with missing/conflicting ownership are quarantined as minimal metadata and
  advance the legitimate source sequence; they never trigger personal push.
  Every read/action/open/change/presence/preference/device/push/channel route is
  actor-scoped; cross-user IDs return 404 with no side effect.
- Notifications resolve recipients by task owner and current grant before fan-out,
  recheck at dispatch/retry, keep owner-specific channels/preferences and delayed
  Telegram/ntfy fallback cancelled only by the owner's read/open/done or relevant
  state change. Old devices/subscriptions require re-verification; revocation
  disables subscriptions and cancels pending deliveries.
- Audit logs are Owner-only (`GET /api/fleet/audit`, `?format=csv`) with keyset
  pagination and configurable retention (default 90 days); payloads contain
  allowlisted action/result/correlation fields, never prompts, credentials,
  cookies or full URLs. CSV values that begin with spreadsheet formula
  characters are neutralized.

### Multi-user migration and rollback rehearsal

Run rehearsal locally/against a staging D1 first; never expose migration routes
publicly. `fleet/scripts/migrate-multiuser.mjs` now performs a real local
cutover rehearsal over a legacy KV snapshot (`fleet-state.json`) and optional
local SQLite copies (`registry.db`, `inbox.db`, `panel.db`): `--mode apply`
requires `--login`, verified legacy `fleet_auth`, and a stable `--operation-id`;
it takes a lock, writes protected/encrypted backups, applies additive registry
and Inbox schemas, backfills initial-Owner ownership, expires legacy action
tokens, cancels/marks legacy devices and pending deliveries inactive, moves
legacy channels to the Owner, and checkpoints each store. `--mode resume`
continues from per-store checkpoints without creating a second Owner or
duplicating recents; `--mode verify` checks counts, migrations, ownership and
backup decryptability; `--mode dry-run` prints sanitized inventory only. Follow
with the manual checkpoints:

1. **Freeze:** stop Fleet/panel mutations and notification delivery; drain
   in-flight jobs; buffer watcher events in the durable outbox; record source
   watermarks and back up registry D1, KV, Inbox DO/D1, panel `panel.db`,
   sessions, auth/TOTP, devices, channels and ownership metadata (encrypted
   backups, verify decryptability).
2. **Verify:** run `migrate-multiuser.mjs --mode dry-run` / `--mode verify` and
   compare sanitized counts, IDs, FKs and grant ownership; run schema dry-run on
   a copy (`0003_multiuser.sql`, `migrations/inbox/0002_multiuser.sql`). Existing
   owner login/TOTP/reset path must be verified before disabling legacy auth.
3. **Apply/resume:** apply additive schemas with one stable operation ID; assign
   legacy accounts/tasks/recents/preferences/channels and confirmed existing
   sessions once to the initial verified Owner; preserve task IDs, pairing,
   event order and drafts; expire old device/action tokens and pending legacy
   sends; require Owner re-verification. A rerun with the same operation ID must
   not create a second Owner or duplicate notifications; resume from each store
   checkpoint and reconcile discrepancies before unlock.
4. **Enable/verify:** set `MULTIUSER=1` only after verified Owner access and
   scoped panel capability; test Member A/B isolation, exact-session open,
   revocation, Inbox quarantine and notification ownership. Disable legacy CI
   paths that cannot perform mandatory TOTP; use documented manual Owner canary.
5. **Rollback:** before any personal writes, restore snapshots if needed. After
   personal writes, **never** revert to shared-auth software or flatten users;
   enter fail-closed maintenance, retain new events/ownership data, and restore
   a compatible build. Record the chosen rollback point and verify `/api/version`,
   `/health`, process SHA and `update.log` when rolling back.

## Dashboard, Cursor and compact Inbox

- The Fleet dashboard uses a 40/60 desktop grid (projects / Inbox+health) with
  Servers full-width below 1200px, compact Inbox showing two prioritized tasks
  until **Show all N tasks** is expanded. Recent projects show five newest by
  activity; project search covers every allowed project/folder (not just the
  recent ten). Filters/search/expansion survive live refreshes; deep links open
  exact tasks directly.
- Fleet-level **Cursor integration** is stored server-side (`GET/POST
  /api/fleet/config`), audited, and defaults to **OFF**. Effective Cursor access
  requires the Fleet flag, panel integration and role; when OFF no Cursor
  controls/URLs/worker counts/Cursor-only warnings are projected, and all
  Cursor-specific server routes return `integration_disabled`. Changing the flag
  never terminates workers or changes panel flags. To restore: set
  `{"cursorEnabled":true}` via the authenticated Settings toggle or API; to
  retire again set it to `false` (independent panel settings remain unchanged).
- CPU/RAM/Disk use accessible donut rings with numeric centers; missing/paused
  values show `—`, and disk thresholds defer to panel warning/critical checks
  when present. Settings groups General (Appearance/Integrations), OpenCode
  (Copy), Administration (My account/Security/Operation history/Users/Audit),
  Network and System. Copy preview selects all available items by default,
  shows Merge/Replace labels and `N of M`, never auto-selects destinations or
  restart, and preserves hidden target selections.


### Official OpenCode updates and central Fleet controls

OpenCode releases are staged as the official binary only by
`scripts/update-opencode.sh` (`--check`, `--version X --dry-run`, `--stage`).
No upstream source patch, pinned version or web rebuild is used. The served
`/oc/` prefix is removed once by the Flask proxy so the official bundled UI and
API work behind the existing panel authentication; `/oc/` compresses static
assets with Brotli/Gzip and caches build-addressed assets privately while API,
HTML, SSE and errors stay no-store. Runtime official updates are resolved
directly from GitHub (`opencode-upstream.json`), validated locally and
enabled automatically by default (`opencode-update-policy.json`), falling back
to GitHub `releases/latest` redirect and published `SHA256SUMS` when API quota is
exhausted. Fresh OpenCode sessions default to light through an external
same-origin theme bootstrap unless the user already saved a scheme.
gate official upgrades.

Owners get a once-per-day aggregated update notice in Fleet; actions in the
Update OpenCode dialog require explicit selection. The panel exposes durable
`GET/POST /api/opencode/schedule` (`version`, `due_at`, `cancel`); its monitor
triggers the existing idle-safe release service at the scheduled time and does
not interrupt active sessions. Fleet proxies these endpoints at
`/api/fleet/:id/opencode/schedule`. Before production use, run the CI checks and
panel proxy acceptance (`tests/loopback.mjs`); legacy panels can be repaired from
Fleet via `POST /api/fleet/:id/legacy-bootstrap`.


Disk I/O Busy now uses the peak busy percentage across distinct top-level
backing devices sampled with a monotonic clock. Partitions, `dm-*`, loop/ram
devices are not summed, so RAID/NVMe hosts cannot exceed 100% by double
counting. First samples and counter resets report unavailable/null. The panel
Browser integration can be run against a real official binary with
`OFFICIAL_OPENCODE_BIN=/path/to/opencode python -m unittest
tests.test_official_proxy_integration` (skipped otherwise).


Fleet now offers a D1-backed sequential OpenCode canary plan
(`POST /api/fleet/opencode/schedule` with `version`, `servers`, `canary`,
`due_at`, `request_id`). The cron promotes only one target at a time, applies
after the panel prepares it, verifies running/installed version before moving
on, stops remaining targets on failure, and defers a busy target after the
default 3-hour window without interrupting active agents. The Fleet Update
OpenCode dialog uses this plan for both immediate and 02:00 schedules and shows
a canary selector; standalone per-panel scheduling remains available through
`/api/fleet/:id/opencode/schedule`.
