# Fleet Shared settings and OpenCode credential transfer

Shared settings is the Fleet feature that copies **OpenCode-only** state between
AgentControl servers. It is documented separately because it touches secrets,
OpenCode 2.x credentials, and the boundary between panel settings and OpenCode
data.

## Scope: what may and may not be copied

Transferred items (`SyncPayload`, version 2):

| Component | Source on the panel | Applied on the target |
|---|---|---|
| `opencode_secrets` | `opencode_panel.load_secrets(CFG)` (`/etc/agentcontrol/opencode-secrets.json`) | `opencode_panel.save_secrets()` writes the values, provider env file, and merges provider entries in `opencode.json` |
| `opencode_json` | global `opencode.json` (`opencode_panel.global_config_file(CFG)`) | overwritten with the imported JSON object |
| `model_store` | `state_dir/opencode-model-store.json` | overwritten with the imported JSON object |
| `opencode_credentials` | OpenCode loopback `GET /api/credential` | merged through OpenCode loopback `/api/credential` API (see below) |

Never included or changed by Shared settings:

- panel password hash (`/etc/agentcontrol/auth-password`)
- panel TOTP (`totp.json`)
- scoped API tokens (`panel.db` tokens table) and browser sessions (`sessions.db`)
- `/etc/agentcontrol/config.yaml`, Cursor API key, scan roots, proxy/xray settings
- Cursor workers or their files

If a transfer seems to affect panel login, TOTP, sessions, or non-OpenCode
settings, that is a bug in the change — keep the boundary above intact.

Secrets are stored in Fleet KV only inside `fleet_shared_settings`, encrypted with
AES-GCM when `FLEET_ENC_KEY` is set. Public Fleet responses and preview metadata
never include secret values; preview summaries include only credential IDs,
integration IDs, labels, types, method IDs, active flags, and secret field names.

## OpenCode credentials: important background

OpenCode V2 stores integration credentials (OpenRouter API keys, OAuth accounts
such as OpenAI/ChatGPT and OpenCode personal, etc.) in its own SQLite database:

```text
/root/.local/share/opencode/opencode.db
  table: credential (id, integration_id, label, value JSON, active, ...)
```

`/root/.local/share/opencode/auth.json` is the V1 credential file. It is imported
once by the database migration `20260805200742_import_legacy_credentials`; editing
it after the v1→v2 migration has completed does **not** update OpenCode's active
credentials. This is why Fleet sync must use OpenCode's live credential API, not
`auth.json` and not direct SQLite writes.

The shared `opencode serve` on `127.0.0.1:4096` exposes:

- `GET /api/credential` → `{data: [{id, integrationID, label, active, value}]}`
- `POST /api/credential` → create; becomes active by default unless `activate:false`
  and the integration already has a credential
- `POST /api/credential/:id/activate`
- `DELETE /api/credential/:id`
- `PATCH /api/credential/:id` (label only)

The panel talks to this API with Basic auth from
`serve_password(CFG, panel_password)` (`/etc/agentcontrol/opencode-serve-password`).
`opencode_panel.py` owns the helpers:

- `list_credentials(cfg, panel_password)`
- `apply_credentials(cfg, panel_password, entries)`

### Apply semantics (precision and safety)

`apply_credentials` merges the selected credentials without touching unrelated
ones:

1. If the target already has an identical credential (same integration and
   value), it is reused; applying the same source twice is idempotent.
2. If the same credential ID exists for a **key** (e.g. OpenRouter) with a
   different value, the old key row is deleted and recreated with the same ID.
   Key removal does not revoke anything remotely.
3. If the same credential ID exists for **OAuth** with a different value, the old
   row is **never deleted**. OpenCode's credential removal calls the provider's
   revoke method for OAuth, which could invalidate a shared refresh token on the
   source server. Instead a new connection is created and (if the source entry
   was active) activated; the old connection stays inactive.
4. Source credentials marked `active: true` are activated on the target after
   all creates. Inactive OAuth accounts are added without stealing the target's
   existing active account.
