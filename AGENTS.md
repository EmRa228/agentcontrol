# AgentControl — start here

Host systemd only. Flask manages Cursor workers and proxies one shared OpenCode
server. Optional Fleet is a Cloudflare Worker managing many panels. Agent Inbox
connects a local OpenCode watcher to Fleet tasks and device notifications.

**Read `docs/CODE_MAP.md` for the full module/route/state map and exact flow
chains; use it as a router instead of reading the whole repo.** It is dense by
design and current against `1.19.5` (trust `version.json`). `AGENTS.md` is the
short always-read contract; `docs/*.fa.md` are historical reports, not current
instructions.

## Project map (read once, saves searches)

- **Panel update path:** route `POST /api/update/apply` (`panel/routes/system.py`)
  → `start_panel_update` (`app.py`) → `scripts/panel-update.sh` under `systemd-run`.
  Fleet rollouts pass immutable `AC_TARGET` + `AC_JOB_ID`; UI/manual updates
  resolve fetched `origin/main` and generate a job ID after reset. Script resets
  hard, installs units/deps, runs `enable-caddy.sh` with those values, restarts
  `agentcontrol`, verifies running process SHA + job via
  `scripts/verify_panel_update.py` when targeted, then rolls back to `PREV_SHA`
  on failure. `bootstrap.sh` is the install path (`fetch/reset` + `install.sh`),
  not `panel-update.sh`.
- **Isolation bootstrap:** `scripts/enable-caddy.sh` invokes
  `scripts/bootstrap_isolation.py` only during a panel updater run: newer
  updaters pass `AC_TARGET` + `AC_JOB_ID`; legacy updaters set `AC_ISOLATED=1`,
  so the hook resolves the just-reset HEAD and mints a job ID. Direct
  `enable-caddy.sh` calls without those env values stay no-ops. Helper backs up
  env/units/DBs under `state_dir/isolation-backup-*`, stops legacy panel-cgroup
  children, installs the three isolated units, atomically sets
  `AGENTCONTROL_UNITS=1`, logs `state_dir/isolation-bootstrap.log`; repeated
  calls are no-ops. Tests MUST mock `stop_legacy_processes` and `subprocess.run`
  so they never signal the live panel/agent cgroup. Panels older than 1.19.3
  (e.g. v1.18.0) reject update before the updater runs; they need one local root
  bootstrap/update to receive current code (see `docs/OPERATIONS.md`).
- **Fleet:** `fleet/src/index.ts` owns Worker routes/auth/proxy; `registry.ts`
  handles KV vs D1 (`REGISTRY=d1` + `DB`, migrations `0001`–`0003`); `jobs.ts`
  owns durable canary rollouts (`POST /api/fleet/update-all`), OpenCode sequential
  plans and large settings copies; `index.ts` + `inbox.ts`/`inbox_store.ts` own
  Agent Inbox (Durable Objects default, optional `INBOX_DB`); `identity.ts` +
  `multi_http.ts` own opt-in multi-user (`MULTIUSER=1`). TOTP-enabled panels
  reject legacy `X-Fleet-Password` (`401 totp_required`); owner runs signed-in
  dashboard updates. `fleet/CLOUDFLARE.md` documents quota/polling rules.
- **OpenCode releases:** `scripts/update-opencode.sh` stages a requested official
  binary only (upstream bundled web UI, no source patch or rebuild), `--check`
  resolves the current stable upstream release dynamically, and
  `scripts/install-opencode.sh` installs that latest release on demand. There is
  no pinned OpenCode version, compatibility catalog or approved-version list.
  Runtime `panel/releases.py` resolves the latest stable official GitHub release
  (`opencode-upstream.json`), validates digest/revision and smoke-tests locally.
  Automatic official updates are enabled by default (`opencode-update-policy.json`,
  `GET/POST /api/opencode/auto-update`, monitor `auto_tick`), wait for idle
  sessions, snapshot/rollback, and require no catalog entry or panel version bump.
  `candidate()` = newer verified upstream target; `current_release()` = matching
  installed upstream release; `/api/opencode/versions` exposes `already_current`,
  `policy`, `auto`, `upstream`; normal apply/schedule require isolation + idle
  sessions while explicit `force: true` (Update now) interrupts active sessions
  and restarts only OpenCode; journal/rollback in `opencode-job.json`.
