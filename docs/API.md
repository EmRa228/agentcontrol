# API reference

Panel routes are Flask; Fleet routes are Cloudflare Worker paths in
`fleet/src/index.ts`. Keep this table in sync with `app.py` — a new endpoint without
a row and a test is incomplete.

## Panel auth

- Browser: cookie `agentcontrol_session` (server-side session).
- Automation/Fleet: scoped token in `X-AgentControl-Token` (`read` < `ops` <
  `admin`), or an opaque panel session token in `X-AgentControl-Session`
  (minted by `POST /api/auth/login` when the request carries
  `X-AgentControl-Fleet: 1`; treated like a secret, revocable via logout and
  the sessions endpoints; sliding TTL).
- **TOTP panels close password header auth:** when TOTP is enabled,
  `X-AgentControl-Auth` / Bearer with the panel password no longer authorizes
  `/api/*` — the API answers `401 {"code":"totp_required"}`. Automation must
  hold a session token (password + authenticator code login) or a scoped token.
- Every route is also available under `/api/v1/…`.
- Open routes below work without either. Everything else under `/api/` returns
  `401 {"error":"unauthorized"}`, or `403 {"error":"setup_required"}` until a panel
  password exists. First-run setup from a non-loopback address also needs
  `/etc/agentcontrol/setup-token` via `?setup=…` or `setup_token` in the body.
- `/oc/*` additionally rejects cross-origin requests (`Origin` must match `Host`).

```bash
# Create a token in Settings -> API tokens (shown once), then:
TOKEN='ac_...'
curl -s -H "X-AgentControl-Token: $TOKEN" \
  http://127.0.0.1:30328/api/folders
```

## Panel endpoints