5. Per-entry failures are returned in `errors`; the panel route reports
   `applied` / `errors` and returns HTTP 207 on partial success.

If OpenCode's loopback API is unreachable on export, `GET /api/settings/sync`
returns `opencode_credentials: []` plus `opencode_credentials_error`. Fleet
preview surfaces the warning; other components can still be transferred.

## Payload and selection contracts

Panel-to-Fleet payload (`GET /api/settings/sync`):

```json
{
  "version": 2,
  "opencode_secrets": {"anthropic_api_key": "…", "default_model": "…"},
  "opencode_json": {"$schema": "https://opencode.ai/config.json", "providers": {}},
  "model_store": {"favorite": []},
  "opencode_credentials": [
    {
      "id": "cred_…",
      "integrationID": "openrouter",
      "label": "OpenRouter",
      "active": true,
      "value": {"type": "key", "key": "sk-or-…"}
    },
    {
      "id": "cred_…",
      "integrationID": "openai",
      "label": "OAuth",
      "active": true,
      "value": {
        "type": "oauth",
        "methodID": "chatgpt-token-sharing",
        "refresh": "…",
        "access": "…",
        "expires": 1799999999999
      }
    }
  ]
}
```

Selection object (Fleet `items` field):

```json
{
  "components": ["opencode_secrets", "opencode_json", "model_store", "opencode_credentials"],
  "credential_ids": ["cred_abc", "cred_def"]
}
```

- `components` limits which top-level components are included.
- `credential_ids` filters `opencode_credentials` when present. The UI adds
  `opencode_credentials` to `components` only when at least one credential is
  checked.
- No `items` / `selection` means “all non-empty components” (backward compatible).
- `filterPayload()` and `summarizePayload()` in `fleet/src/settings.ts` implement
  this; `SharedEntry.summary` stores public metadata for the saved-entry UI.

## Fleet endpoints and UI flow

All Fleet endpoints are listed in `docs/API.md`. Key settings endpoints:

| Endpoint | Behavior |
|---|---|
| `GET /api/fleet/settings` | **deprecated legacy:** list saved entries with public `summary` (no secrets) |
| `POST /api/fleet/settings` | **deprecated legacy:** save/replace a manual entry |
| `DELETE /api/fleet/settings/:key` | **deprecated legacy:** delete an entry; existing data is never auto-deleted |
| `GET /api/fleet/settings/preview?server=:id` | fetch source `/api/settings/sync`, return `{summary, warning}` only (never secret values) |
| `POST /api/fleet/settings/preflight` | `{source, servers:[id]}` — live target capability check; returns only typed `{id,ok,step,code,status?,retryable,version?,enabled?}` records |
| `POST /api/fleet/settings/transfer` | `{server, servers, items, restart_serve}` — fetch source, filter, push directly to the explicit target IDs; no KV entry write |
| `POST /api/fleet/settings/pull` | **deprecated legacy:** fetch source, filter, save encrypted entry in KV |
| `POST /api/fleet/settings/push` | **deprecated legacy:** reveal saved entry, filter, push to explicit target IDs |

### Target capability preflight

Before copying, and again immediately before every direct or queued write, Fleet
performs the same live capability check against `GET /api/settings/sync?capabilities=1`
(panel admin required; expected `{version:2,enabled:true}`). The preflight API
accepts only `{ "source": "<registry-id>", "servers": ["<registry-id>", ...] }`:

- IDs must resolve in the registry; unknown IDs, duplicate targets, the source
  itself, extra fields and more than 40 targets are rejected with HTTP 400.
- Checks run at most three concurrently and are never served from a capability
  cache. The source is not a target.
- Only the compatibility fields listed below are returned; the raw panel response
  is never forwarded (an older panel may return its full settings export).
- HTTP 200 with a per-target list is returned even when some targets fail so the
  UI can show each failure independently. `ok` is true only when every target is
  ready.