- **OpenCode `/oc/` proxy:** public static GET/HEAD assets negotiate `br`/`gzip`
  with loopback OpenCode, preserve upstream `Content-Encoding`/`Content-Length`/
  `ETag`/`Vary`, switch the loopback cap off for API/SSE/HTML, and cache assets
  privately: immutable only with a `?v=` matching the current build token,
  otherwise `private, no-cache`. Caddy is h1/h2 only (no unreachable H3
  `Alt-Svc` on loopback 30443) and `scripts/tls_front.py` bounds socket buffers
  to prevent large WASM downloads from queueing ~20s ahead of small responses. HTML navigation uses an external same-origin
  theme bootstrap so fresh OpenCode sessions default to light without rewriting
  stored user preferences; sensitive API/SSO/error responses remain `no-store`.
- **Panel/Fleet visual defaults:** light is the default theme for AgentControl,
  Fleet and fresh OpenCode sessions; per-browser saved choices win. Fleet's
  OpenCode launch button is an icon+label `btn-opencode` with an immediate
  `Opening…` loading state, panel/OpenCode version cells show compact below-
  version Update buttons, and legacy panels (before 1.19.3) can be repaired from
  Fleet through the fixed admin-terminal bootstrap command. Fleet snapshot cards
  include cached OpenCode `latest`/`update_available`/`auto`; no `pinned` field.
- **Panel UI:** `templates/index.html` + external `static/panel.js` (CSP, delegated
  `data-action`, `TEMPLATES_AUTO_RELOAD` + no-store). The admin terminal lazily
  loads vendored xterm.js + addon-fit (`static/vendor/xterm/`, MIT license),
  supports browser paste (Ctrl/Cmd+V, right-click, toolbar Paste via Clipboard
  API with prompt fallback) and viewport fullscreen. **Fleet UI:** edit
  `fleet/ui/*`, bundle to `fleet/public/index.html` via
  `npm --prefix fleet run build`; never edit generated HTML. Browser fixtures:
  `tests/{browser,multiuser,loopback}.mjs` with `BROWSER_DEPS=/tmp/ac-browser`
  `data-action`, `TEMPLATES_AUTO_RELOAD` + no-store). **Fleet UI:** edit
  `fleet/ui/*`, bundle to `fleet/public/index.html` via
  `npm --prefix fleet run build`; never edit generated HTML. Browser fixtures:
  `tests/{browser,multiuser,loopback}.mjs` with `BROWSER_DEPS=/tmp/ac-browser`
  (Playwright/Chromium).
- **Core subsystems:** worker lifecycle (`app.py` + `panel/workers.py` +
  `scripts/service-exec.py`); OpenCode serve/proxy/credentials
  (`opencode_panel.py` + `panel/routes/opencode.py`); Shared settings sync
  (`fleet/ui/copy.js` → `fleet/src/{index,settings,capabilities,jobs}.ts` →
  `routes/settings.py` → `opencode_panel.py`); Inbox local watcher
  (`panel/agents/*` + `scripts/agent-inbox.py`) and Fleet hub
  (`fleet/src/{inbox,inbox_store,device,webpush}.ts`); backup/health/notify
  (`panel/{backup_config,backup_files,health,metrics,monitor,notify,db}.py`,
  `scripts/backup.py`, `scripts/maintenance.py`); multi-user ownership
  (`panel/ownership.py`, `routes/scoped.py`, `fleet/src/identity.ts`).
- **Test safety:** use `PANEL_DISABLE_BACKGROUND=1 STATE_DIR="$(mktemp -d)"` for
  panels; never run helper/updater scripts or real migration against live
  config/state. Keep private config/DBs/credentials out of Git and output. On the
  live host do not restart panel/OpenCode or run bootstrap unless explicitly
  performing that rollout; active sessions are interrupted.

## Work efficiently