| Method | Path | Auth | Purpose |
|---|---|---|---|
| GET | `/` | open | HTML gate / panel |
| GET | `/health` | open | `{ok, component, version}` |
| GET | `/version.json`, `/api/version` | session/header | panel version |
| GET | `/connectivity-test`, `/connectivity-test-minimal.html` | open | network diagnostics |
| POST | `/api/auth/login` | open | password + optional `totp`; sets cookie; with `X-AgentControl-Fleet: 1` returns `session_token` |
| POST | `/api/auth/logout` | open | revokes current session |
| GET | `/api/auth/status` | open | auth/api-key/TOTP readiness |
| GET | `/api/auth/sessions` | session/header | count + TTL |
| POST | `/api/auth/sessions/<session_id>/revoke` | session/header | revoke one browser session |
| POST | `/api/auth/sessions/revoke-all` | session/header | `{keep_current?: true}` |
| GET | `/api/setup/status` | open | first-run flags |
| POST | `/api/setup/password` | open until set | create panel password |
| POST | `/api/setup/api-key` | open until set | verify + store Cursor key |
| GET | `/api/models` | session/header | `agent --list-models` |
| GET | `/api/folders` | session/header | projects + worker state |
| POST | `/api/start/<name>` | session/header | start worker |
| POST | `/api/restart/<name>` | session/header | stop + start |
| POST | `/api/stop/<name>` | session/header | Stop worker and wait for confirmed exit |
| POST | `/api/hide/<name>` | session/header | stop worker if running, write `.agentcontrol-ignore` |
| POST | `/api/projects/touch/<name>` | session/header | bump recent activity |
| GET | `/api/ready/<name>` | session/header | readiness probe; 409 when Cursor disabled |
| GET | `/api/projects/<name>/details` | session/header | git branch/dirty/ahead-behind + worker details |
| GET | `/api/logs/<name>` | session/header | `?tail=&bytes=&q=` worker log tail |
| GET | `/api/logs/<name>/download` | session/header | download worker log |
| POST | `/api/unhide/<name>` | session/header | remove `.agentcontrol-ignore` |
| GET | `/api/hidden` | session/header | hidden projects |
| GET/POST | `/api/settings/flags` | admin | boolean integration flags; GET/POST return effective flags |
| GET | `/api/status` | session/header | workers + effective config |
| GET | `/api/health` | session/header | health snapshot/checks |
| GET | `/api/health/history?days=` | session/header | persisted health samples |
| GET | `/api/incidents` | session/header | open/resolved incidents |
| GET | `/api/audit`, `/api/audit/export.csv` | admin | audit trail |
| GET/POST | `/api/tokens` | admin | list/create scoped tokens |
| POST | `/api/tokens/<id>/revoke` | admin | revoke token |
| GET/POST | `/api/notifications` | admin | alert config (secrets redacted) |
| GET | `/api/notifications/history` | admin | recent notification deliveries |
| POST | `/api/notifications/test` | admin | `{channel}` test send |
| GET | `/api/agent/status`, `POST /api/agent/update` | admin | agent CLI version/update |
| GET | `/api/opencode/versions` | session/header | installed/web/running/latest, target/verified, eligible, `already_current`, reason/job, auto policy/state (`?refresh=1` refreshes upstream metadata) |
| POST | `/api/opencode/update` | admin | prepare/apply a newer compatible official release resolved from GitHub; no catalog |
| GET/POST | `/api/opencode/auto-update` | session/read; admin write | automatic official update policy `{enabled,interval,allow_major}` and last/next check state |
| GET/POST | `/api/opencode/schedule` | session/header | idle-safe standalone update schedule (`{version,due_at}` or `{cancel:true}`); monitor triggers existing release service |
| POST | `/api/opencode/restart` | admin | restart only shared OpenCode serve under exclusive lock |
| GET | `/api/openapi.json` | open | route list/schema |
| GET | `/api/public/status`, `/status` | open | read-only status page |
| GET | `/metrics` | token or loopback | Prometheus text (public if `metrics_public`) |
| GET | `/api/system` | session/header | CPU/RAM/disk/network snapshot |
| GET | `/api/system/history` | session/header | in-memory metrics points |
| GET | `/api/settings` | session/header | panel settings |
| POST | `/api/settings/flags` | session/header | toggle `cursor_enabled` / `opencode_enabled` |
| GET/POST | `/api/settings/bridge` | session/header | Cursor edge bridge |
| POST | `/api/settings/bridge/test` | session/header | test Cursor connectivity |
| POST | `/api/settings/model` | session/header | default model |
| GET | `/api/xray/client`, `/api/xray/status` | session/header | xray settings/status |
| POST | `/api/xray/client`, `/toggle`, `/import`, `/parse`, `/test` | session/header | manage xray proxy |
| GET/POST | `/api/proxy/pool` | session/header | pool settings |
| POST | `/api/proxy/pool/{subscription,link,refresh,test,ensure,select}` | session/header | pool actions |
| GET/POST | `/api/settings/opencode` | session/header | provider keys, default model, remote URL |
| POST | `/api/settings/opencode/remote/refresh` | session/header | refresh console URL |
| GET/POST | `/api/settings/opencode/network` | session/header | OpenCode network mode (`direct`/`bridge`/`xray`) |
| POST | `/api/settings/opencode/network/test` | session/header | test OpenCode network routes |
| GET | `/api/opencode/status` | session/header | serve + install state |
| POST | `/api/opencode/ensure` | session/header | start serve |
| GET/POST | `/api/opencode/install` | session/header | async official release install |
| GET | `/api/opencode/versions` | session/header | installed/web/running/latest, target/verified, eligible, `already_current`, reason/job, auto policy/state; `?refresh=1` refreshes upstream metadata |
| POST | `/api/opencode/update` | admin | prepare/apply a newer compatible official release resolved from GitHub; no catalog |
| GET/POST | `/api/opencode/auto-update` | session/read; admin write | automatic official update policy `{enabled,interval,allow_major}` and last/next check state |
| GET/POST | `/api/opencode/schedule` | session/header | idle-safe standalone update schedule (`{version,due_at}` or `{cancel:true}`); monitor triggers existing release service |
| POST | `/api/opencode/restart` | admin | restart only the isolated OpenCode service under the shared lock |
| POST | `/api/opencode/open/<name>` | session/header | ensure serve + launch path |
| GET | `/api/settings/totp` | session/header | TOTP state/status |
| POST | `/api/settings/totp/{begin,enable,rotate,disable}` | session/header | TOTP lifecycle (enable/disable/rotate revoke sessions) |
| GET | `/api/settings/sync` | admin | full OpenCode settings + credentials blob; `?capabilities=1` returns `{version,enabled}` without secrets |
| POST | `/api/settings/sync` | admin | apply selected OpenCode settings/credentials (`applied`/`errors`); optional `request_id` (32 hex) makes retries idempotent and skips already-applied components/restart; same ID with different payload returns 409 |
| GET/POST | `/api/opencode/model-store` | session/header | model favorites/recent store (browser merge) |
| GET | `/api/backup` | session/header | backup config (secrets masked), status, timer, found DBs |
| GET | `/api/backup/history` | session/header | last backup runs from panel.db |
| POST | `/api/backup/run` | ops | `{kind: daily\|maintain\|verify}` — background run; returns 409 when the backup flock is held |
| POST | `/api/backup/settings` | admin | save backup config, rewrite timer drop-ins |
| POST | `/api/backup/test-alert` | admin | force a `backup` event through channels |
| GET | `/api/update/check` | session/header | compare with GitHub version |
| GET | `/api/update/status` | session/header | local/remote/log; `?runtime=1` returns process SHA, instance ID, version and durable job (internal updater check additionally requires the 0600 token header, loopback, `internal=1`, matching `job_id` and live `updater_pid`) |
| POST | `/api/update/apply` | admin | empty body = UI/manual update; `{target, request_id}` = targeted Fleet rollout; updater runs outside panel cgroup and on current code bootstraps isolation automatically (`AC_ISOLATED` fallback covers legacy updater env) |
| GET | `/api/fleet/bundle` | session/header | trimmed Fleet payload including per-server `features` |
| GET | `/api/fleet/sso?token=` | **open** (single-use) | consume launch token |
| GET | `/api/caddy/allow?domain=` | loopback only | On-Demand TLS approval |
| GET | `/oc`, `/oc/`, `/oc/<path>` | session + same-origin | OpenCode SPA/API/SSE |
| WS | `/oc/pty/<id>/connect` | session + same-origin | terminal |
| WS | `/oc/api/pty/<id>/connect` | session + same-origin | terminal |
| WS | `/oc/api/experimental/persistent-pty/<id>/connect` | session + same-origin | terminal |

