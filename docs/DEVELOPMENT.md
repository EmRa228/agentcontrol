# Development

Python panel + static UI; Fleet is TypeScript on Cloudflare Workers. Start with
`AGENTS.md`, then `docs/CODE_MAP.md` for module/route/flow lookups. Panel has no
bundler — `templates/index.html` holds markup + inline CSS and `static/panel.js`
is an external ES module (CSP-safe, no inline JS). Fleet UI source is
`fleet/ui/*` and is deterministically bundled to `fleet/public/index.html`.

## Local panel

```bash
cd /opt/agentcontrol
python3 -m venv venv && ./venv/bin/pip install -r requirements.txt
PANEL_DISABLE_BACKGROUND=1 PORT=18080 INTERNAL_PORT=0 BIND_HOST=127.0.0.1 \
STATE_DIR="$(mktemp -d)" ./venv/bin/python app.py
```

- `ensure_host_panel()` refuses to start inside Docker. Tests mock it.
- Without `/etc/agentcontrol/config.yaml`, `config.example.yaml` is read.
- Always use a throwaway `STATE_DIR` so you never touch real sessions/workers.
- `PORT` forces the public port; `INTERNAL_PORT=0` has Flask serve directly.
- Production still runs the Werkzeug dev server (`app.run`) behind the TLS front
  and Caddy; do not add blocking calls to request handlers. WebSocket routes rely
  on Werkzeug 3.1 + `simple-websocket`.
- Never run `scripts/bootstrap_isolation.py` or update/upgrade helpers against a
  live panel cgroup from this environment. Tests mock process/systemd calls.

## Tests

```bash
export PANEL_DISABLE_BACKGROUND=1
export STATE_DIR="$(mktemp -d)"
./venv/bin/python -m unittest discover -s tests          # full panel suite
./venv/bin/python -m unittest tests.test_settings_sync -v
./venv/bin/python -m unittest tests.test_panel_totp tests.test_lifecycle -v
./venv/bin/python -m unittest tests.test_bootstrap_isolation -v
bash tests/test_install_wizard_network.sh
node --check static/panel.js
bash -n scripts/*.sh
python3 -m compileall -q app.py panel
```

Coverage includes auth/API-key setup, sessions, TOTP, Argon2 upgrades, scoped
tokens, login lockout, SQLite store, notifications, TLS front redirects, Caddy
allow, host runtime guards, proxy pool/xray client/network modes, OpenCode
panel/URL/proxy/credentials, official OpenCode release/smoke/schedule logic,
isolation bootstrap + legacy hook fallback, worker git/data/log parsing,
appliance/wizard defaults, backup config/files/routes, disk stats, settings sync
and panel web routes (CSP, v1 aliases, health, audit, OpenMetrics, OpenAPI,
public status). See `docs/CODE_MAP.md` § Test map for per-file ownership.

**Add a test with every endpoint or behavior change.** Prefer `app.test_client()`
for routes and pure function tests for helpers; mock subprocess/network and never
target real panel state, real OpenCode port 4096, or `/etc/agentcontrol`.
`tests/test_bootstrap_isolation.py` must mock `stop_legacy_processes` and
`subprocess.run` for helper migration tests so it never signals the live panel/
agent cgroup. Backup/restore tests skip real Restic when unavailable and report
BLOCKED rather than PASS.

### Testing Shared settings / OpenCode credentials safely

- `tests/test_settings_sync.py` starts a fake OpenCode credential HTTP server on
  an ephemeral port and sets `app.CFG["opencode_port"]` plus
  `opencode_serve_password_file` to temp paths. It never talks to the real panel's
  OpenCode serve on 4096 or writes `/etc/agentcontrol`.
- If you add sync/credential routes or helpers, mirror that pattern (fake loopback
  server, temp files) and cover component selection, idempotent re-apply,
  key-with-same-ID replacement, OAuth never deleted (no revoke), activation,
  preflight typed failures and `207 partial` retry behavior.
