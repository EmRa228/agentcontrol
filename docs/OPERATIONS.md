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

Three equivalent paths (all run `scripts/panel-update.sh`):

- UI **Update panel** / `POST /api/update/apply`
- `sudo /opt/agentcontrol/bootstrap.sh` (fetch + reset + install)
- Fleet **Update all panels** (calls the API on each non-paused server)

`panel-update.sh` fetches `origin/main` with a timeout, `git reset --hard`, upgrades
pip deps, runs `enable-caddy.sh`, restarts the unit, waits for `/health`, then
`install-caddy.sh` and refreshes logrotate/fail2ban. On a failed health check it
resets to the previous commit and restarts again. The API starts it through
`systemd-run` (outside the panel cgroup) so the restart cannot kill the updater.
Lock/PID: `state_dir/update.lock`; output: `state_dir/update.log`. It rewrites SSH
origins to HTTPS because SSH is often blocked.

Fleet “Update all panels” is **canary-first**: the first server must come back
healthy with a new version before the remaining servers are updated.

> `git reset --hard` discards local changes. Commit and push before rolling out.

### Rollback

There is no automated rollback. Manual:

```bash
cd /opt/agentcontrol
git fetch origin main
git reset --hard <previous-sha>        # or a tag/release commit
./venv/bin/pip install -r requirements.txt
sudo bash scripts/enable-caddy.sh
sudo systemctl restart agentcontrol
sudo bash scripts/install-caddy.sh
```

Back up `/etc/agentcontrol` and `state_dir/sessions.db` before a risky change.

## Shared settings / OpenCode credential transfer

Fleet **Shared settings** copies OpenCode-only state between servers: panel OpenCode
provider keys/default model, `opencode.json`, model store, and live OpenCode
credentials (OpenRouter key, OpenAI/OpenCode OAuth accounts). It never touches panel
password, TOTP, sessions, tokens, panel config, or Cursor settings. Full contract:
`docs/SHARED_SETTINGS.md`.

Operational flow:

1. Open Fleet → **Shared settings** → choose a **source server**; Fleet loads
   available items and credentials (metadata only, no secrets).
2. Tick the components/credentials to copy, tick target servers, choose whether to
   restart OpenCode serve on targets, then **Copy selected items** (direct) or
   **Save selected items as shared entry** for later pushes.
3. Check the per-target result. `results[].body.applied` lists applied components;
   `errors` lists per-item failures. Partial panel apply returns HTTP 207 and Fleet
   marks that target failed.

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
  restic). Weekly: `agentcontrol-backup-maintain.timer` → `run --maintain`
  (forget + prune). Manual: panel → Backup → Run now / Verify / Retention.
- Status: panel Backup modal, `/api/backup`, `state_dir/backup-status.json`,
  `journalctl -u agentcontrol-backup.service`, `state_dir/backup.log`.
- Discovered DB containers: `scripts/backup.py discover`. Engines: postgres /
  pgvector (`pg_dump -Fc` + globals), mariadb / mysql (all-databases dump),
  mongo (archive), redis (`BGSAVE`; volume file is in the restic paths).
- Restore a DB dump: `docker exec -i <container> pg_restore -U <user> -d <db>
  --clean < dump.dump` (pg) or `mariadb < all-databases.sql`. Restore host
  files: `restic restore latest --target / --include <path>` (repository and
  password from `backup.restic.env_file`).
- Migrating from the old `/opt/dockerbackup` setup: `install.sh` imports
  `/opt/dockerbackup/.env` (repository, AWS keys, retention) into
  `config.yaml backup:` + `/etc/agentcontrol/backup.env` and disables the
  legacy `vps-backup-*` timers automatically.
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
| OpenCode button returns `install_required` repeatedly | `opencode-install.log`; needs GitHub + package registry; pinned version/build mismatch |
| `/oc/` is blank | web build missing/mismatched; run `scripts/install-opencode.sh`; hard reload assets |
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
- OpenCode updates: `scripts/update-opencode.sh --check` (no changes) or
  `--version X` (digest verification, 3-way patch, build/smoke, atomic swap,
  rollback). The UI exposes the same via Settings → OpenCode.
- `agentcontrol-maintenance.timer` runs daily at 04:00: retention, `/etc` + SQLite
  backups (`state_dir/backups`), old build cleanup, disk/cert/version alerts.
- Terminal: admin-only, disabled with `terminal_enabled: false`; every open is
  audited.
- Rotate `FLEET_ENC_KEY` only with a migration plan: server passwords encrypted with
  the old key cannot be read after the key changes.