Notes:

- `<name>` is a direct child folder name; `/` and `.`/`..` are rejected.
- Errors are `{"error": "message"}` with 4xx/5xx; OpenCode install uses
  `409 {"status":"install_required"}` only when the managed binary/web pair is
  missing. A different installed version is not force-downgraded. Official
  OpenCode releases are resolved dynamically from GitHub (`opencode-upstream.json`
  cache) and validated locally by digest/revision/smoke before activation; there
  is no pinned version or compatibility catalog.
- `GET /api/opencode/versions` returns `already_current: true` + `reason_code:
  "already_current"` for an installed current release (UI **Already current**),
  distinct from `update_unavailable`/`preflight_required`. `policy`/`auto` expose automatic update settings and
  monitor state; `POST /api/opencode/auto-update` persists the policy.
- Automatic official updates default to enabled (6-hour checks, stable releases,
  major versions allowed) and wait for idle sessions; failures roll back when
  safe and retry after the interval. The monitor ticks `releases.auto_tick()`;
  manual schedule entries still take precedence.
- `/api/fleet/sso` consumes a one-time launch token (60 s runtime TTL) and signs
  the browser in; with TOTP enabled it redirects to `/` unless
  `opencode_sso_with_totp` is true (default). Scoped multi-user entries use the
  separate `/api/fleet/scoped-launch/*` endpoints and `ac_scoped` cookie.
- Panel `/api/update/apply` with empty body is allowed on current non-isolated
  code; the updater bootstraps isolation. Panels older than 1.19.3 (v1.18.0)
  reject the request before the updater runs; Fleet's owner-only
  `POST /api/fleet/:id/legacy-bootstrap` opens the legacy admin terminal and runs
  the fixed detached installer command, so no manual SSH command is required.
- `/oc/` public static GET/HEAD assets negotiate `br`/`gzip` with loopback
  OpenCode and use private immutable caching only when `?v=` matches the current
  build token; API/SSE/HTML/SSO/errors remain `no-store`. Fresh OpenCode HTML
  loads an external same-origin theme script that defaults to light only when no
  user scheme is stored.