Per-target fields:

```json
{
  "id": "server-uuid",
  "ok": false,
  "step": "capabilities",
  "code": "insufficient_role",
  "status": 403,
  "retryable": false,
  "version": 2,
  "enabled": true
}
```

`status`, `version` and `enabled` are omitted when unknown. `ok:true` has
`code:"ok"` and includes `version:2` and `enabled:true`. Failure codes:

| Code | Evidence |
|---|---|
| `paused` | target is paused in the Fleet registry (`step:"registry"`, no request sent) |
| `offline` | target request failed before an HTTP response |
| `auth_required` | HTTP 401 — reconnect/re-authenticate the server (no automatic retry) |
| `insufficient_role` | HTTP 403 — the stored panel identity lacks admin/settings-sync permission |
| `unsupported` | HTTP 404 — panel has no settings sync endpoint |
| `disabled` | HTTP 409 — panel settings/restart disabled |
| `maintenance` | HTTP 503 with panel `code:"maintenance"` |
| `unavailable` | other HTTP 5xx or 503 without maintenance evidence |
| `throttled` | HTTP 429 |
| `timeout` | request timeout/abort or HTTP 408/504 |
| `invalid_response` | HTTP 2xx body is not JSON or lacks a numeric `version`/boolean `enabled` |
| `unsupported_version` | numeric `version` is not `2` |
| `integration_disabled` | HTTP 200 with `enabled:false` (OpenCode integration disabled) |

`retryable` is informational: transient/network conditions are true; role,
authentication, disabled, unsupported and schema/version findings are false.
The UI does not enable the integration, change panel permissions or bypass admin;
`auth_required` opens the existing server re-authentication flow and
`integration_disabled`/role failures link to the panel settings page.

The actual write uses the same check immediately before each target `POST
/api/settings/sync`. A refused check causes zero target POSTs. Write results keep
the legacy `{id,server,ok,error,status,applied}` fields and add `step`, `code` and
`retryable`; capability codes are reused for refused writes, `partial` means the
panel applied only part of the requested fields, `applied` requires HTTP 200 with
`ok:true` and `applied` covering every requested component (and `restart_serve`
when requested), and an ambiguous POST timeout/network failure is
`unknown_outcome` with `retryable:false` (`unknown` in queued jobs). Unknown
outcomes are never retried automatically; the target must be re-checked/verified
first.

Rules enforced by the Fleet backend:

- Target lists must be explicit and non-empty for `transfer`/`push` (no implicit
  “all servers” fallback). Paused targets are reported per-server in results;
  unknown targets are rejected by preflight.
- A failed panel response (`!res.ok` or body `ok: false`, including HTTP 207
  partial errors) marks that target `ok: false` in `results`. HTTP 200 responses
  missing requested `applied` components are not treated as success.
- The source server is excluded from target checkboxes in the UI (self-copy is
  pointless), but the API itself only requires valid server IDs.
- Large selections (4–40 targets) still require encrypted D1 jobs; queued copy
  checks capabilities immediately before each batch write and re-reads/fingerprints
  the source on every batch.

UI (`Copy OpenCode settings` in `fleet/ui/index.html` and `fleet/ui/copy.js`):

1. **From / What / To / Review / Result** on one form: choose a source; after a
   successful fresh preview all available components and accounts are selected
   automatically with a Select all/none master, indeterminate state and `N of M`
   count. Items show Merge/Replace tags. Changing the source aborts stale
   preview/preflight requests, clears target selections, results and restart, and
   reloads metadata. No target or secret is preselected and restart remains off
   by default. Destination rows support search, **Select all eligible** (visible
   eligible rows only) and **Clear selection** (including hidden rows); checked
   counts include hidden selections and survive metadata refreshes. The review
   line shows total items, selected names, replacement risk and restart
   interruption before explicit submit.