- Never test against a real `opencode.db`/`auth.json`; never assert on secret
  values in Fleet preview summaries (preview must contain metadata only).
- Full contract and safety invariants: `docs/SHARED_SETTINGS.md`.

## Adding an endpoint

1. Add the route to the matching blueprint in `panel/routes/` (`auth`, `backup`,
   `workers`, `inbox`, `opencode`, `proxy`, `settings`, `system`, `scoped`,
   `ops`). Route modules resolve helpers/globals from `app.py` via
   `panel/routes/_live.py`; use globals dynamically, don't copy references.
2. If adding a new blueprint/module, register/install it in `app.py` alongside the
   existing loop. It is protected by `app.before_request` unless you add its
   **unprefixed** endpoint name to the explicit `open_endpoints` allowlist
   (justify why). Keep `/api/v1` alias behavior working.
3. Validate `name` via `folder_path()`/existing helpers; never build shell strings
   from user input. Enforce `required_role()`/admin role and same-origin for browser
   mutations. Record an audit row for every mutation.
4. Return `{"error": "..."}` with 4xx/5xx; keep payloads compact for Fleet. Never
   expose secret values, local paths, hostnames, or raw upstream bodies in Fleet
   safe DTOs.
5. If it mutates worker/OpenCode state, respect per-project locks, identity/PID
   checks, idle checks and `reconcile_state()` semantics from `docs/CODE_MAP.md`.
6. Add a test and a row in `docs/API.md`. If it adds config/env, update
   `docs/CONFIG.md` and `config.example.yaml`. If it changes Shared settings or
   OpenCode credential flow, update `docs/SHARED_SETTINGS.md` too. If it changes
   architecture/flows, update `docs/CODE_MAP.md` and `docs/ARCHITECTURE.md`.
7. User-visible change → bump versions (`version.json`, `scripts/sync-versions.py`,
   Fleet build) and update README/AGENTS/docs if behavior is described there.
   Docs-only edits need no bump.

## UI conventions

- `templates/index.html` holds markup; `static/panel.js` is an ES module. No
  inline `<script>`/`onclick`: buttons use `data-action` (optional `data-arg`)
  and the delegated dispatcher at the end of `panel.js`.
- CSP uses a per-request nonce; inline event handlers are blocked. Keep dynamic
  markup on `data-action`, `data-*` attributes and delegated listeners.
- Projects list re-renders on a 2 s poll. Reflection/action buttons must use
  delegated handlers — inline `onclick` on fresh markup is fragile and blocked
  by CSP.
- Modals set `data-modal-closable`; polling pauses while a modal is open.
- Settings are modals; long operations show `oc-progress` / start-step UI.
- Themes are CSS variable overrides (`data-theme` on `<html>`): dark/light/nord.
- Browser checks: saved-session reload, `/oc/` assets (JS/CSS MIME), SSE
  `/oc/global/event`, terminal WebSocket, mobile width (30228 from a phone).

## Frontend changes & template caching

- `TEMPLATES_AUTO_RELOAD` is enabled in `app.py`, and `GET /` sends
  `Cache-Control: no-store` (`panel/routes/auth.py`). Editing
  `templates/index.html` takes effect on next page load without service restart
  — do not remove these; Jinja production cache otherwise serves stale HTML.
- `static/panel.js` is served fresh (versioned query `?v=<version>`); no restart
  needed. Python changes (`app.py`, `panel/*.py`) require a restart — follow the
  restart safety rule in `AGENTS.md` (check running workers/sessions first).
- CSS and shared markup live in `templates/index.html`. Mind rule order: a later
  class rule silently overrides an earlier one at equal specificity. Add overrides
  as `.modal.modal-wide` or after the base rule.

## Fleet

Use Node 22 as in CI (`node:sqlite`). From the repo root:

```bash
(
cd fleet || exit 1
npm ci
npm run build               # generate public/index.html from ui/
npm test                    # build drift + Worker/Inbox tests
npx tsc --noEmit
npx wrangler deploy --dry-run --outdir /tmp/fleet-dryrun-dist
# npx wrangler dev           # optional local server
)
```

The UI source lives in `fleet/ui/`; `fleet/public/index.html` is a generated
single HTML file (required for KV and CI). Run `npm run build` before committing
UI edits and verify `npm test` reports no build drift; never edit both copies.
`fleet/build.mjs` inlines `<!-- include:foo.js -->` markers, embeds the version
from `version.json`, and syntax-checks inline scripts; `--check` verifies output
without rewriting.

Browser tests use synthetic local fixtures and dependencies installed outside the
repo:

```bash
npm install --prefix /tmp/ac-browser playwright @sparticuz/chromium
python -m venv /tmp/browser-env
/tmp/browser-env/bin/pip install -r requirements.txt
BROWSER_DEPS=/tmp/ac-browser node tests/browser.mjs
BROWSER_DEPS=/tmp/ac-browser node tests/multiuser.mjs
PYTHON=/tmp/browser-env/bin/python BROWSER_DEPS=/tmp/ac-browser node tests/loopback.mjs
```

`tests/browser.mjs` covers panel/Fleet flags, reload, keyboard, failed save
rollback, settings routes, responsive themes, rollout dialog/readiness and direct
copy/retry; `tests/multiuser.mjs` covers O/A/B/X isolation, audit, scoped launch,
revocation and mobile overflow; `tests/loopback.mjs` starts a temporary Flask
panel and Basic-auth synthetic OpenCode peer to verify authenticated project open
without a Cursor key, session reload, `/oc/` assets, SSE and terminal WebSocket.
None touches production. Local backup/restore tests skip only the real Restic
repository restore when `restic` is unavailable (reported BLOCKED, not PASS).

- `wrangler.jsonc` holds Worker bindings: KV, optional registry `DB`/`REGISTRY`,
  Durable Objects `INBOX_STORE`/`INBOX_SCHEDULER`, ASSETS. `fleet/version.json` is
  inlined at build by Wrangler/`build.mjs`. Registry D1 binding can be injected by
  `fleet/scripts/configure-d1.mjs` from deploy secrets.
- `fleet/src/settings.ts` owns Shared settings store/filter/summary;
  `fleet/src/capabilities.ts` owns preflight/typed error codes;
  `fleet/src/jobs.ts` owns D1 rollout/OpenCode/copy jobs; `fleet/src/index.ts`
  owns HTTP routes/proxy calls; `fleet/src/identity.ts` + `multi_http.ts` own
  multi-user; `fleet/src/inbox.ts` + `inbox_store.ts` own Agent Inbox.
- Fleet Node tests in `fleet/test.mjs` and `fleet/test-inbox.mjs` use `esbuild`
  and Node `node:sqlite` D1-shaped fixtures. They cover credential preservation/
  conflicts/migration/rotation/rollback export, selection/preflight, notification
  independent retry, durable rollout/copy leases and Worker request safeguards.
  CI runs them plus build drift, `tsc --noEmit` and Wrangler dry-run. True remote
  D1 migration and live systemd restart tests remain operator drills, not local
  PASS.
- CI/workflows:
  - `.github/workflows/ci.yml`: panel ruff/compile/version/unittest; Fleet
    build/test/tsc/browser/loopback/dry-run; shell `bash -n`.
  - `.github/workflows/fleet-deploy.yml`: on `fleet/**`/panel files push to main,
    deploys Worker, applies idempotent D1 migrations (`0001`–`0003`) when D1 is
    resolvable, syncs Fleet UI to KV, and optionally calls Fleet
    `/api/fleet/update-all` using `FLEET_URL`/`FLEET_PASSWORD` (TOTP dashboard
    returns manual warning).
  - `.github/workflows/opencode-compatibility.yml`: scheduled/manual/push paths;
    smokes official OpenCode on x64+arm64, publishes `opencode-verified.json`
    entries with `panel` from `version.json` via bot commit `[skip ci]`.
  - `.github/workflows/fleet-d1.yml`: manual operator D1 provision/activate.
