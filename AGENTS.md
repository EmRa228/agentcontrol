# AgentControl — start here

Host systemd only. Flask manages Cursor workers and proxies one shared OpenCode
server. Optional Fleet is a Cloudflare Worker managing many panels. Agent Inbox
connects a local OpenCode watcher to Fleet tasks and device notifications.

## Work efficiently

- Check `git status -sb` first. Preserve unrelated edits. Make the smallest
  correct change; start once you have enough context. No unsolicited refactors.
- Pick one row below. Search the named files for a route, symbol or DOM id;
  read only matching sections. Batch independent reads. For depth, search
  headings (`rg -n '^##' docs/OPERATIONS.md`) then read one relevant section.
- Avoid generated HTML, lockfiles, vendor trees and versioned patches in broad
  searches. `docs/*.fa.md` are historical plans/reports, not current instructions.
- Run targeted checks; broaden for shared code, security, migrations and critical
  paths. Review the final diff once. Repeat only after changes or failures.
  Report actual checks, failures and remaining risks; stop when criteria are met.

## Task → entry points → checks

Paths relative to repo root. `routes/` below means `panel/routes/`.
Python test names omit `tests/test_` and `.py`. Fleet checks are below.

| Task | Start here, follow only the affected layer | Checks / deeper reference |
|---|---|---|
| Panel request, login, permissions | `app.py` hooks → `routes/{auth,_live}.py`, `panel/security.py`, `panel_{sessions,totp}.py` | `security`, `panel_totp`, `web_routes`; `docs/API.md` |
| Panel UI | `templates/index.html` + `static/panel.js` | `web_routes`, `tests/browser.mjs` |
| Cursor lifecycle, git, networking | `routes/workers.py`, `panel/workers.py`, `worker_git.py`, `cursor_bridge.py`, `proxy_pool.py`, `xray_client.py` | `lifecycle`, `worker_*`, `proxy_*` |
| OpenCode serve, proxy, mobile composer | `opencode_panel.py`, `routes/opencode.py`, `panel/static/agent_inbox_bridge.js` | `opencode_panel`, `opencode_network`, `tests/loopback.mjs` |
| Copy OpenCode settings | `fleet/ui/copy.js` → `fleet/src/{index,settings,jobs}.ts` → `routes/settings.py` → `opencode_panel.py` | `settings_sync`, Fleet; `docs/SHARED_SETTINGS.md` |
| Inbox missing task | `panel/agents/{watcher,opencode_v2,tracker,store,outbox}.py` → `fleet/src/{inbox,inbox_store,inbox_schema}.ts` | `agent_inbox`, Fleet; `docs/ARCHITECTURE.md` § Agent Inbox |
| Inbox push, ntfy, deep link | `fleet/src/{inbox,device,webpush}.ts`, `fleet/ui/inbox.js`, `fleet/public/sw.js`, `routes/inbox.py` | `agent_inbox_routes`, Fleet; `docs/OPERATIONS.md` § Agent Inbox |
| Fleet dashboard, reload, registry, rollout | `fleet/ui/{index.html,boot.js,dashboard.js,pwa.js}`, `fleet/src/{index,auth,registry,jobs}.ts` | Fleet; `fleet/README.md` |
| Health, alerts, audit | `panel/{monitor,health,metrics,notify,audit,db}.py`; Fleet `fleet/src/{health,notify}.ts` | `notifications`, `panel_db`, Fleet |
| Config, state, backup | `panel/{config,backup_config,backup_files}.py`, `routes/backup.py`, `scripts/backup.py` | `backup*`; `docs/CONFIG.md` |
| Install, TLS, update, recovery | `install.sh`, `scripts/{tls_front.py,panel-update.sh}`, `panel/{updates,releases}.py` | `host_runtime`, `tls_front`, `caddy_allow`; `docs/OPERATIONS.md` |

## Constraints that prevent costly mistakes

- Public repo: keep private domains configurable. Never print, log or commit
  credentials, cookies, pairing data, local config/DBs, `PUSH.local.md` or local
  patches. Check status before staging; stage explicit files only.
- Default path: `:30228` TLS front → loopback Caddy `:30443` → Flask `:30328`
  → `/oc/` → loopback `:4096`. Run `scripts/enable-caddy.sh` before Flask restart
  and `scripts/install-caddy.sh` after. Document runtime changes in `docs/OPERATIONS.md`.
- Before restarting, check active workers, sessions and unit ownership. Legacy
  children share Flask's cgroup; isolated units are optional. Restarting OpenCode
  interrupts sessions. Preserve `agentcontrol-<folder>` and UUIDv5 `WORKER_NAMESPACE`.
- Enforce roles and same-origin rules; audit mutations. Panel CSP requires
  external JS and delegated `data-action` for refreshed lists. Fleet has its own UI.
- Copy **only OpenCode** data, never panel auth/config or Cursor settings. Use
  loopback `/api/credential` via `opencode_panel.py`, never direct SQLite writes
  or OAuth delete-to-replace. Read pins from `scripts/opencode-versions.sh`;
  use `scripts/update-opencode.sh` for upgrades.
- Fleet needs hostnames. Check `fleet/CLOUDFLARE.md` before polling/cache/KV
  changes. Edit `fleet/ui/*`, never generated `fleet/public/index.html`.
  `fleet/public/sw.js` is Fleet's worker; panel `/oc/sw.js` is a separate route.

## Verify and release

- Panel (repo root): `PANEL_DISABLE_BACKGROUND=1 STATE_DIR="$(mktemp -d)" ./venv/bin/python -m unittest tests.test_agent_inbox_routes` (replace module).
  For full coverage replace `tests.test_agent_inbox_routes` with `discover -s tests`.
- Fleet (inside `fleet/`, Node 22): `npm run build` after UI/version edits;
  `npm test` checks generated HTML, inline syntax and Worker behavior. Run
  `npx tsc --noEmit` and `npx wrangler deploy --dry-run --outdir /tmp/fleet-dryrun-dist`.
  Browser fixtures (saved session, assets, SSE, terminal WS): `docs/DEVELOPMENT.md` § Fleet.
- User-visible changes require `version.json` version/date, then
  `python3 scripts/sync-versions.py` **then** `npm --prefix fleet run build`.
  Include generated files and update relevant docs. Docs-only: no bump.
- Release: run full checks, push verified commit to `main` before rollout
  (updater uses hard reset). Fleet CI deploys Worker/UI on `fleet/**` changes;
  panel rollout is separate, canary first. Verify `/api/version`, panel `/health`
  and `update.log`. See `docs/DEVELOPMENT.md` § Versioning & release.