## Shared settings sync contract (OpenCode only)

Panel `GET/POST /api/settings/sync` (admin) exchange a version-2 payload:

```json
{
  "version": 2,
  "opencode_secrets": {"anthropic_api_key": "…", "default_model": "…"},
  "opencode_json": {"$schema": "https://opencode.ai/config.json"},
  "model_store": {"favorite": []},
  "opencode_credentials": [
    {"id": "cred_…", "integrationID": "openrouter", "label": "OpenRouter", "active": true, "value": {"type": "key", "key": "sk-or-…"}}
  ]
}
```

- `opencode_credentials` is read/written through the target's loopback OpenCode
  `/api/credential` API (V2 credentials live in `opencode.db`, not `auth.json`).
- `GET` includes `opencode_credentials_error` (and an empty list) if the local
  OpenCode serve/credential API is unavailable.
- `POST` applies only non-empty components present in the body. It returns
  `{"ok": bool, "applied": [...], "errors": [...]}` and HTTP 200 (all good),
  207 (partial), or 400 (nothing applied). Supported `applied` names:
  `opencode_secrets`, `opencode_json`, `model_store`, `opencode_credentials`,
  `restart_serve`.
- Applying credentials is merge-safe: identical entries are reused, key
  credentials with the same ID are deleted+recreated, OAuth credentials are never
  deleted (removal can revoke shared refresh tokens; a new connection is added and
  activated if the source was active). Panel login/TOTP/sessions/tokens/config are
  never part of this payload.
- Fleet selection (`items` in preview/pull/push/transfer):
  `{"components": ["opencode_secrets", "opencode_json", "model_store", "opencode_credentials"], "credential_ids": ["cred_…"]}`.
  Direct transfer requires an explicit non-empty `components` list and, when
  `opencode_credentials` is selected, explicit unique `credential_ids`. Missing
  or malformed selection is rejected; it is never treated as select-all.
  Legacy saved-entry pull/push APIs keep their compatibility behavior but are
  deprecated and are no longer exposed by the Fleet UI.
- Fleet `preview` returns public metadata only: component names, secret field
  names, and credential `{id, integrationID, label, active, type, methodID}` — no
  secret values. Full behavior and troubleshooting: `docs/SHARED_SETTINGS.md`.
- `GET /api/settings/sync?capabilities=1` is admin-only and returns only
  `{"version":2,"enabled":bool}` (no settings or credentials).
- Fleet snapshot endpoints normalize health into safe reason codes/severity and
  `updateAvailable`; disabled/unconfigured backups and integrations are
  informational, unknown/missing checks are `unknown`. Fleet rollout eligibility
  is evaluated separately from global `classify` and blocks unknown/stale,
  critical, auth/offline, unsafe disk, backup failure and unclassified findings
  by default; post-update comparison rejects new regressions.
- Fleet `POST /api/fleet/settings/preflight` accepts exactly
  `{"source":"<registry-id>","servers":["<registry-id>"]}`. It resolves registry
  IDs, rejects self/duplicates/unknown IDs/extra fields/more than 40 targets,
  checks at most three targets concurrently, and returns
  `{"ok":bool,"results":[{"id","ok","step","code","status?","retryable","version?","enabled?"}]}`.
  Codes: `ok`, `paused`, `offline`, `auth_required` (401),
  `insufficient_role` (403), `unsupported` (404), `disabled` (409),
  `maintenance` (503 `code:maintenance`), `unavailable` (other 5xx/503),
  `throttled` (429), `timeout`, `invalid_response`, `unsupported_version`,
  `integration_disabled` (200 `enabled:false`). The raw upstream response is
  never forwarded. The same check runs immediately before each direct or queued
  settings write.
- Fleet `POST /api/fleet/settings/transfer` results add `step`, `code` and
  `retryable` to the legacy per-target fields; `partial` means only some requested
  fields were applied, `applied` requires HTTP 200 with all requested components
  covered by `applied`, and ambiguous POST timeouts/network failures are
  `unknown_outcome` (`retryable:false`, never auto-retried).

## Fleet endpoints (Worker)

