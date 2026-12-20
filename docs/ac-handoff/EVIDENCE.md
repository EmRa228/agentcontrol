# Evidence ledger — 2026-12-20

## OpenCode

Official [Web V2](https://opencode.ai/docs/cli/web/) documents the bundled server UI, standalone serve and auth. [v2.6.6](https://github.com/anomalyco/opencode/releases/tag/v2.6.6) was latest when checked. No `packages/app` in that source tree; old patch targeted `packages/app/src/app.tsx`. **Do not try to locate a replacement source directory.** Official release archive `opencode-linux-x64-baseline.tar.gz`, 130344867 bytes, SHA256 `66c939505a2f03124afbe472501be419ab12c41458563ae09932c8bc6aa5072e` matched release metadata. This is the archive hash, not the extracted executable. Resolve fresh digests for all future targets.

Actual disposable `serve` on Linux x64 loopback with fresh secret, no live user database. `/api/info` authenticated 2.6.6, unauthenticated 401; `/openapi.json` returned 175 paths, 48 containing "session". `/`, `/?directory=…`, `/oc/` all returned HTTP 200, HTML 15094 bytes. **HTTP 200 is insufficient.**

Playwright with auth on local requests only, SW disabled, blocked other origins. Last run, prefix case first:

| Browser path | JS responses | editor | project name seen | HTTP failures |
|---|---:|---:|---:|---:|
| `/oc/?directory=…`, strip `/oc` from requests before upstream, reject escapes |35|1|yes|0|
| `/?directory=…` |35|1|yes|0|
| `/oc/` forwarded literally, no strip |0|0|no|0|

Earlier run with reversed order also showed project name under simulated prefix; rendering order affects request counts. This is a promising **routing feasibility test**, not certification of correct active working directory, isolation, draft persistence, WebSocket, background updates, or a real panel deployment. Shared browser storage in this probe is not an account-isolation test. Run full Flask E2E with two unrelated directories and separate accounts. No confirmation of ARM64 yet.

Run from the repository root on a disposable Linux test host. Keep the verified official executable and Playwright + @sparticuz/chromium dependencies outside the repo:

```sh
BROWSER_DEPS=/tmp/opencode/ac-browser python3 docs/ac-handoff/probe.py /absolute/path/to/verified/opencode
python3 docs/ac-handoff/budget.py
python3 docs/ac-handoff/budget.py --panels 30 --visible 10 --leaders 5 --other 8000
```

The probe starts only its own process on a random local port. Browser interception emulates prefix removal, not real Flask. Review counters; exit code alone does not assert compatibility. No archive, key or data is shipped.

## Fleet baseline

`npm test` (fleet) 34/34; isolated `tests.test_scoped_launch tests.test_opencode_panel tests.test_agent_inbox_routes tests.test_multiuser_migration` 29/29; `tests/loopback.mjs` passed authenticated project, reload, assets, SSE, terminal WS against its fixture. The pre-existing `tests/multiuser.mjs` mocks authorization. These tests are regression baselines only.

Chromium virtual time using `tests/browser.mjs` fixture, 120 s including startup: 8 version requests, 7 Fleet presence, 3 task lists, 2 changes, 3 server samples, 2 registry lists; startup effects included. Prior layout measurements using same UI with simulated servers: 1440×900 table starts at y759, 1366×768 and 1280×800 y826; 390×844 table 793px in 328px at y1929, 360×800 793px in 298px at y1974. Not production analytics.

GitHub [deploy](https://github.com/EmRa228/agentcontrol/actions/runs/50488434625) was green but optional steps can exit 0 on missing D1 ID. No evidence of live D1, token scope, plan or traffic. [Compatibility workflow](https://github.com/EmRa228/agentcontrol/actions/runs/50474919479) failed on both runner architectures in stage step; exact private logs not reviewed. GitHub main + raw version resolved from test host, not proof Worker has access.

## Primary documentation consulted — recheck on implementation day

- [Workers limits](https://developers.cloudflare.com/workers/platform/limits/), [billing incl. KV and WebSockets](https://developers.cloudflare.com/workers/platform/pricing/), [KV limits](https://developers.cloudflare.com/kv/platform/limits/)
- [D1 pricing and meta](https://developers.cloudflare.com/d1/platform/pricing/), [D1 limits](https://developers.cloudflare.com/d1/platform/limits/), [create database permissions](https://developers.cloudflare.com/api/resources/d1/subresources/database/methods/create/)
- [Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/), [static assets](https://developers.cloudflare.com/workers/static-assets/billing-and-limitations/)
- Direct HTTPS worked during this review. No bridge was required.
