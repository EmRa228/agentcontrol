# Development

Python panel + static UI; Fleet is TypeScript on Cloudflare Workers. No bundler for
the panel — `templates/index.html` holds markup + inline CSS and `static/panel.js`
is an external ES module (CSP-safe, no inline JS).

## Local panel

```bash
cd /opt/agentcontrol
python3 -m venv venv && ./venv/bin/pip install -r requirements.txt
PORT=18080 INTERNAL_PORT=0 BIND_HOST=127.0.0.1 \
STATE_DIR=/tmp/agentcontrol ./venv/bin/python app.py
```

- `ensure_host_panel()` refuses to start inside Docker. Tests mock that.
- Without `/etc/agentcontrol/config.yaml`, `config.example.yaml` is read (defaults).
- Use a throwaway `STATE_DIR` so you do not touch real sessions/workers.
- `PORT` forces the public port; `INTERNAL_PORT=0` makes Flask serve it directly.
- The panel is a Werkzeug dev server (`app.run`) even in production; do not add
  blocking calls to request handlers. WebSocket routes rely on Werkzeug 3.1 +
  `simple-websocket`.

## Tests

```bash
export PANEL_DISABLE_BACKGROUND=1 STATE_DIR="$(mktemp -d)"
./venv/bin/python -m unittest discover -s tests          # full suite
./venv/bin/python -m unittest tests.test_settings_sync -v
./venv/bin/python -m unittest tests.test_panel_totp -v
./venv/bin/python -m unittest tests.test_backup_files tests.test_lifecycle -v
bash tests/test_install_wizard_network.sh
node --check static/panel.js
for file in scripts/{panel-update,update-opencode,install-opencode}.sh; do bash -n "$file" || break; done
```

Coverage: auth/API-key setup, sessions, TOTP, Argon2 passwords, scoped tokens,
login lockout, SQLite store, notifications config, TLS front redirects, Caddy
allow, host runtime guards, proxy pool/env, OpenCode panel/URL, Shared settings
sync (including OpenCode credential export/import), worker git/data/log parsing,
install-wizard defaults, and the panel web routes (headers, CSP, v1 aliases,
health, audit, OpenMetrics, OpenAPI).

**Add a test with every endpoint change.** Prefer `app.test_client()` for routes and
pure-function tests for helpers; mock subprocess/network. There is no coverage gate.

### Testing Shared settings / OpenCode credentials safely

- `tests/test_settings_sync.py` starts a fake OpenCode credential HTTP server on an
  ephemeral port and sets `app.CFG["opencode_port"]` plus
  `opencode_serve_password_file` to temp paths. It never talks to the real panel's
  OpenCode serve on 4096 or writes `/etc/agentcontrol`.
- If you add sync/credential routes or helpers, mirror that pattern (fake loopback
  server, temp files) and cover: component selection, idempotent re-apply,
  key-with-same-ID replacement, OAuth never deleted (no revoke), and activation.
- Never test against a real `opencode.db`/`auth.json`; never assert on secret values
  in Fleet preview summaries (preview must contain metadata only).
- Full contract and safety invariants: `docs/SHARED_SETTINGS.md`.

## Adding an endpoint

1. Add the route to the matching blueprint in `panel/routes/` (`auth`, `workers`,
   `opencode`, `proxy`, `settings`, `system`, `ops`). Globals are resolved live from
   `app.py` via `panel/routes/_live.py`, so helpers stay in `app.py`.
2. It is protected by `app.before_request` unless you add the **unprefixed** endpoint
   name to `open_endpoints` (justify why).
3. Validate `name` via `folder_path()` / existing helpers; never build shell strings
   from user input.
4. Return `{"error": "..."}` with a 4xx/5xx; keep payloads small for Fleet.
5. If it mutates worker state, call `reconcile_state()` and save.
6. Add a test and a row in `docs/API.md`. If it adds config/env, update
   `docs/CONFIG.md` and `config.example.yaml`. If it changes Shared settings or
   OpenCode credential flow, update `docs/SHARED_SETTINGS.md` too.
7. User-visible change → bump all version files (`scripts/sync-versions.py`) and
   update README/AGENTS/docs if the behavior is described there. Docs-only edits
   need no bump.