Auth: HttpOnly `fleet_session` cookie after `POST /api/login`, or
`X-Fleet-Password` for CI/automation **only while Fleet TOTP is disabled**.
Passwords are stored as PBKDF2 hashes; server credentials and shared settings are
AES-GCM encrypted when `FLEET_ENC_KEY` is set. `GET` responses never include
passwords or credential secret values.

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/version` | open; active Fleet UI version (KV/bundled) |
| GET | `/api/update/check` | open; compare local vs GitHub |
| POST | `/api/login` | open; `{password, totp?}` or TOTP step `{login_token, totp}` → session cookie |
| POST | `/api/login/totp` | complete TOTP login with `{login_token, totp}` |
| POST | `/api/logout` | open; clears the session cookie |
| GET | `/api/setup/status` | open; first-run flag |
| POST | `/api/setup` | open until configured; create fleet password |
| GET | `/api/auth/status` | fleet session; TOTP enabled/pending state |
| POST | `/api/auth/password` | fleet session; change password (`current_password`, `new_password`, `totp` if enabled) |
| GET | `/api/auth/totp/status` | fleet session; authenticator state |
| POST | `/api/auth/totp/{begin,enable,disable}` | fleet session; dashboard TOTP lifecycle |
| POST | `/api/update/apply` | fleet session; fetch and activate new UI from GitHub into KV |
| GET/POST | `/api/servers` | list / add server (signs in to panel; stores session token or legacy token/password) |
| POST | `/api/servers/:id/auth` | re-authenticate server with panel password + TOTP |
| DELETE | `/api/servers/:id` | remove server + drop snapshot |
| POST | `/api/servers/:id/pause` | toggle paused (skipped by polling/rollouts) |
| POST | `/api/servers/touch` | bump `lastAccessedAt` |
| GET | `/api/fleet/snapshot` | refresh all + persist cache |
| GET | `/api/fleet/cache` | cached snapshot, no writes |
| GET | `/api/fleet/server/:id?persist=1` | refresh one server |
| POST | `/api/fleet/update-all` | durable D1 rollout job (canary, max 3 concurrent, verification); requires `request_id` |
| POST | `/api/fleet/proxy/push` | push proxy settings only to explicit selected server IDs |
| POST | `/api/fleet/:sid/{start,restart,stop,touch}/:project` | project actions |
| GET | `/api/fleet/:sid/ready/:project` | readiness |
| POST | `/api/fleet/:sid/legacy-bootstrap` | owner-only repair/upgrade for pre-1.19.3 panels via fixed admin-terminal installer command |
| GET/POST | `/api/fleet/:sid/opencode-install` | install OpenCode |
| POST | `/api/fleet/:sid/opencode/:project` | open OpenCode (returns `fleet_opencode_url`) |
| GET/POST | `/api/notifications` | Fleet alert config (webhook/telegram, threshold); history/test endpoints below |
| POST | `/api/notifications/test` | send a test alert |
| GET | `/api/fleet/health/:id` | hourly health history samples |
| GET/POST | `/api/fleet/config` | Fleet-level Cursor integration switch (default off) and config; changing does not kill workers |
| GET/POST | `/api/fleet/opencode/readiness` | read-only OpenCode eligibility snapshot / per-server versions plus auto-update policy status |
| GET/POST/DELETE | `/api/fleet/opencode/schedule` | list/enqueue durable sequential OpenCode canary plan; DELETE returns guidance to cancel via job ID (cancel queued targets via jobs endpoint) |
| POST | `/api/fleet/:sid/opencode/update` | proxy OpenCode prepare/apply for one server (admin/role-gated, paused rejected) |
| GET/POST | `/api/fleet/:sid/opencode/auto-update` | proxy automatic official OpenCode update policy settings to one server |
| GET/POST | `/api/fleet/:sid/opencode/schedule` | read/set standalone panel OpenCode schedule |
| GET | `/api/fleet/rollout/readiness` | read-only D1 migration/release/per-server rollout eligibility and reasons |
| GET/POST | `/api/fleet/settings` | deprecated legacy saved entries (kept for compatibility; not used by UI) |
| DELETE | `/api/fleet/settings/:key` | delete a shared entry |
| GET | `/api/fleet/settings/preview?server=:id` | metadata of transferable OpenCode items/credentials (no secrets) |
| POST | `/api/fleet/settings/preflight` | live typed capability check for `{source,servers}` targets; max 40, three concurrent, no raw upstream body |
| POST | `/api/fleet/settings/transfer` | direct copy to explicit targets; optional `request_id` (32 hex) is forwarded to targets for idempotent retry; max 3 inline, larger selection requires encrypted D1 job and returns 202; per-target `step`/`code`/`retryable` classify status |
| POST | `/api/fleet/settings/pull` | deprecated legacy encrypted KV entry (never auto-deleted) |
| POST | `/api/fleet/settings/push` | deprecated legacy saved-entry push |
| GET | `/api/fleet/jobs` | recent durable job summaries |
| GET/DELETE | `/api/fleet/jobs/:id` | job and target states / cancel only queued targets (never cancels active/completed) |
| GET | `/api/fleet/server/:id` (refresh) | single-server refresh outside long request (optional `?persist=1`) |
| POST | `/api/servers/touch` | bump server `lastAccessedAt` |
| GET/POST/DELETE | `/api/fleet/roles`, `/api/fleet/users*`, `/api/fleet/audit` | multi-user management/audit (Owner-only; details in Multi-user section) |
| GET/POST | `/api/me*`, `/api/login*`, `/api/invite*`, `/api/bootstrap`, `/api/auth/device/*` | multi-user auth/device routes (details below) |

Storage is selected via `REGISTRY` (`kv` legacy default, `d1`, `freeze`, `rotate`)
with a D1 `DB` binding; `jobs`/rollouts/copy require `d1`. Inbox defaults to
Durable Objects (`INBOX_STORE` + `INBOX_SCHEDULER`) with optional independent
`INBOX_DB`. Fleet write API calls enforce same-origin checks. Static `/`,
`/index.html`, `/version.json` come from the built single-file artifact or KV UI
cache; missing registry/key/schema fails closed.

## Error contract

- Panel: JSON `{"error": "..."}`. Fleet transparently forwards upstream status/body
  and adds `fleet_opencode_url` / `fleet_panel_url` for OpenCode launches.
- Panel routes are also exposed under `/api/v1/*` aliases (except WebSockets).
  Fleet has no versioned prefix/OpenAPI schema; treat these paths as the contract
  and update this file with any change.

## Agent Inbox (Fleet + panel)

Ingest is machine-to-machine and is verified **before** browser auth gates:

| Endpoint | Auth | Purpose |
|---|---|---|
| `POST /api/agent-inbox/v1/events` | HMAC headers `X-AC-Key-Id`, `X-AC-Timestamp`, `X-AC-Nonce`, `X-AC-Signature` | ordered event batch (max 50, 64 KiB); 200 `{ackThrough, expectedNext}`; 409 `{expectedNext}` on gap |
| `POST /api/agent-inbox/v1/presence` | same HMAC contract | panel-bridge visibility/focus presence (not an event sequence) |
| `POST /api/agent-inbox/v1/diagnostics` | same HMAC contract | Fleet delivery diagnostics scoped to the signing source's server; max 8192 bytes |
| `POST /api/agent-inbox/pair` | panel admin | pin Fleet HTTPS origin + exchange source/key/secret with challenge proof |
| `POST /api/agent-inbox/unpair` | panel admin | remove local pairing file |
| `POST /api/agent-inbox/open` | panel ops+ | validate a recorded session/directory and return a one-time `/api/fleet/sso` launch path |
| `POST /api/agent-inbox/relay/ntfy` | panel admin | publish `{url,topic,token?,payload}` via panel egress (HTTPS, no redirects). Check JSON `ok`, `code`, `retryable` even on HTTP 200; `status` is the upstream status when available. |
| `GET /api/agent-inbox/capabilities` | panel read | provider support (OpenCode; Cursor outcome unsupported), pairing/sync/outbox status |
| `POST /api/agent-inbox/bridge/presence` | panel session | same-origin OpenCode bridge presence heartbeat |

Signature input is `POST\n<path>\n<keyId>\n<timestamp>\n<nonce>\n<sha256-hex(raw body)>`
signed with HMAC-SHA256 (base64url, no padding). Timestamp window is ±300 s;
nonces are single-use. A `seq` gap is rejected with `409 expectedNext`; an exact
replay is idempotent and advances no new task.

Authenticated Fleet Inbox API (all under `/api/fleet/inbox/`, `Cache-Control:
no-store`, same-origin mutations, browser session or trusted-device session):

- `GET capabilities`, `GET tasks?view=open|unread|running|snoozed|done|all&server=&project=&state=&q=&cursor=&limit=`, `GET changes?after=<seq>`, `GET tasks/:id`
- `POST tasks/:id/action` (`read|unread|done|reopen|pin|unpin|snooze|unsnooze|mute|unmute`), `POST tasks/:id/open`
- `POST tasks/bulk` with `{action: "read"|"done"|"reopen"|"unread", filters?: {view,server,project,state,q}, requestId?}`: applies to matching tasks (max 500), returns `affected` and updated `counts`; supports Read all / Done all / Reopen all in the Fleet UI.
- Inbox tasks older than 10 days are pruned automatically (hourly retention; the single most recent task is always kept if every task is stale); their runs, changes, deliveries, events and presence rows are removed with them.
- `POST presence`, `GET/PUT preferences`, `GET devices`, `POST devices/:id/revoke`
- `GET push/vapid-public-key`, `POST push/subscribe|unsubscribe|test`
- `GET/PUT channels`, `POST channels/test`
- `GET diagnostics?serverId=<id>` (filter optional): source, scheduler alarm, channel configuration flags, preferences, delivery summary, recent attempts and audit
- `GET sources`, `POST sources/:serverId/pair|test|rotate|resync|revoke|pause`

Device login: `POST /api/login` (or `/api/login/totp`) with
`remember_device:true` and optional `device_label` sets `__Host-fleet_device_session`
(short-lived) and `__Host-fleet_device_refresh` (rotating). `POST
/api/auth/device/refresh` (same-origin) rotates the pair; replay outside the grace
window revokes the family/device. `POST /api/auth/device/logout` revokes the
current device; `GET /api/auth/device/status` reports remembered-device state.


## Multi-user and scoped launch (phase 3)

- Multi-user is gated server-side (`MULTIUSER=1` / `MULTIUSER_ENABLED=1`) and
  requires registry D1 `DB` with `0003_multiuser.sql`; missing storage/schema or
  session validation fails closed. Roles are only `owner` and `member`; one active
  Owner; grants are `all_projects` or explicit server-bound project IDs.
- Fleet snapshot/cache/single-refresh/health routes filter by the actor's grants
  before counts/recents/alerts and hide unauthorized servers/projects. Owner
  infrastructure access does not grant access to another user's private Inbox.
- Signed source endpoint `POST /api/agent-inbox/v1/validate-grant` validates
  `{grantId,serverId,projectId,sessionId}` against `launch_grants`, current
  user/session epoch/scope and grants; it returns `{ok,valid,reason?}` and never
  returns credentials or raw grant records.
- `POST /api/fleet/:server/opencode/:project` in multi-user mode creates a
  `launch_grant` and calls the paired panel's
  `/api/fleet/scoped-launch/issue`; unsupported panels return
  `409 scoped_launch_unsupported`, never a raw admin/fallback URL for Members.
- Panel scoped endpoints: `GET /api/fleet/scoped-launch/capabilities`,
  `POST /api/fleet/scoped-launch/issue` (Fleet-authenticated), one-time
  `GET /api/fleet/scoped-launch/redeem?token=…` (sets distinct `ac_scoped`
  HttpOnly cookie), and `POST /api/fleet/scoped-launch/revoke`. Scoped cookies
  only access `/oc/` (and bridge presence), cannot mix with an admin panel cookie
  for scoped access, and are revalidated on every request/SSE block.
- Inbox `tasks`, changes, actions, open, presence, preferences, devices, push,
  channels and dispatches are actor-scoped. Signed ingest events carry an
  `owner_user_id`; missing/conflicting ownership is quarantined in
  `unassigned_events` without notification while the ordered source sequence
  advances. `GET /api/fleet/audit` is Owner-only with bounded filters/CSV export.
