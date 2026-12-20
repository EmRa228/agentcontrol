# 06 — Release gate

Start with `git status -sb`; preserve pre-existing changes including script modes, local patches and `docs/fleet-execution/`. No live state for local tests. Follow latest `AGENTS.md`. Each card gets focused regression tests and negative cases, not just snapshots. Final shared changes need broad coverage. No unverified pushes: `fleet/**` may auto-deploy. Review workflow triggers, add checks before deploy, separate CI-only changes if necessary. Do not roll panels merely because a version file changed.

## Must prove

| Gate | Evidence required |
|---|---|
| Cost | Before/after per resource and assumptions; accelerated 24h counts, CPU/rows staging sample, quota-mode transitions, no requests hidden, rate-limit backoff, account headroom. Schedule follow-up observation if 24h real data unavailable, mark pending. |
| D1 | Missing/insufficient permission, duplicate provision, interrupted migration, encrypted restore, count/metadata/access parity, paused records, safe rollback after write, live mode and `DB` after next deploy. Zero secrets in public artifacts. |
| Panel | Global blockers vs target readiness, missing protocol, no isolation, stale SHA, empty selection, timeout and reconcile, canary stop, verified instance + SHA, concurrent same-target rejection. |
| Official web | Clean x64 + ARM64 actual binaries, no web tree, real authenticated Flask proxy behind `/oc/`, no root leaks, fresh context and deep reload, project A then B active directory, exact link, API, SSE reconnect, terminal WS, static assets, stale SW, mobile composer, saved unsent draft survives, settings and history retained. No real provider calls. |
| Isolation | Authenticated real Worker + local D1/DO and Flask test host. O/A/B/X: same and different grants, disabled login, owner does not read member Inbox, no cross-user lists, search, URLs, actions, events, push, cache or WS. Remove grant/revoke active A: stale tab, token, old session and stream denied; B unaffected. Single-user still works. |
| Delivery | Immediate push; delayed Telegram/ntfy once only, cancelled by same owner/task relevant action, never by unrelated/idle presence. Offline outbox and cron/alarm race. |
| Schedule | Fake clock around Tehran 02:00, UTC date rollover, DST, browser closed, reboot/cron duplicate, withdrawn release, changed user access, no auto-switch unapproved, busy session, terminal, fresh work at last instant, unknown idle, disk full, hash mismatch, broken web, schema change, crash after switch, successful rollback and manual recovery. |
| UI | Run card 05 viewport matrix + synthetic before/after images, controls including Continue/Cancel, pending jobs, search beyond five, no stale users. |

## Commands (adapt paths to actual host)

```bash
git status -sb
PANEL_DISABLE_BACKGROUND=1 STATE_DIR="$(mktemp -d)" ./venv/bin/python -m unittest discover -s tests
bash tests/test_install_wizard_network.sh
```

For user-visible release update `version.json` version/date first, then:

```bash
python3 scripts/sync-versions.py
npm --prefix fleet run build
npm --prefix fleet test
```

From `fleet/` with pinned Node/deps:

```bash
npx tsc --noEmit
npx wrangler deploy --dry-run --outdir "$(mktemp -d)"
```

From root with test dependencies isolated:

```bash
export BROWSER_DEPS=/tmp/opencode/ac-browser
node tests/browser.mjs
node tests/multiuser.mjs
PYTHON="$PWD/venv/bin/python" timeout 55 node tests/loopback.mjs
git diff --check
git status -sb
```

Run newly added tests as well, actionlint and actual workflow preflight; validate generated files and docs. Stage explicit files only, inspect staged diff, check no secret values/local config. Keep repo versions aligned. Include migration/rollback, quota model and incident guide in `docs/OPERATIONS.md`, `fleet/CLOUDFLARE.md`, relevant API/development docs. Verify exact full SHA via remote, Actions job steps and sanitized live runtime, not just `success`. Mark skipped, unverified, awaiting consent and blocked separately. Deliver Persian summary with links and measurements. Never assert a safe canary based solely on mocked responses.