## UI conventions

- `templates/index.html` holds markup; `static/panel.js` is an ES module. No inline
  `<script>`/`onclick`: buttons use `data-action` (optional `data-arg`) and the
  delegated dispatcher at the end of `panel.js`.
- CSP uses a per-request nonce; inline event handlers would be blocked. Keep
  dynamic markup on `data-action`, `data-*` attributes and delegated listeners.
- Projects list re-renders on a 2 s poll. Action buttons must use delegated
  handlers — inline `onclick` on fresh markup is fragile (and blocked by CSP).
- Modals set `data-modal-closable`; polling pauses while a modal is open.
- Settings are modals; long operations show the `oc-progress` / start-step UI.
- Themes are CSS variable overrides (`data-theme` on `<html>`): dark/light/nord.
- Browser checks: saved-session reload, `/oc/` assets (JS/CSS MIME), SSE
  `/oc/global/event`, terminal WebSocket, mobile width (30228 from a phone).

## Frontend changes & template caching

- `TEMPLATES_AUTO_RELOAD` is enabled in `app.py`, and `GET /` sends
  `Cache-Control: no-store` (see `panel/routes/auth.py`). Editing
  `templates/index.html` takes effect on the next page load **without a service
  restart** — but only because of these two settings. Do not remove them: with
  Jinja's default production cache the running process kept serving the old
  `index.html` after edits (which looked like "browser cache" but a hard
  refresh did not help, because `static/panel.js` was already fresh).
- `static/panel.js` is always served fresh (versioned query `?v=<version>`); no
  restart needed. Python changes (`app.py`, `panel/*.py`) still require a
  restart — follow the restart safety rule in `AGENTS.md` (check running
  workers first).
- CSS and shared markup live in `templates/index.html`. Mind CSS rule order:
  a later class rule silently overrides an earlier one at equal specificity
  (this once capped `.modal-wide` at the plain `.modal` width). Add overrides
  as `.modal.modal-wide` or after the base rule.

## Fleet

Use Node 22 as in CI (`node:sqlite`). From the repo root:

```bash
(
cd fleet || exit 1
npm ci
npm run build               # generate public/index.html from ui/
npm test                    # build freshness + Node Worker/D1/storage/notification tests
npx tsc --noEmit
npx wrangler deploy --dry-run --outdir /tmp/fleet-dryrun-dist
# npx wrangler dev           # optional local server
)
```

The UI source lives in `fleet/ui/`; `fleet/public/index.html` is a generated
single HTML file (required for KV and CI). Run `npm run build` before committing
UI edits and verify `npm test` reports no build drift; do not edit both copies.

Browser tests use synthetic local fixtures only. Run from the repo root:

```bash
# optional local install outside the repo
npm install --prefix /tmp/ac-browser playwright @sparticuz/chromium
BROWSER_DEPS=/tmp/ac-browser node tests/browser.mjs
PYTHON=/path/to/venv/python BROWSER_DEPS=/tmp/ac-browser node tests/loopback.mjs
```

`tests/browser.mjs` covers panel/Fleet flags, reload, keyboard, failed save
rollback, settings routes, responsive themes and direct copy/retry;
`tests/loopback.mjs` starts a temporary Flask panel and Basic-auth synthetic
OpenCode peer to verify authenticated project open without a Cursor key, session
reload, `/oc/` assets, SSE and terminal WebSocket. Neither touches production.
CI installs these browser dependencies and runs both. Local backup/restore
tests skip only the real Restic repository restore when `restic` is unavailable;
that environment gap is reported as BLOCKED, not PASS.

- `wrangler.jsonc` holds the worker name and KV id; `fleet/version.json` is inlined
  at build by `wrangler` (see `src/index.ts` import).
- `fleet/src/settings.ts` owns the Shared settings store/filter/summary; `fleet/src/index.ts`
  owns HTTP routes and proxy calls. `fleet/build.mjs` expands `<!-- include:… -->`
  in `fleet/ui/index.html`, embeds the version and syntax-checks inline JS.
  `node fleet/build.mjs --check` verifies the artifact without rewriting it.
