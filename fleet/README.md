# AgentControl Fleet (Cloudflare Workers)

One dashboard for all your AgentControl servers. No central VPS — runs on **Cloudflare Workers** with KV, optional D1 registry/jobs, and Durable Objects for Agent Inbox.

Each server stays as-is (public hostname + port + panel password/scoped token). You
add them from the fleet UI; Fleet exchanges the panel password (+ TOTP when enabled)
for a panel session token and stores that instead of the password (legacy
non-TOTP panels may fall back to the password path).

## What you need

- A [Cloudflare account](https://dash.cloudflare.com/sign-up) (free tier is enough to start)
- [Node.js](https://nodejs.org/) 22+ on your laptop (Wrangler 4.x requirement)
- Each AgentControl server reachable at a **hostname** from the internet (not a raw IP — see below)

## Important: use hostname, not IP

Cloudflare Workers **cannot** `fetch()` direct IP addresses ([known limitation](https://developers.cloudflare.com/workers/platform/known-issues/#fetch-to-ip-addresses)).  
If you use `http://193.163.201.14:30228` you get **error 1003**.

**Fix:** In your Cloudflare DNS (e.g. `aksbaz.com`):

1. **Add record** → Type **A**
2. Name: `ac-tg-uk` (or any name)
3. IPv4: `193.163.201.14`
4. Proxy status: **DNS only** (grey cloud — not orange)
5. In fleet, use: `https://ac-tg-uk.aksbaz.com:30228`

Port `30228` only works with grey cloud. Orange cloud proxies ports 80/443 only.

## Quick install (~5 minutes)

### 1. Install Wrangler and log in

```bash
cd fleet
npm install
npx wrangler login
```

This opens the browser and links Wrangler to your Cloudflare account.  
Docs: [https://developers.cloudflare.com/workers/wrangler/commands/#login](https://developers.cloudflare.com/workers/wrangler/commands/#login)

### 2. Create a KV namespace

```bash
npx wrangler kv namespace create KV
```

Copy the `id` from the output and paste it into `wrangler.jsonc`:

```jsonc
"kv_namespaces": [
  {
    "binding": "KV",
    "id": "paste-your-id-here"
  }
]
```

Docs: [https://developers.cloudflare.com/kv/get-started/](https://developers.cloudflare.com/kv/get-started/)

### 3. Deploy

```bash
npm run deploy
```

Wrangler prints a `*.workers.dev` URL, for example:

`https://agentcontrol-fleet.your-subdomain.workers.dev`

Docs: [https://developers.cloudflare.com/workers/get-started/guide/#7-deploy-your-project](https://developers.cloudflare.com/workers/get-started/guide/#7-deploy-your-project)

### 4. First visit — choose a password

Open your fleet URL. On first visit you see a **setup** screen to choose the dashboard password (stored as a PBKDF2 hash in KV). Sign-in creates an HttpOnly session cookie; the password is no longer kept in `localStorage`.

No `wrangler secret put FLEET_PASSWORD` is required for a fresh install.

**Optional:** `wrangler secret put FLEET_PASSWORD` sets a fallback password in the Worker environment. KV (from the setup UI) takes precedence once set. Useful for local `wrangler dev` or if you prefer managing the password only via Cloudflare secrets.

### 5. Custom subdomain (optional)

1. Cloudflare Dashboard → **Workers & Pages** → your worker → **Settings** → **Domains & Routes**
2. **Add** → **Custom domain** → e.g. `fleet.example.com`
3. DNS must be on Cloudflare (orange cloud)

Docs: [https://developers.cloudflare.com/workers/configuration/routing/custom-domains/](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/)

### 6. Use the fleet

1. Open your fleet URL
2. Sign in with the password you chose at setup
3. **Add server**:
   - **Name**: anything (e.g. `uk-prod`)
   - **URL**: `https://ac-uk.example.com:30228` (hostname, grey-cloud DNS)
   - **Panel password**: a scoped API token (`ac_…`, recommended) or the panel password
4. Expand a server card → **Start** / **Stop** projects
5. **Alerts** configures down/recovery notifications (webhook + Telegram) with a
   per-channel retry/backoff state (`Retry-After` aware, permanent errors stop,
   recovery only to channels that delivered the incident) and a
   failure threshold and severity; a cron checks every 5 minutes.

### Shared settings (OpenCode-only sync)

Toolbar → **Shared settings** copies OpenCode state between registered servers with
per-item and per-target selection:

- **Components:** panel OpenCode API keys/default model (`opencode_secrets`),
  global `opencode.json`, model favorites/store (`model_store`), and OpenCode
  credentials (`opencode_credentials`: OpenRouter API key, OAuth accounts such as
  OpenAI/OpenCode — each credential can be checked individually).
- **Source → targets:** use **Copy OpenCode settings** (also available from each
  server's details as **Copy from this server**), pick a source, load items from
  `GET /api/fleet/settings/preview?server=…` (metadata only — no secrets are shown
  in the browser), tick what to transfer and target servers, wait for live
  `POST /api/fleet/settings/preflight` checks (typed errors shown per target), then
  copy directly (`POST /api/fleet/settings/transfer`). Saved-entry UI is removed;
  legacy entry APIs remain deprecated for compatibility and old KV entries are not
  deleted automatically. Large selections use encrypted D1 jobs when enabled. Only
  confirmed failed/partial targets stay selected for retry; unknown outcomes
  require verification first.
- **Multi-user Fleet (opt-in):** set Worker variable `MULTIUSER=1` only after
  applying `migrations/0003_multiuser.sql` and verifying an Owner/scoped panel
  capability. Roles are exactly Owner and Member; personal Inbox/devices/
  preferences/security are private, grants are explicit, login requires password
  + mandatory TOTP, and OpenCode opens through short-lived scoped launches.
  Missing DB/schema/session/policy fails closed. See `docs/OPERATIONS.md` for
  migration rehearsal and rollback rules.
- **Dashboard / Cursor:** Cursor is controlled by the audited Fleet setting
  (`GET/POST /api/fleet/config`), default **OFF**; OFF removes Cursor controls,
  URLs and worker counts without terminating workers or changing panel flags.
  Servers show CPU/RAM/Disk donuts and sort/filter controls; the compact Inbox
  shows two prioritized tasks until expanded.
- **Large operations / updates:** durable D1 jobs and canary rollouts live in
  `fleet/migrations/`; see [CLOUDFLARE.md](CLOUDFLARE.md) and the operator
  migration steps. **Update all panels** in the Servers header first checks
  read-only rollout readiness (D1 binding/migrations, immutable release SHA,
  per-server protocol/SHA/isolation/health), then asks for explicit targets and
  an eligible canary. It never expands an empty selection, allows one active
  rollout, cancels queued targets only, and retries only confirmed failed or
  rolled-back IDs on the same SHA. Without D1, copy is limited to three
  destinations per request and rollout jobs return a clear error rather than
  using HTTP timeouts. Health warnings are explained by safe reason codes with
  missing/unknown data shown as unknown; rollout eligibility is separate and
  blocks unclassified/unsafe conditions by default.
- **Safety:** only OpenCode files/credentials on targets are changed. Panel
  passwords, TOTP, sessions, API tokens, Cursor settings and panel config are never
  copied. Credential apply is merge-safe: identical entries are reused, key
  credentials are replaced in place, OAuth credentials are never deleted (removal
  can revoke shared refresh tokens) — a changed OAuth credential is added as a new
  active connection and the old row stays inactive.
- **Restart:** “Restart OpenCode serve after apply” restarts only the target's
  `opencode serve` (briefly interrupts OpenCode sessions; does not restart panel
  login). Usually optional because credential create/activate take effect live.
- Full contract, payload schema, failure modes and troubleshooting:
  [docs/SHARED_SETTINGS.md](../docs/SHARED_SETTINGS.md).

The fleet UI keeps data fresh with **low KV usage** (important on Cloudflare free tier):

1. On first load: `GET /api/fleet/cache` (read-only)
2. Every **60 seconds** while the tab is **visible**: refresh **one** server (`GET /api/fleet/server/:id`, no KV write)
3. Visible tabs coordinate via a browser sample lock and a 55–60 s timestamp so one sample runs per minute; **hidden tabs do not poll** (live indicator shows `○ paused`)
4. **Refresh** button: full snapshot of all servers (`GET /api/fleet/snapshot`, one KV write); on failure the last good snapshot stays visible, the button and polling always recover, and the error/timestamp stay visible

**Do not** rely on many uncoordinated clients for high-frequency polling; each
browser enforces its own visibility/throttle lock. Job status polling for active
rollouts is separate from the minute sampling loop.

For limits, architecture, and contributor rules, see **[CLOUDFLARE.md](CLOUDFLARE.md)**.

Version is shown in the header (`fleet/version.json`, also at `/version.json` and `GET /api/version`).

## Local development

UI source is `fleet/ui/*.js` + `fleet/ui/index.html`; `npm run build` generates
the single-file `fleet/public/index.html` used by Workers/KV. CI checks that the
committed file matches the build and runs `npm test` (Worker, D1-shaped SQLite,
notifications, direct copy/rollout behavior). Run `npm run build` before deploy.

```bash
# Optional: set a dev password (or use the setup screen on first local visit)
npx wrangler secret put FLEET_PASSWORD

npm run build
npm test
npm run dev
```

Open the URL Wrangler prints (usually `http://localhost:8787`).

Docs: [https://developers.cloudflare.com/workers/wrangler/commands/#dev](https://developers.cloudflare.com/workers/wrangler/commands/#dev)

## Update after git pull

```bash
cd fleet
npm install   # if package.json changed
npm run build
npm test
npm run deploy
```

Pushing `fleet/**` to `main` triggers CI deployment; feature branches run CI but
do not deploy. The deploy workflow applies idempotent registry D1 migrations
(`0001`–`0003`) when a D1 binding is resolvable and syncs UI HTML/version to KV.
Schema-changing cutovers, key rotation and KV↔D1 migration/rollback remain
operator-only steps with freeze window and verified backups (see `CLOUDFLARE.md`).

## Security notes

- The dashboard password is stored as a **PBKDF2 hash**; browsers use an HttpOnly
  session cookie. Login is limited to 10 failures per IP / 5 minutes.
- **Dashboard authenticator (TOTP)**: Settings → Security lets you enable a TOTP
  authenticator for the Fleet login itself (password + 6-digit code, like the
  panels). While it is enabled, the `X-Fleet-Password` header path is closed and
  CI must use dashboard sessions instead of the header.
- **Change password**: Settings → Security → Change password (current password,
  and a TOTP code when the authenticator is on). Other sessions are signed out.
- Fleet no longer keeps panel passwords: **Add server** signs in to the panel
  (password + authenticator code when the panel has TOTP) and stores the
  resulting opaque session token, sent as `X-AgentControl-Session`. If the panel
  revokes the session, the server row shows **Re-auth**; one click re-signs-in.
  Legacy `ac_…` tokens (`X-AgentControl-Token`) and older password-only entries
  keep working.
- Server credentials are stored in **KV**. Set `FLEET_ENC_KEY` (base64 32 bytes) to
  encrypt them with AES-GCM:
  `npx wrangler secret put FLEET_ENC_KEY`
- On panels with TOTP enabled, raw password header auth is closed by the panel
  itself; Fleet uses the session token flow above.
- Choose a strong fleet password at first visit and use HTTPS (workers.dev or a
  custom domain). Put Cloudflare Access in front for an extra layer.
- Per-server health history and down/recovery alerts are sampled hourly; estimate KV
  writes before lowering the cron interval.

## Auto-deploy with GitHub Actions (no local `wrangler deploy`)

After a one-time setup, pushes to `main` automatically:

| What changed | What CI does |
|--------------|--------------|
| `fleet/**` | Deploy Worker + sync Fleet UI to KV |
| Panel files (`app.py`, `templates/`, …) | Call Fleet → update all registered servers |

**No manual “Update fleet UI”** — CI writes HTML to KV after each fleet deploy. The Worker also refreshes KV from GitHub when the bundled version is newer.

### Step 1 — Cloudflare API token

1. Open [Cloudflare API Tokens](https://dash.cloudflare.com/profile/api-tokens)
2. **Create Token** → **Edit Cloudflare Workers** template
3. Copy the token

### Step 2 — Cloudflare Account ID

Dashboard → **Workers & Pages** → sidebar **Account ID**

### Step 3 — GitHub secrets (required for deploy)

Repo → **Settings** → **Secrets and variables** → **Actions** → **Secrets**:

| Secret | Required | Purpose |
|--------|----------|---------|
| `CLOUDFLARE_API_TOKEN` | yes | Deploy Worker + KV sync |
| `CLOUDFLARE_ACCOUNT_ID` | yes | Deploy Worker |

KV namespace ID is resolved automatically from Cloudflare and committed to `wrangler.jsonc` on first deploy — **no `CLOUDFLARE_KV_NAMESPACE_ID` secret needed**.

### Step 4 — Optional: automatic panel rollout

Only needed if you want CI to create a durable Fleet canary rollout job for **every unpaused registered server** when panel code changes (`app.py`, `templates/`, etc.). D1 storage and the new panel rollout protocol are required; CI sends the pushed commit SHA plus a request ID, and the job's canary must verify before other targets are requested.

| Setting | Where | When set | When not set |
|---------|-------|----------|--------------|
| `FLEET_URL` | **Variables** → Actions | CI knows your hub URL (e.g. `https://fleet.example.com`) | Panel rollout step is **skipped** — deploy Fleet + sync UI still works |
| `FLEET_PASSWORD` | **Secrets** → Actions | CI can authenticate to `/api/fleet/update-all` | Panel rollout step is **skipped** |

Use the **same password** you chose in the Fleet setup UI. This is independent of Cloudflare `wrangler secret put FLEET_PASSWORD` (KV password from setup is what matters for login).

For a manual rollout, push the verified panel release to `main`, open Fleet and choose **Update all panels**, and select the canary server. Fleet creates a durable job, sends the immutable commit target, and shows requested vs verified per target. Check the panel's `/health` (running process version/SHA) and `/var/lib/agentcontrol/update.log`. A job stops after any canary failure/rollback/unknown and marks remaining targets skipped; retries only target failed/rolled-back servers on the same commit. On current panels (≥1.19.4) an owner-approved update automatically bootstraps isolated units with backups; panels older than 1.19.3 (e.g. v1.18.0) reject updates before the updater runs and need one local root bootstrap/update. If Fleet TOTP is enabled, complete rollout from the signed-in dashboard (CI's `X-Fleet-Password` receives `401 totp_required`).

### Step 5 — Verify

Push to `main` or **Actions** → **Deploy Fleet Worker** → **Run workflow**.

## Troubleshooting

| Problem | Fix |
|--------|-----|
| Setup screen on every visit | Password not saved — check KV binding in `wrangler.jsonc` |
| `cannot reach server` / `error 1003` | Use a **hostname** (A record, grey cloud), not raw IP — see above |
| `cannot reach server` (other) | Check firewall allows port 30228 from the internet |
| `wrong server password` | Use the same password as the single-server AgentControl login |
| `HTTP 308 … update the panel` | The panel's TLS front redirected API traffic to HTTPS and HTTPS is unreachable from the Worker; roll the panel to the latest version (machine API requests stay on plain HTTP) |
| TOTP-protected panel asks for Re-auth / login fails | Fleet signs in with panel password + authenticator code and stores the returned panel session token (`X-AgentControl-Session`); raw password header auth is closed while panel TOTP is enabled. Use **Re-auth** with a fresh 6-digit code. |
| Shared settings copy fails on a target | Read the per-target preflight/copy `code`, `step`, `status` and `retryable` fields (short text and corrective action appear next to the target). OpenCode must be installed/healthy on target for credentials, target must not be paused, and `restart_serve` only restarts OpenCode serve. |
| `REPLACE_WITH_KV_NAMESPACE_ID` | CI resolves KV id automatically on first deploy |
| Panel servers not updating after git push | Set GitHub **variable** `FLEET_URL` and **secret** `FLEET_PASSWORD` (setup password) |
| GitHub Actions deploy failed | Check **Actions** tab logs; verify `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` |
| Email: KV nearing daily cap / HTTP 429 | Too many KV writes — deploy latest fleet; close extra tabs; read [CLOUDFLARE.md](CLOUDFLARE.md) |

## Architecture

```
Browser → fleet.yourdomain.com (Worker) + KV
              ↓ panel session token / scoped ac_ token / legacy auth header
         https://server1:30228/api/...
         https://server2:30228/api/...
```

No Cloudflare Tunnel. No config changes on individual servers.

**Platform constraints:** Workers cannot fetch raw IPs; KV has daily read/write caps on the free tier. See **[CLOUDFLARE.md](CLOUDFLARE.md)** for how Fleet is designed around these limits.

## Agent Inbox (PWA + push + task center)

The Inbox is part of the same Fleet Worker and UI. Its default storage is the
SQLite-backed Durable Object `INBOX_STORE`; the alarm/WebSocket coordinator is
`INBOX_SCHEDULER`. No D1 database provisioning is required. If you prefer D1,
bind an independent `INBOX_DB` (never the optional registry database) and apply
`fleet/migrations/inbox/`. Deploy with VAPID secrets:

```bash
cd fleet
npx wrangler secret put VAPID_PRIVATE_KEY   # base64url 32-byte P-256 scalar
npx wrangler secret put VAPID_SUBJECT       # mailto:you@example.com
# Set VAPID_PUBLIC_KEY (uncompressed base64url public key) as a Worker var/secret
npx wrangler deploy
```

Open your Fleet custom domain → **Inbox settings**. Pair each updated panel there
(or use **Enable on all eligible servers**). Old panels without
`/api/agent-inbox/pair` show `upgrade_required` until the panel is rolled out.
On a phone/desktop use **Remember this device** at login, install the PWA
(Chrome/Edge menu → Install; iPhone/iPad Safari Share → Add to Home Screen, iOS
16.4+), then **Enable push on this device**. Push is real RFC 8291/8292 Web Push;
Telegram/ntfy can be configured as fallback channels. A dismissed notification
never marks a task done; use Inbox actions. Revoking a device stops its login and
push subscriptions immediately.

For a new server/panel upgrade no manual re-pair is needed unless the source was
revoked; use **Rotate key** for key rotation and **Resync** to reset the local
sequence/generation while preserving read/done history.

Notifications now include the server name, chat title, result/reason and duration; tapping a
push notification opens the chat, while the **Open Fleet** action focuses the task in Inbox.
The in-app toast supports tap-to-open, Fleet button and swipe-left dismiss (dismiss does not
mark a task done). Sessions opened inside the panel install directory are accepted by the
one-click opener even when `scan_root` points elsewhere.

### Inbox behavior and retention (current)

- In-app toasts deduplicate by task + attention revision and dismiss themselves
  after 8 seconds with a continuous shrinking progress bar (swipe/Dismiss still
  work immediately). Duplicate WS invalidation / sync passes cannot stack the
  same notification.
- **Mark all read**, **Mark all done**, and **Reopen all** apply the current
  Inbox filters through `POST /api/fleet/inbox/tasks/bulk`.
- Tasks untouched for more than 10 days are removed automatically (with runs,
  changes, deliveries and events); if every task is older than 10 days, only the
  single most recent task is kept.
- Task load errors render an explicit error card with **Retry**, never the
  normal empty-state copy.
- CPU columns/alerts use a rolling ~60 second average (`summary.cpu`) instead of
  an instantaneous 0.25s sample, with a 1-minute load fallback during warm-up.