- Check `git status -sb` first. Preserve unrelated edits (including known local
  ignored/untracked files); stage explicit paths only. Make the smallest correct
  change; reuse existing helpers; no unsolicited refactors.
- Pick the owning row below, then use `docs/CODE_MAP.md` for modules/flows or
  `rg -n` for the named symbol/route. Read only matching sections. Search headings
  with `rg -n '^#'` before reading a long doc.
- `docs/*.fa.md` are historical plans/reports, not current instructions (local
  ignored handoff notes are also not source of truth). Avoid broad searches in
  generated HTML, lockfiles, vendor trees, `.opencode-web-builds`, and versioned
  legacy patches.
- Run targeted checks first; broaden for shared code, auth/security, migrations,
  update/bootstrap, OpenCode releases, and Fleet storage. Report actual checks,
  failures, and remaining risks; stop when criteria are met.

## Task → entry points → checks

Paths relative to repo root. `routes/` below means `panel/routes/`.
Python test names omit `tests/test_` and `.py`. Fleet checks are below.

| Task | Start here, follow only the affected layer | Checks / deeper reference |
|---|---|---|
| Need orientation / module map | `docs/CODE_MAP.md`; `version.json`, `git status` | `docs/ARCHITECTURE.md` |
| Panel request, login, permissions | `app.py` hooks → `routes/{auth,_live}.py`, `panel/security.py`, `panel_{sessions,totp}.py` | `security`, `panel_totp`, `web_routes`; `docs/API.md` |
| Panel UI | `templates/index.html` + `static/panel.js` | `web_routes`, `tests/browser.mjs` |
| Cursor lifecycle, git, networking | `routes/workers.py`, `panel/workers.py`, `worker_git.py`, `cursor_bridge.py`, `proxy_pool.py`, `xray_client.py` | `lifecycle`, `worker_*`, `proxy_*` |
| OpenCode serve, proxy, credentials | `opencode_panel.py`, `routes/opencode.py`, `panel/static/agent_inbox_bridge.js` | `opencode_panel`, `opencode_network`, `tests/loopback.mjs` |
| OpenCode updates/schedules | `panel/releases.py`, `scripts/{update-opencode,install-opencode}.sh` | `official_*`, `lifecycle`, `opencode_proxy_cache` |
| Copy OpenCode settings | `fleet/ui/copy.js` → `fleet/src/{index,settings,capabilities,jobs}.ts` → `routes/settings.py` → `opencode_panel.py` | `settings_sync`, Fleet; `docs/SHARED_SETTINGS.md` |
| Inbox missing task / push / deep link | `panel/agents/{watcher,opencode_v2,tracker,store,outbox}.py` → `fleet/src/{inbox,inbox_store,device,webpush}.ts` + `fleet/ui/inbox.js` | `agent_inbox*`, Fleet; `docs/ARCHITECTURE.md` § Agent Inbox |
| Fleet dashboard, reload, registry, rollout | `fleet/ui/{index.html,boot.js,dashboard.js,operations.js,pwa.js}`, `fleet/src/{index,auth,registry,jobs}.ts` | Fleet `npm test`/`tsc`/dry-run, browser; `fleet/CLOUDFLARE.md` |
| Multi-user scoped launch / migration | `panel/ownership.py`, `routes/scoped.py`, `fleet/src/{identity,multi_http}.ts`, `fleet/scripts/migrate-multiuser.mjs` | `scoped_launch`, `multiuser_migration`, `tests/multiuser.mjs`; `docs/OPERATIONS.md` § Multi-user |
| Health, alerts, audit, backup | `panel/{monitor,health,metrics,diskstats,notify,audit,db,backup_config,backup_files}.py`; `scripts/backup.py`; `fleet/src/{health,notify}.ts` | `notifications`, `backup*`, `panel_db`, `diskstats`, Fleet |
| Install, TLS, update, recovery | `install.sh`, `scripts/{panel-update,enable-caddy,install-caddy,bootstrap_isolation,tls_front}.sh/py`, `panel/{updates,releases}.py` | `bootstrap_isolation`, `host_runtime`, `tls_front`, `caddy_allow`; `docs/OPERATIONS.md` |
| Docs only | `AGENTS.md`, `docs/CODE_MAP.md`, `docs/{ARCHITECTURE,API,CONFIG,OPERATIONS,DEVELOPMENT,SHARED_SETTINGS}.md`, READMEs | Version bump not required |