2. Target checks run only when selection changes (not on server polling). Pending
   and failed checks are shown next to each target with short corrective text, HTTP
   status and a **Check again** action; HTTP 401 offers **Reconnect** through the
   existing re-auth dialog and role/disabled findings link to panel settings. The
   Copy button stays disabled while any selected target is pending or invalid.
3. Direct batches show pending status per target and an indeterminate activity
   indicator until the response. Results show per-target
   pending/applied/failed/partial/unknown and a real completed count. Only confirmed
   failures/partial results remain selected for retry with the same request ID;
   successful targets are unchecked (not written again) and unknown outcomes are
   left unchecked until the user verifies/re-checks them. A new selection/restart
   payload gets a new request ID.
4. Large selections (4–40 targets) use an encrypted D1 copy job with per-batch
   source re-verification and no secret data in D1/queue; queued results show the
   same target stages and completion count. Interrupted writes are `unknown`, never
   blindly retried.
5. **Legacy APIs only:** saved-entry GET/POST/PULL/PUSH/DELETE remain for
   compatibility and are marked deprecated; existing KV entries are not deleted
   automatically. The normal UI no longer creates or lists saved entries.

`restart_serve` restarts only the target's shared `opencode serve` process after
apply. Credential create/activate already emits OpenCode events, so restart is
optional; when enabled it does not restart Flask/panel login, but it briefly
interrupts active OpenCode sessions/terminals on that target.

## Diagnostics and common failures

| Symptom | Cause / fix |
|---|---|
| OpenRouter chat returns `401 {"error":{"message":"No cookie auth credentials found","code":401}}` | The request reached OpenRouter without an `Authorization` header because the target's `opencode.db` has no active `openrouter` credential (legacy `auth.json` is not re-imported after migration). Copy the OpenRouter credential via Shared settings, or on the target run `opencode auth export openrouter` / `opencode auth import` against the panel's serve, or sign in again in OpenCode UI. Verify with `opencode auth list --server http://127.0.0.1:4096` and the panel's `OPENCODE_SERVER_PASSWORD`. |
| Preview shows no credentials and a warning | Source OpenCode serve is down/unhealthy or its credential API is unavailable; check the warning text, `systemctl status agentcontrol`, `state_dir/opencode-serve.log`, and port 4096. |
| Credentials copied but still inactive | Source credential was `active:false`, or activation failed; inspect `results[].body.applied` / `errors` in the Fleet response. |
| OAuth duplicate connections on target | Expected after replacing a changed OAuth credential: old connection is kept inactive to avoid revoking shared tokens; use OpenCode UI/`opencode auth` if you intentionally want to remove the old account. |
| Partial push returns 207 | Panel applied some items but reported errors; Fleet marks the target failed and shows the applied component names. Fix the underlying item and retry only failed destinations: the same `request_id` makes the panel skip already-applied components and an already-applied `restart_serve`, then apply only the remainder. |
| Login/TOTP changed after sync | Should never happen; check that no code path writes `auth-password`, `totp.json`, sessions, tokens, or panel `config.yaml`. |

## Tests and verification

`tests/test_settings_sync.py` runs a fake OpenCode HTTP credential server via
`ThreadingHTTPServer` on an ephemeral port and sets `app.CFG["opencode_port"]` plus
`opencode_serve_password_file` in a temp dir. It covers:

- export/apply round trip for key + OAuth credentials
- idempotent re-apply
- replacing a key with the same ID while never deleting OAuth
- only OpenCode credential files changing, not unrelated panel files
- admin-token enforcement

Run `./venv/bin/python -m unittest tests.test_settings_sync -v` from the root.
Fleet `test.mjs` covers preflight validation/bounds, every capability failure
code, raw-response redaction, zero POST on refusal, queued per-batch checks and
mixed 200/207 retry/idempotency; `tests/browser.mjs` covers selection-triggered
preflight, pending/refused states, stale preview cancellation, unknown-outcome
verification and confirmed-failure retry.
For Fleet changes follow [Development → Fleet](DEVELOPMENT.md#fleet), including
the browser fixture for selection, copy and retry.