- Fleet has Node tests in `fleet/test.mjs` using `esbuild` (already a wrangler
  dependency) and Node's `node:sqlite` D1-shaped fixture. They cover credential
  preservation/conflicts/migration/rotation/rollback export, selection,
  notification independent retry, durable rollout/copy leases and Worker
  request safeguards. CI runs them plus build drift, `tsc --noEmit` and Wrangler
  dry-run. True remote D1 migration and live systemd restart tests remain
  operator drills, not claimed as local PASS.
- CI (`.github/workflows/fleet-deploy.yml`): on `fleet/**` changes deploys the
  Worker, syncs `fleet_ui_html` / `fleet_ui_version` into KV, then (if `FLEET_URL` +
  `FLEET_PASSWORD` are configured) triggers `/api/fleet/update-all` for panel
  changes. `.github/workflows/ci.yml` runs panel ruff/compileall/version check/
  unittest plus Fleet tsc/dry-run and shell syntax.
- Any polling/caching/KV change must be estimated against `fleet/CLOUDFLARE.md`.
- Manual/automated test: add a server, load cache, rotate a server, start/stop a
  project, open OpenCode, pause/resume, and in Copy OpenCode settings preview a
  source (items + credential checkboxes), copy selected items to targets, retry
  failed targets, and verify a target still logs in normally. Saved entries are
  legacy compatibility only and are no longer part of the primary UI.
- Shared settings / credential behavior: `docs/SHARED_SETTINGS.md`.

## Versioning & release

Version locations are synchronized by `scripts/sync-versions.py` from `version.json`:

- `version.json` (panel `/health`, update check)
- `fleet/version.json` and `fleet/public/version.json` (Fleet UI/update)
- `fleet/package.json` + `fleet/package-lock.json` (metadata; not read at runtime)

Push before rollout: the targeted panel updater verifies the requested commit
against `origin/main`. Docs-only changes do not require a version bump.

Release checklist:

1. Tests pass; docs updated (`AGENTS.md`, `docs/API.md`, `docs/CONFIG.md`,
   `docs/ARCHITECTURE.md`, `docs/OPERATIONS.md`, `docs/DEVELOPMENT.md`,
   `docs/SHARED_SETTINGS.md`, `README.md`, `fleet/README.md` / `CLOUDFLARE.md` as
   applicable).
2. Bump `version.json` + `updated` date. From the root run
   `python3 scripts/sync-versions.py` then `npm --prefix fleet run build`
   **even without UI edits**: the version is embedded in the HTML for auto-reload.
   Verify `python3 scripts/sync-versions.py --check` and `node fleet/build.mjs --check`.
3. Commit + push to `main`.
4. Fleet: CI deploys Worker/UI; verify `/api/version` and UI. Panels: update one
   canary, check `/health` and `update.log`, then “Update all panels”.
5. Keep `README.md` user-facing; internal details belong under `docs/`.

### Agent Inbox tests

```bash
./venv/bin/python -m unittest tests.test_agent_inbox tests.test_agent_inbox_routes -v
node --check fleet/public/sw.js
node --check panel/static/agent_inbox_bridge.js
npm --prefix fleet test       # includes test-inbox.mjs + build freshness
```

`fleet/test-inbox.mjs` boots the Worker bundle with an in-memory D1 schema,
checks HMAC ingest/replay/gap semantics, device refresh rotation/reuse/revocation,
Web Push encryption/VAPID headers, smart dispatch, and read-vs-done state.
The panel tests cover SSE parsing, event mapping/dedup, permission/form/child
mapping, no-false-success reconciliation, stalled checks, outbox signing/retry/
gap reconciliation, pairing origin/proof, and session-specific one-click opening.


### Multi-user acceptance fixtures

Run `BROWSER_DEPS=/tmp/ac-browser node tests/multiuser.mjs` for the synthetic
O/A/B/X browser flow (separate contexts, shared S1/P, audit visibility,
scoped launch, revocation and mobile overflow). Run
`./venv/bin/python -m unittest tests.test_multiuser_migration -v` for the real
local migration backup/apply/verify/resume rehearsal.
