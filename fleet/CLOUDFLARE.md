# Fleet on Cloudflare — limits and design rules

Fleet runs on **Cloudflare Workers** with **Workers KV**. Every feature must respect platform limits, especially on the **free tier**, or the dashboard will start returning **429** errors and break for all users.

**Official references (check for current numbers):**

- [Workers KV limits](https://developers.cloudflare.com/kv/platform/limits/)
- [Workers limits](https://developers.cloudflare.com/workers/platform/limits/)
- [Workers known issues (fetch to IP)](https://developers.cloudflare.com/workers/platform/known-issues/#fetch-to-ip-addresses)

---

## Free tier limits (typical — verify in dashboard)

| Resource | Free tier (daily) | What counts |
|----------|-------------------|-------------|
| **KV reads** | 100,000 | Every `KV.get()` |
| **KV writes** | 1,000 | Every `KV.put()`, `KV.delete()`, list |
| **Worker requests** | 100,000 | Every HTTP request to the Worker |
| **CPU time** | 10 ms per request (free) | Per invocation |

Paid Workers ($5/mo minimum) raises KV to **10M reads** and **1M writes** per month — still worth designing efficiently.

---

## Why this matters for Fleet

Earlier Fleet builds (before the cached/rotating design) let a **single open browser tab**
cause:

- Poll every **25s**
- Refresh **every registered server** on each poll
- **KV write** on every server refresh and on every `/api/fleet/cache` read

With 7 servers that is roughly **8 KV writes × ~3,500 polls/day ≈ 28,000 writes/day** — far above the **1,000/day** free write cap.

Symptom: Cloudflare email *"KV operations are nearing the daily cap"* and `429` from KV.

---

## Current design (cached + rotating)

### Polling model (browser)

```
First load / empty state
  → GET /api/fleet/cache     (KV read only — no write)

Every 60s while tab visible
  → GET /api/fleet/server/:id   (rotate one server; persist=0 → no KV write)
  → UI merges returned snapshot in memory + localStorage

Tab hidden (document.visibilitychange)
  → polling stops; indicator shows "○ paused"

User clicks Refresh
  → GET /api/fleet/snapshot  (all servers; one KV write to fleet_snapshot_cache)

Every 10th poll (~10 min)
  → GET /api/servers         (detect newly added servers; persist=1 only for missing)
```

Constants in `fleet/public/index.html`: `POLL_MS = 60000`, `REGISTRY_POLL_EVERY = 10`.

### KV keys

| Key | Purpose | Write when |
|-----|---------|------------|
| `servers` | Registered servers (name, url, credential/session token or legacy password, paused) | Add / delete / pause / reauth / touch |
| `fleet_snapshot_cache` | Last full fleet snapshot JSON | Full snapshot, add server, delete, pause, manual refresh |
| `recent_projects` | Cross-server “recent” touch metadata | Start / stop / touch project |
| `fleet_auth` | Dashboard password hash (PBKDF2 + salt); legacy `fleet_password` migrated/deleted | First setup / password change |
| `fleet_totp` | Dashboard TOTP secret/pending/enabled state | TOTP begin/enable/disable |
| `fleet_session:<hash>` | One HttpOnly browser session (TTL 30d) | Login / logout / revoke |
| `fleet_login:<token>` | Short-lived TOTP login step token | TOTP login start/consume |
| `fleet_lock:<ip>` | Login lockout marker (5 min) | After 10 failed logins |
| `fleet_notifications` | Alert channels/thresholds | Alerts settings |
| `fleet_health:<id>` | Hourly health samples (max 168) | Cron, at most 1/hour/server |
| `fleet_health_state:<id>` | Consecutive failures / notified flag | Cron, on change only |
| `fleet_shared_settings` | Shared settings entries: metadata + AES-GCM encrypted payload (OpenCode settings + credentials) | Explicit pull/save/delete; **not** polling or push |
| `fleet_ui_html` / `fleet_ui_version` | Cached UI from GitHub | CI deploy, manual “Update fleet UI” |

### Health and job crons

`*/5 * * * *` fetches `/api/health` per server (one KV read per server and per
visible-tab sample). State writes happen only on transitions, while failures
accumulate, or while an undelivered channel needs retry (transient failures carry
per-channel attempt/next-attempt timestamps and respect `Retry-After`; permanent
errors stop retrying, and recovery is only sent to channels that delivered the
incident alert). History is appended at
most once per hour per server. Successful channel deliveries are not repeated
when retrying a failed second channel. Do not lower the interval without
re-estimating writes.

`* * * * *` advances at most one durable D1 job (rollout or large direct-copy),
using a 4-minute lease and at most 3 concurrent targets. Jobs and per-target
states live in D1, not KV; job status polling is lightweight and separate from
the 5-minute health cron.

### Optional D1 registry and KV cost per N servers

KV-only mode touches one `servers` value (legacy full list) on add/auth/pause/
delete/touch; with N servers a list rewrite is O(N) serialized JSON and is not a
transactional store for concurrent touches/reauths. D1 mode replaces those writes
with row revisions and small SQL updates (O(1) per changed server, plus one
snapshot KV write on explicit persist). KV still stores O(1) snapshot/auth keys
regardless of N. Estimate: a 30-server dashboard polling one server/minute
reads only snapshot + 1 server (~2 KV reads/min/tab), while writes happen only on
changes/manual refresh; 3 tabs share a 55–60 s local sample lock and hidden tabs
do no polling. D1 is paid-plan or included quota dependent — verify current
Cloudflare D1 row read/write pricing before enabling; if D1 is absent keep the
default `kv` registry rather than provisioning an empty binding.

Operator D1 rollout (run only with writes frozen):

```bash
cd fleet
npx wrangler d1 execute agentcontrol-fleet --file migrations/0001_registry.sql --remote
# apply all idempotent registry migrations (rollout constraint + multi-user tables)
npx wrangler d1 execute agentcontrol-fleet --file migrations/0002_rollout_guard.sql --remote
npx wrangler d1 execute agentcontrol-fleet --file migrations/0003_multiuser.sql --remote
# set REGISTRY=freeze and REGISTRY_OPERATION=verify, trigger cron, inspect count/IDs/decryptability
# set REGISTRY_OPERATION=apply and REGISTRY_OPERATION_ID=<unique-id>, trigger cron; verify, then set REGISTRY=d1
# rollback after new writes: freeze, REGISTRY_OPERATION=export-verify then
# REGISTRY_OPERATION=export-apply (use a unique REGISTRY_OPERATION_ID), then set REGISTRY=kv
# apply/export-apply require a unique operation ID; repeat cron ticks with the same
# ID are skipped, and unknown operation values fail closed without changing storage.
```

`REGISTRY=d1` requires both the `DB` binding and applied migrations; `INBOX_STORE`
is a separate Durable Object and is not the registry database. For CI/deploy,
set the secret `CLOUDFLARE_D1_DATABASE_ID` (optional `CLOUDFLARE_D1_DATABASE_NAME`,
default `agentcontrol-fleet`); `scripts/configure-d1.mjs` injects the binding in
the deployment workspace without committing the ID, and the deploy workflow
applies all idempotent SQL files (0001–0003). Multi-user additionally requires
`MULTIUSER=1` and is denied closed without the registry schema; Inbox additive
columns are applied idempotently (`0002_multiuser.sql` or Worker schema check).
Never point `REGISTRY=d1` at a missing/empty
database or replace the key without the rotation steps in `docs/OPERATIONS.md`. The migration backups are encrypted
and preserve existing ciphertext; key rotation updates `key_version` after a
verified read. `fleet_shared_settings` is legacy-only and safely left untouched.

### API endpoints and KV impact

| Endpoint | KV reads (typical) | KV writes |
|----------|-------------------|-----------|
| `GET /api/fleet/cache` | snapshot + servers + recent | **none** |
| `GET /api/fleet/server/:id` | servers + snapshot + recent | only if `?persist=1` |
| `GET /api/fleet/snapshot` | servers + recent + N× proxy | **1** (full cache) |
| `POST /api/servers` | servers | servers + snapshot (persist) |
| `DELETE /api/servers/:id` | servers + snapshot | servers + snapshot |
| `POST /api/servers/:id/pause` | servers + snapshot | servers + optional snapshot |
| `POST /api/fleet/.../start\|stop` | servers + recent | recent (+ touch server list) |
| `POST /api/fleet/update-all` | servers + D1 job rows | D1 only; **no KV secret data** |
| `GET/DELETE /api/fleet/jobs[/:id]` | D1 job rows | cancel only queued target rows |
| `GET /api/fleet/settings/preview?server=:id` | servers + proxies source panel `/api/settings/sync` | **none** |
| `GET /api/fleet/rollout/readiness` | servers + read-only `/api/update/status?runtime=1` + `/api/health` probes | **none** |
| `POST /api/fleet/settings/preflight` | servers + live target `/api/settings/sync?capabilities=1` checks (≤3 concurrent) | **none** |
| `POST /api/fleet/settings/transfer` | servers + pulls source panel + checks capabilities and pushes explicit targets | **none** (no saved entry) |
| `POST /api/fleet/settings/pull` | servers + source panel | **1** (`fleet_shared_settings`) |
| `POST /api/fleet/settings/push` | servers + 1 shared entry read | **none** |
| `GET/POST/DELETE /api/fleet/settings` | deprecated legacy entry API: 1 store read (+ servers for save) | POST/DELETE legacy KV write; UI does not call it |
| `D1 mode servers/activity` | D1 row reads/writes (N servers minor) | no full-list KV rewrite per touch; KV snapshot still O(1) |

---

## Design rules for contributors

**Do:**

- Prefer **read-only** cache endpoints for routine UI updates.
- **Rotate** expensive work (one server per poll), not all servers every tick.
- **Pause polling** when the browser tab is hidden.
- **Persist KV snapshot** only on user actions or explicit full refresh.
- Use **hostname** URLs for servers (grey-cloud DNS A record), never raw IPs ([error 1003](https://developers.cloudflare.com/workers/platform/known-issues/#fetch-to-ip-addresses)).
- Normalize activity timestamps: panel sends **Unix seconds**, Fleet KV uses **milliseconds** — always use `activityTs()` before sort/compare.
- Keep `localStorage` snapshot cache on the client to avoid redundant `/api/fleet/cache` calls after first load.
- Keep Shared settings operations explicit user actions; never write `fleet_shared_settings` on polling/modal open. Preview and direct transfer should stay read-only in KV; only pull/manual save/delete write.
- Never expose credential secret values in public summaries/previews; store payloads encrypted via `protectSecret` (AES-GCM when `FLEET_ENC_KEY` is set).

**Don't:**

- Call `KV.put()` on every `/api/fleet/cache` request.
- Refresh all servers on a fixed short interval in the background.
- Add per-request writes for `touchServer`, modal open, or hover.
- Store large blobs in KV beyond the UI HTML (snapshot JSON can grow with many servers — consider trimming `history` in cache if needed) or store unencrypted Shared settings payloads.
- Assume users have only one tab open — each tab polls independently.

**Before shipping a Fleet change, estimate:**

```
writes_per_day ≈ tabs_open × polls_per_day × writes_per_poll
                 + user_actions × writes_per_action
```

Target routine polling at **~0 writes/hour/tab**.

---

## Workers (non-KV) constraints

| Constraint | Fleet impact |
|------------|--------------|
| No `fetch()` to raw IP | Server URL should be `https://hostname:30228` (plain HTTP redirects) |
| Request timeout | `proxyAgent` uses 45s timeout to panels |
| No long-lived connections (legacy fleet state) | Fleet status still polls; Agent Inbox may use an authenticated hibernatable WebSocket invalidation channel (the Durable Object store remains authoritative) |
| Subrequest limits | Avoid fan-out of dozens of parallel panel calls per user request |

---

## Operations

### Hitting the KV cap

1. Limit open Fleet tabs.
2. Wait for UTC midnight reset (Cloudflare emails include reset time).
3. Deploy the latest Fleet worker if it still uses the old all-servers polling.
4. Upgrade to Workers Paid if you genuinely need higher volume.

### Monitoring

Cloudflare Dashboard → **Workers & Pages** → your worker → **Metrics**  
Also watch KV namespace usage under **Workers KV**.

### CI and KV

GitHub Actions (`fleet-deploy.yml`) writes `fleet_ui_html` and `fleet_ui_version` on each fleet deploy — **2 writes per deploy**, not per user poll.

---

## Related docs

- [fleet/README.md](README.md) — install and user guide
- [docs/SHARED_SETTINGS.md](../docs/SHARED_SETTINGS.md) — Shared settings credentials contract and safety rules
- [AGENTS.md](../AGENTS.md) — agent context and repo map

## Agent Inbox D1 + Durable Object notes

Agent Inbox defaults to a SQLite-backed Durable Object (`INBOX_STORE`) plus the
alarm/WebSocket Durable Object (`INBOX_SCHEDULER`). It is intentionally **not**
stored in KV: per-event rows, presence heartbeats, WebSocket invalidations and
delivery attempts would blow the free KV write cap. An independent optional D1
binding (`INBOX_DB`) is still supported; if present, apply
`npx wrangler d1 migrations apply INBOX_DB --remote`. Treat Durable Object
duration/storage and optional D1 rows as separate Cloudflare quotas. The
`scheduler` only coordinates alarms and authenticated WebSocket invalidations;
the store is the durable queue (`deliveries`), so alarm loss falls back to the
existing 1-minute cron. `dispatchDue` leases, retries with backoff/Retry-After,
dead-letters permanent failures, and keeps bounded retention buckets.
`INBOX_STORE` (or `INBOX_DB`) must be bound and `FLEET_ENC_KEY` must be set for
source pairing/push subscription storage; missing VAPID keys disable Push
cleanly without breaking the rest of Fleet.


## Current polling and quota guards

Cloudflare Free quotas are shared daily caps; treat normal forecast as a small
fraction of each meter and measure the account counters before enabling D1/DO on
a new account. Implemented guards:

- Visible Fleet UI samples one server every 60 seconds and runs a full snapshot
  only on explicit Refresh; hidden tabs pause polling. Inbox `presence` is sent
  on visibility/focus transitions, not on an idle timer. Inbox reconciles every
  10 minutes with a healthy WebSocket (3-minute fallback); Fleet UI version
  checks run at most every 5 minutes while visible, and panel update checks every
  30 minutes/6 hours by configuration.
- Hourly health samples are stored in the per-server state value (one KV put
  instead of separate history keys); legacy history keys remain readable and are
  not rewritten on new samples.
- D1 mode uses row revisions and leased jobs instead of rewriting the full KV
  server list on every touch; KV still stores UI/snapshot/alerts. Inbox state is
  in Durable Objects (or optional `INBOX_DB`) and is never treated as KV data.
- Deploy workflow resolves an existing D1 or creates the named database only
  when the existing token has D1 permission; missing permission keeps the
  current mode and a deploy with `REGISTRY=d1` but no resolvable binding fails
  closed instead of reverting to KV. The deploy applies idempotent registry
  migrations `0001`–`0003` when a binding is resolvable.
- `fleet-d1.yml` is manual: `provision` creates/applies schema; `activate` runs
  freeze/verify/apply under the existing cron lock, verifies copied row counts,
  switches `REGISTRY=d1`, and persists only the non-secret mode in
  `wrangler.jsonc`. Keep a measured 24-hour account-counter sample and staging
  D1/DO row-count check before enabling D1 on a new account.