- Any polling/caching/KV change must be estimated against `fleet/CLOUDFLARE.md`.
- Manual/automated Fleet check: add a server, load cache, rotate a server,
  start/stop a project, open OpenCode, pause/resume, and in Copy OpenCode settings
  preview a source (items + credential checkboxes), copy selected items to
  targets, retry failed targets, verify normal panel login. Saved entries are
  legacy compatibility only and no longer part of the primary UI.
- Shared settings / credential behavior: `docs/SHARED_SETTINGS.md`.

## Versioning & release

Version locations are synchronized by `scripts/sync-versions.py` from `version.json`:

- `version.json` (panel `/health`, update check)
- `fleet/version.json` and `fleet/public/version.json` (Fleet UI/update)
- `fleet/package.json` + `fleet/package-lock.json` (metadata; not read at runtime)

Push before rollout: the targeted panel updater verifies requested commit against
`origin/main`. Docs-only changes do not require a version bump.

Release checklist:

1. Tests pass; docs updated (`AGENTS.md`, `docs/CODE_MAP.md`, `docs/API.md`,
   `docs/CONFIG.md`, `docs/ARCHITECTURE.md`, `docs/OPERATIONS.md`,
   `docs/DEVELOPMENT.md`, `docs/SHARED_SETTINGS.md`, `README.md`,
   `fleet/README.md` / `CLOUDFLARE.md` as applicable).
2. Bump `version.json` + `updated` date. From root run
   `python3 scripts/sync-versions.py` then `npm --prefix fleet run build`
   **even without UI edits**: version is embedded in HTML for auto-reload.
   Verify `python3 scripts/sync-versions.py --check` and
   `node fleet/build.mjs --check`.
3. Commit + push to `main` (explicit files only; never stage local ignored
   files/credentials).
4. Watch exact-SHA GitHub Actions: `CI`, `opencode-compatibility` (wait for bot
   catalog commit when panel version changed), `Deploy Fleet Worker`/D1
   migrations. TOTP-enabled Fleet panels require signed-in dashboard panel rollout.
5. For live panel update: verify `/health`, `/api/version`, running process SHA,
   `update.log`, isolated/OpenCode/worker PID expectations. If a panel is older
   than 1.19.3 (e.g. 1.18.0) it cannot self-update automatically; it needs one
   local root bootstrap/update. See `docs/OPERATIONS.md` § Update.
6. Keep `README.md` user-facing; internal details belong under `docs/`.

### Agent Inbox tests

```bash
./venv/bin/python -m unittest tests.test_agent_inbox tests.test_agent_inbox_routes -v
node --check fleet/public/sw.js
node --check panel/static/agent_inbox_bridge.js
npm --prefix fleet test       # includes test-inbox.mjs + build freshness
```

`fleet/test-inbox.mjs` boots the Worker bundle with an in-memory D1/schema,
checks HMAC ingest/replay/gap semantics, device refresh rotation/reuse/revocation,
Web Push encryption/VAPID headers, smart dispatch, and read-vs-done state. Panel
tests cover SSE parsing, event mapping/dedup, permission/form/child mapping,
no-false-success reconciliation, stalled checks, outbox signing/retry/gap
reconciliation, pairing origin/proof, and session-specific one-click opening.

### Multi-user acceptance fixtures

Run `BROWSER_DEPS=/tmp/ac-browser node tests/multiuser.mjs` for the synthetic
O/A/B/X browser flow (separate contexts, shared S1/P, audit visibility, scoped
launch, revocation and mobile overflow). Run
`./venv/bin/python -m unittest tests.test_multiuser_migration -v` for the local
migration backup/apply/verify/resume rehearsal.