## Constraints that prevent costly mistakes

- Public repo: keep private domains/tokens/IPs configurable. Never print, log or
  commit credentials, cookies, pairing data, local config/DBs, `PUSH.local.md`
  or local patches. Check status before staging; stage explicit files only.
- Default layout: `:30228` TLS front → loopback Caddy `:30443` → Flask `:30328`
  → `/oc/` → loopback `:4096`. Machine API paths (`/api/`, `/health`, `/metrics`,
  `/readyz`) stay plain HTTP to Flask; browser pages redirect to HTTPS. Run
  `scripts/enable-caddy.sh` before Flask restart and `scripts/install-caddy.sh`
  after. Document runtime changes in `docs/OPERATIONS.md`.
- Before restarting, check active workers/sessions and unit ownership. Isolated
  units (`AGENTCONTROL_UNITS=1`) do not auto-start after intentional stop/idle and
  keep panel restart from interrupting worker/OpenCode PIDs; legacy children share
  Flask's cgroup. Restarting OpenCode interrupts sessions. Preserve stable
  `agentcontrol-<folder>` and UUIDv5 `WORKER_NAMESPACE`; never kill unverified PIDs.
- Enforce roles/same-origin/audit on every mutation. Panel CSP requires external
  JS and delegated `data-action`; Fleet has its own single-file UI. No secret
  values in Fleet previews/snapshots/logs; keep operator-only D1 registry
  migrations/rotation/rollback out of public HTTP routes.
- Copy **only OpenCode** data/settings, never panel auth/config/Cursor settings.
  Use loopback `/api/credential` via `opencode_panel.py`, never direct SQLite
  writes or OAuth delete-to-replace. Resolve latest official release dynamically;
  use `scripts/update-opencode.sh` for staging.
- Fleet needs hostnames (no raw IP fetch) and quota discipline; read
  `fleet/CLOUDFLARE.md` before polling/cache/KV/D1 changes. Missing D1 binding/key/
  schema fails closed. Never provision an empty D1 and set `REGISTRY=d1`.

## Verify and release

- Panel targeted: `PANEL_DISABLE_BACKGROUND=1 STATE_DIR="$(mktemp -d)"
  ./venv/bin/python -m unittest tests.test_settings_sync`. Full:
  `... -m unittest discover -s tests` (currently ~211 tests, 1 skipped).
- Fleet (inside `fleet/`, Node 22): `npm test` (build drift + Worker/Inbox tests),
  `npx tsc --noEmit`, `npx wrangler deploy --dry-run --outdir /tmp/fleet-dryrun-dist`;
  `npm run build` after `fleet/ui/*` or version edits.
- Browser: `BROWSER_DEPS=/tmp/ac-browser node tests/browser.mjs`,
  `... node tests/multiuser.mjs`, `PYTHON=/opt/agentcontrol/venv/bin/python
  BROWSER_DEPS=/tmp/ac-browser node tests/loopback.mjs` (synthetic fixtures only).
- Shell/Python: `bash -n scripts/*.sh`, `python3 -m compileall -q app.py panel`,
  `git diff --check`, `python3 scripts/sync-versions.py --check`.
- User-visible change: update `version.json` (`version`, `updated`), run
  `python3 scripts/sync-versions.py`, **then** `npm --prefix fleet run build`.
  Docs-only: no version bump. Include generated UI/lock/version files only when
  changed; do not stage local preexisting edits.
- Release: run full checks, push verified commit to `main` before rollout
  (updater uses hard reset). CI tests panel + Fleet/browser; `fleet-deploy.yml`
  deploys Worker/UI + D1 migrations. Verify exact-SHA Actions, `/health`,
  `/api/version`, running process SHA, `update.log`, and live OpenCode/worker PIDs
  for panel updates. See `docs/DEVELOPMENT.md` § Versioning & release and
  `docs/OPERATIONS.md` § Update.
