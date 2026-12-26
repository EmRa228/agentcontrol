"""Route group: opencode."""

import base64
import json
import re
import time
from pathlib import Path
from urllib.parse import parse_qs, quote, unquote

from flask import Blueprint, Response, after_this_request, g, redirect, request

from . import _live
from panel import ownership
from panel.agents.opencode_v2 import project_ref

bp = Blueprint("opencode", __name__)


def install(panel_app):
    _live.install(globals(), panel_app)


def _panel_db() -> str:
    return str(Path(STATE_DIR) / "panel.db")


def _scoped() -> dict | None:
    return getattr(g, "scoped_session", None)


def _owned(scoped: dict, session_id: str) -> bool:
    if not session_id:
        return False
    if scoped.get("session_id") and str(scoped["session_id"]) != session_id:
        return False
    row = ownership.session_owner(_panel_db(), "opencode", session_id)
    return bool(row and str(row["owner_user_id"]) == str(scoped["user_id"]) and str(row["project_id"]) == str(scoped["project_id"]))


def _json_session_id(value) -> str:
    if isinstance(value, dict):
        for key in ("id", "sessionId", "sessionID"):
            if isinstance(value.get(key), str) and value[key]:
                return value[key]
        data = value.get("data")
        if isinstance(data, dict):
            return _json_session_id(data)
    return ""


def _find_foreign_session_id(value) -> str:
    if isinstance(value, dict):
        for key in ("sessionId", "sessionID", "session"):
            candidate = value.get(key)
            if isinstance(candidate, str) and candidate:
                return candidate
        for child in value.values():
            found = _find_foreign_session_id(child)
            if found:
                return found
    elif isinstance(value, list):
        for child in value:
            found = _find_foreign_session_id(child)
            if found:
                return found
    return ""


def _scoped_path_denied(path: str) -> bool:
    denied = ("api/settings", "api/config", "api/credential", "api/auth", "api/terminal", "api/pty", "api/experimental", "api/global", "api/proxy", "api/oauth", "api/agent")
    return any(path == prefix or path.startswith(prefix + "/") or path.startswith(prefix + "?") for prefix in denied)


def _scoped_guard(scoped: dict, subpath: str, method: str, body: bytes | None) -> Response | None:
    path = subpath.split("?", 1)[0]
    if not path.startswith("api/"):
        return None
    if _scoped_path_denied(path):
        return Response("This provider setting is not available for scoped sessions.", status=403, content_type="text/plain")
    session_match = re.match(r"^api/session/([^/]+)(?:/|$)", path)
    if session_match:
        sid = unquote(session_match.group(1))
        if not _owned(scoped, sid):
            return Response("Session is not available for this account.", status=403, content_type="text/plain")
        if method == "POST" and path.endswith("/fork"):
            pass
        return None
    if path == "api/session":
        if method == "POST":
            try:
                data = json.loads((body or b"{}").decode("utf-8"))
            except Exception:
                return Response("Invalid session request.", status=400, content_type="text/plain")
            directory = data.get("directory") or (data.get("location") or {}).get("directory") if isinstance(data, dict) else ""
            parent = str(data.get("parentID") or data.get("parentId") or data.get("parent") or "") if isinstance(data, dict) else ""
            if parent and not _owned(scoped, parent):
                return Response("Parent session is not available for this account.", status=403, content_type="text/plain")
            try:
                root = Path(str(scoped.get("directory") or "")).resolve()
                target = Path(str(directory or "")).resolve()
                if target != root and root not in target.parents:
                    return Response("Directory is outside the granted project.", status=403, content_type="text/plain")
            except (OSError, RuntimeError):
                return Response("Invalid project directory.", status=403, content_type="text/plain")
        return None
    if path == "api/event" and method == "GET":
        return None
    if path.startswith(("api/file", "api/permission", "api/form", "api/question", "api/command", "api/message", "api/share")):
        return None
    return Response("This OpenCode endpoint is not available for scoped sessions.", status=403, content_type="text/plain")


def _filter_session_list(value, scoped: dict):
    def keep(item):
        if not isinstance(item, dict):
            return False
        sid = _json_session_id(item)
        return bool(sid and _owned(scoped, sid))
    if isinstance(value, list):
        return [item for item in value if keep(item)]
    if isinstance(value, dict):
        out = dict(value)
        if isinstance(out.get("data"), list):
            out["data"] = [item for item in out["data"] if keep(item)]
        elif isinstance(out.get("data"), dict) and isinstance(out["data"].get("sessions"), list):
            data = dict(out["data"])
            data["sessions"] = [item for item in data["sessions"] if keep(item)]
            out["data"] = data
        elif isinstance(out.get("sessions"), list):
            out["sessions"] = [item for item in out["sessions"] if keep(item)]
        return out
    return value


def _read_payload(status, headers, payload, close):
    chunks = []
    if isinstance(payload, (bytes, bytearray)):
        raw = bytes(payload)
    elif payload is None:
        raw = b""
    else:
        for chunk in payload:
            chunks.append(chunk if isinstance(chunk, (bytes, bytearray)) else str(chunk).encode("utf-8"))
        raw = b"".join(chunks)
    if close is not None:
        try:
            close()
        except Exception:
            pass
    return status, headers, raw


def _with_json_response(status, headers, raw):
    out_headers = [(k, v) for k, v in headers if k.lower() not in {"content-length", "content-encoding", "transfer-encoding"}]
    return Response(raw, status=status, headers=out_headers)


def _filter_sse(payload, close, scoped: dict, token: str):
    buffer = b""
    def allowed_block(block: bytes) -> bool:
        for line in block.splitlines():
            if not line.startswith(b"data:"):
                continue
            text = line[5:].strip()
            if not text:
                continue
            try:
                value = json.loads(text.decode("utf-8"))
            except Exception:
                continue
            sid = _find_foreign_session_id(value)
            if sid and not _owned(scoped, sid):
                return False
        return True
    try:
        for chunk in payload:
            data = chunk if isinstance(chunk, (bytes, bytearray)) else str(chunk).encode("utf-8")
            buffer += bytes(data)
            while b"\n\n" in buffer:
                block, buffer = buffer.split(b"\n\n", 1)
                if not ownership.get_scoped_session(_panel_db(), token):
                    return
                if allowed_block(block):
                    yield block + b"\n\n"
        if buffer and allowed_block(buffer):
            yield buffer + b"\n\n"
    finally:
        if close is not None:
            try:
                close()
            except Exception:
                pass


def _proxy_scoped(subpath: str, method: str, body: bytes | None) -> Response:
    scoped = _scoped()
    assert scoped is not None
    token = getattr(g, "scoped_token", "")
    path = subpath.split("?", 1)[0]
    result = opencode_panel.proxy_request(
        CFG, read_panel_password(), subpath, method, request.query_string,
        dict(request.headers), body,
    )
    if path == "api/event" and method == "GET" and result[0] == 200:
        status, headers, payload, close = result
        out_headers = [(k, v) for k, v in headers if k.lower() not in {"content-length", "content-encoding", "transfer-encoding"}]
        return Response(_filter_sse(payload, close, scoped, token), status=status, headers=out_headers, content_type=headers and next((v for k, v in headers if k.lower() == "content-type"), "text/event-stream"))
    if (path == "api/session" and method in {"GET", "POST"}) or re.match(r"^api/session/[^/]+/fork$", path) or path == "api/session":
        status, headers, raw = _read_payload(*result)
        try:
            parsed = json.loads(raw.decode("utf-8")) if raw else None
        except Exception:
            parsed = None
        if method == "GET" and path == "api/session" and status == 200 and parsed is not None:
            parsed = _filter_session_list(parsed, scoped)
            raw = json.dumps(parsed).encode("utf-8")
        elif method == "POST" and status in {200, 201} and parsed is not None:
            child = _json_session_id(parsed)
            if child:
                parent_match = re.match(r"^api/session/([^/]+)/fork$", path)
                parent_id = unquote(parent_match.group(1)) if parent_match else ""
                if parent_id and not _owned(scoped, parent_id):
                    return Response("Parent session is not available for this account.", status=403, content_type="text/plain")
                if not ownership.record_session_owner(
                    _panel_db(), provider="opencode", session_id=child, owner_user_id=str(scoped["user_id"]),
                    project_id=str(scoped["project_id"]), directory=str(scoped.get("directory") or ""), parent_session_id=parent_id,
                ):
                    return Response("Session ownership conflict.", status=409, content_type="text/plain")
        return _with_json_response(status, headers, raw)
    status, headers, payload, close = result
    response = Response(payload, status=status, headers=headers)
    if close is not None:
        response.call_on_close(close)
    return response


@bp.get("/api/opencode/status")
def api_opencode_status():
    return jsonify(opencode_panel.opencode_status(CFG, STATE_DIR, read_panel_password()))


@bp.post("/api/opencode/ensure")
def api_opencode_ensure():
    if not integration_flags()["opencode_enabled"]:
        return jsonify(error="Integration disabled in Settings", code="integration_disabled"), 409
    result = opencode_panel.ensure_serve(CFG, STATE_DIR, read_panel_password())
    code = 200 if result.get("ok") else 503
    return jsonify(result), code


@bp.route("/api/opencode/install", methods=["GET", "POST"])
def api_opencode_install():
    denied = opencode_proxy_access()
    if denied is not None:
        return denied
    if request.method == "POST":
        result, code = opencode_panel.start_install(CFG, STATE_DIR)
        return jsonify(result), code
    return jsonify(opencode_panel.install_status(CFG, STATE_DIR))


@bp.get("/api/opencode/versions")
def api_opencode_versions():
    binary = opencode_panel.find_opencode_bin(CFG)
    installed = opencode_panel.binary_version(binary)
    web = opencode_panel.web_build_version()
    latest = STORE.meta_get("opencode_latest", "")
    checked = STORE.meta_get("opencode_checked", "")
    cache = releases.read_upstream(STATE_DIR)
    updates_error = not cache
    if request.args.get("refresh") == "1" and (not cache or time.time()-float(cache.get('checked_at') or 0)>300):
        try:
            releases.refresh_upstream(STATE_DIR)
            cache = releases.read_upstream(STATE_DIR)
            auto_state = releases.read_auto(STATE_DIR)
            if auto_state.get('next_check_at'):
                auto_state['next_check_at'] = 0
                releases.write_auto(STATE_DIR, auto_state)
        except (OSError, ValueError, TypeError, KeyError):
            updates_error = True
    if cache:
        latest = cache.get('version') or latest
        checked = str(cache.get('checked_at') or checked)
        STORE.meta_set('opencode_latest', latest)
        STORE.meta_set('opencode_checked', checked)
    approved = releases.candidate(installed, STATE_DIR)
    current_release = releases.current_release(installed, STATE_DIR)
    running = releases.runtime(CFG, serve_password_for_panel()) if installed else None
    eligible = bool(approved and running == web == installed and processes.enabled())
    up_to_date = bool(installed and running == web == installed and (
        current_release or (releases.number(latest) and releases.number(latest) <= releases.number(installed))
    ))
    verified = approved['version'] if approved else (current_release['version'] if current_release else (installed if up_to_date and installed else None))
    policy = releases.read_policy(STATE_DIR)
    auto = releases.read_auto(STATE_DIR)
    job = releases.status(STATE_DIR)
    return jsonify(
        {
            "installed": installed,
            "web": web,
            "latest": latest or None,
            "update_available": bool(releases.number(latest) and releases.number(installed) and releases.number(latest)>releases.number(installed)),
            "running":running,
            'verified': verified,
            'already_current':up_to_date,
            'install_required':opencode_panel.web_install_required(CFG),
            'eligible':eligible,
            'reason_code':None if eligible else ('already_current' if up_to_date else ('update_unavailable' if not approved else 'preflight_required')),
            'update_check_failed': updates_error,
            'checked_at':float(checked) if checked else None,
            'policy': policy,
            'auto': {k: auto.get(k) for k in ('last_check_at','next_check_at','last_attempt_at','last_version','last_error') if auto.get(k) is not None},
            'upstream': {k: cache.get(k) for k in ('version','asset','archive_sha256','checked_at') if cache.get(k) is not None} if cache else None,
            'job':{k:job.get(k) for k in ('id','version','stage','error_code','updated_at')},
        }
    )

@bp.get("/api/opencode/auto-update")
def api_opencode_auto_update_get():
    policy = releases.read_policy(STATE_DIR)
    auto = releases.read_auto(STATE_DIR)
    return jsonify(ok=True, policy=policy, auto={k: auto.get(k) for k in ('last_check_at','next_check_at','last_attempt_at','last_version','last_error') if auto.get(k) is not None})

@bp.post("/api/opencode/auto-update")
def api_opencode_auto_update_set():
    data = request.get_json(silent=True) or {}
    if not isinstance(data, dict):
        return jsonify(error="Expected object"), 400
    update = {}
    for key in ('enabled', 'allow_major'):
        if key in data:
            if not isinstance(data[key], bool):
                return jsonify(error=f"{key} must be a boolean"), 400
            update[key] = data[key]
    if 'interval' in data:
        try:
            interval = int(data['interval'])
        except (TypeError, ValueError):
            return jsonify(error="interval must be an integer number of seconds"), 400
        if interval < 900 or interval > 7 * 86400:
            return jsonify(error="interval must be between 900 and 604800 seconds"), 400
        update['interval'] = interval
    policy = releases.write_policy(STATE_DIR, {**releases.read_policy(STATE_DIR), **update})
    auto_state = releases.read_auto(STATE_DIR)
    if auto_state:
        auto_state['next_check_at'] = 0
        releases.write_auto(STATE_DIR, auto_state)
    audit_log.record(STORE, 'opencode.auto_update', detail=policy)
    return jsonify(ok=True, policy=policy)


@bp.post("/api/opencode/update")
def api_opencode_update():
    data = request.get_json(silent=True) or {}
    if not isinstance(data,dict):return jsonify(error="Expected object"),400
    target = str(data.get("version") or "").strip()
    force = data.get("force") is True
    installed=opencode_panel.binary_version(opencode_panel.find_opencode_bin(CFG))
    approved=releases.candidate(installed, STATE_DIR)
    if not processes.enabled() or not approved or target!=approved['version']:
        return jsonify(error='Compatible official release required'),409
    if installed!=opencode_panel.web_build_version() or installed!=releases.runtime(CFG,serve_password_for_panel()):
        return jsonify(error='Runtime mismatch'),409
    try:
        with releases.exclusive(STATE_DIR):
            job=releases.status(STATE_DIR)
            if job.get('stage') in releases.SWITCHING|{'queued','running','applying'}:return jsonify(error='Release busy'),409
            if data.get('apply') is True:
                if job.get('stage') not in ('prepared','waiting_for_idle') or (data.get('id') and job['id']!=data.get('id')) or job['version']!=target:
                    return jsonify(error='Prepare this release first'),409
                stage='applying'
                if force: job['force']=True
            else:
                job=dict(id=releases.uuid.uuid4().hex,version=target,from_version=installed,created_at=time.time())
                if force: job['force']=True
                stage='queued'
            releases.save(STATE_DIR,job,stage)
        try:processes.ctl('start','agentcontrol-oc-update.service')
        except OSError:
            releases.save(STATE_DIR,job,'failed');raise
    except OSError:return jsonify(error='Release service busy or unavailable'),409
    audit_log.record(STORE,'opencode.update',detail={'version':target,'id':job['id'],'stage':stage})
    return jsonify(id=job['id'],stage=stage,version=target),202


@bp.get("/api/opencode/schedule")
def api_opencode_schedule_status():
    data=releases.read_schedule(STATE_DIR)
    return jsonify(ok=True,schedule={k:data.get(k) for k in ('version','due_at','stage','job_id','error_code') if data.get(k) is not None} or None)


@bp.post("/api/opencode/schedule")
def api_opencode_schedule_set():
    data=request.get_json(silent=True) or {}
    if not isinstance(data,dict):return jsonify(error="Expected object"),400
    if data.get('cancel') is True:
        releases.write_schedule(STATE_DIR,{});return jsonify(ok=True,schedule=None)
    target=str(data.get('version') or '').strip()
    due=data.get('due_at')
    installed=opencode_panel.binary_version(opencode_panel.find_opencode_bin(CFG))
    approved=releases.candidate(installed, STATE_DIR)
    if not processes.enabled() or not approved or target!=approved['version']:return jsonify(error='Compatible official release required'),409
    try: due_at=float(due)
    except (TypeError,ValueError):return jsonify(error='Valid schedule time required'),400
    if not (time.time()+5 <= due_at <= time.time()+35*86400):return jsonify(error='Schedule must be within the next 35 days'),400
    saved=releases.write_schedule(STATE_DIR,dict(version=target,due_at=due_at,stage='scheduled',created_at=time.time()))
    audit_log.record(STORE,'opencode.schedule',detail={'version':target,'due_at':due_at})
    return jsonify(ok=True,schedule={k:saved[k] for k in ('version','due_at','stage')}),202


@bp.post("/api/opencode/restart")
def api_opencode_restart():
    if not integration_flags()["opencode_enabled"]:
        return jsonify(error="Integration disabled in Settings", code="integration_disabled"), 409
    try:
        with releases.exclusive(STATE_DIR):
            result=opencode_panel.start_serve_process(CFG,STATE_DIR,serve_password_for_panel(),force=True)
            if not result.get('ok'):return jsonify(error='Restart failed'),503
    except Exception as exc:
        return jsonify({"error": str(exc)}), 500
    audit_log.record(STORE, "opencode.restart")
    return jsonify({"ok": True})


@bp.post("/api/opencode/open/<name>")
def api_opencode_open(name: str):
    if not integration_flags()["opencode_enabled"]:
        return jsonify(error="Integration disabled in Settings", code="integration_disabled"), 409
    path = folder_path(name)
    if not path:
        return jsonify({"error": "folder not found"}), 404
    if opencode_panel.web_install_required(CFG):
        return jsonify(
            {
                "ok": False,
                "status": "install_required",
                "version": opencode_panel.latest_installed_version(CFG),
                "error": "OpenCode needs to be installed.",
            }
        ), 409
    touch_project(name)
    ensure = opencode_panel.ensure_serve(CFG, STATE_DIR, read_panel_password())
    if not ensure.get("ok"):
        return jsonify(ensure), 503
    public_path = opencode_panel.opencode_public_path(str(path))
    installed_version = opencode_panel.latest_installed_version(CFG)
    payload = {
        "status": "ready",
        "name": name,
        "path": str(path),
        "opencode_path": public_path,
        "opencode_url": request.host_url.rstrip("/") + public_path,
        "public_base": request.host_url.rstrip("/"),
        "opencode_version": installed_version,
    }
    if auth_enabled() and (not panel_totp.totp_enabled() or opencode_sso_with_totp()):
        launch_path = opencode_panel.create_launch_path(str(path))
        payload["opencode_launch_path"] = launch_path
        # Older Fleet workers ignore opencode_launch_path and open opencode_path directly.
        # Use the same one-time sign-in handoff there so the OpenCode button never lands on
        # an unauthenticated /oc/ page ("Sign in to AgentControl first").
        payload["opencode_path"] = launch_path
    return jsonify(payload)


# OpenCode's generated service worker precaches index.html and intercepts every
# navigation in /oc/, serving a cached shell that bypasses the panel bridge.
# Keep /oc/ network-first by replacing it with an inert worker that clears old
# caches and reloads already-controlled clients once after an update.
OPENCODE_SERVICE_WORKER = r"""/* AgentControl: network-first OpenCode shell; no precache. */
const acHadActive = Boolean(self.registration && self.registration.active);
self.addEventListener('install', () => { self.skipWaiting(); });
self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    try {
      const keys = await caches.keys();
      await Promise.all(keys.map((key) => caches.delete(key).catch(() => false)));
    } catch (_) {}
    try { await self.clients.claim(); } catch (_) {}
    if (!acHadActive) return;
    try {
      const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const client of clients) {
        try {
          const url = new URL(client.url);
          if (url.origin === self.location.origin && url.pathname.startsWith('/oc')) {
            await client.navigate(client.url);
          }
        } catch (_) {}
      }
    } catch (_) {}
  })());
});
"""


_PUBLIC_ASSET_SUFFIXES = (
    ".wasm", ".js", ".css", ".woff2", ".woff", ".ttf", ".otf",
    ".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".ico", ".webmanifest",
)
_PRIVATE_SUBPATH_PREFIXES = ("api/", "server/", "global/", "experimental/", "auth/")
THEME_SCRIPT_TAG = '<script src="/oc/__agentcontrol_theme.js"></script>'
LAUNCH_SCRIPT_TAG = '<script src="/oc/__agentcontrol_launch.js"></script>'
BASE_HREF_TAG = '<base href="/oc/">'
OPENCODE_THEME_JS = r"""/* AgentControl: default OpenCode to light unless the user chose a scheme. */
(function () {
  'use strict';
  try {
    var keys = [
      'opencode.global.dat:rune.settings',
      'opencode.global.dat:theme',
      'opencode.global.dat:settings.v3',
      'opencode-color-scheme'
    ];
    function normalize(value) {
      if (typeof value !== 'string') return null;
      var text = value.trim().toLowerCase();
      return text === 'light' || text === 'dark' || text === 'system' ? text : null;
    }
    function hasScheme(raw) {
      var direct = normalize(raw);
      if (direct) return true;
      var parsed = JSON.parse(raw);
      if (typeof parsed === 'string') return Boolean(normalize(parsed));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
      return Boolean(
        normalize(parsed.appearance) || normalize(parsed.colorScheme) ||
        normalize(parsed.scheme) || normalize(parsed.mode) ||
        (parsed.appearance && (normalize(parsed.appearance.colorScheme) || normalize(parsed.appearance.scheme)))
      );
    }
    for (var i = 0; i < keys.length; i += 1) {
      var raw = window.localStorage.getItem(keys[i]);
      if (raw === null) continue;
      try { if (hasScheme(raw)) return; } catch (_) { /* ignore malformed preference */ }
    }
    window.localStorage.setItem('opencode-color-scheme', 'light');
  } catch (_) {}
})();
"""

OPENCODE_LAUNCH_JS = r"""/* AgentControl: open the requested project even after OpenCode restores its last session. */
(function () {
  'use strict';
  try {
    if (location.pathname.indexOf('/oc') !== 0) return;
    var params = new URLSearchParams(location.search);
    var directory = (params.get('directory') || '').trim();
    if (!directory || (params.get('session') || '').trim()) return;
    var ls = window.localStorage, ss = window.sessionStorage;
    if (!ls) return;
    var lastPrefix = 'opencode.settings:browserLastWindow.';
    var hosts = [];
    for (var i = 0; i < ls.length; i += 1) {
      var key = ls.key(i);
      if (key && key.indexOf(lastPrefix) === 0) hosts.push(key.slice(lastPrefix.length));
    }
    function windowIdFor(host) {
      try {
        var current = ss && ss.getItem('opencode.tab_window_id.' + host);
        if (current && ls.getItem('opencode.window.' + current + '.dat:tabs') !== null) return current;
      } catch (_) {}
      try {
        var raw = ls.getItem(lastPrefix + host);
        var last = raw ? JSON.parse(raw) : '';
        if (typeof last === 'string' && last && ls.getItem('opencode.window.' + last + '.dat:tabs') !== null) return last;
      } catch (_) {}
      return '';
    }
    var windowId = '';
    for (var h = 0; h < hosts.length; h += 1) {
      windowId = windowIdFor(hosts[h]);
      if (windowId) break;
    }
    if (!windowId) {
      for (var j = 0; j < ls.length; j += 1) {
        var restored = ls.key(j);
        var match = restored && restored.match(/^opencode\.window\.(.+)\.dat:tabs$/);
        if (match) { windowId = match[1]; break; }
      }
    }
    if (!windowId) return;
    var prefix = 'opencode.window.' + windowId + '.dat:';
    var tabs = [];
    try {
      var parsed = JSON.parse(ls.getItem(prefix + 'tabs') || '[]');
      if (Array.isArray(parsed)) tabs = parsed;
    } catch (_) {}
    var draft = null;
    for (var t = 0; t < tabs.length; t += 1) {
      var tab = tabs[t];
      if (tab && tab.type === 'draft' && tab.directory === directory && tab.draftID) { draft = tab; break; }
    }
    if (!draft) {
      var server = 'sidecar';
      for (var s = 0; s < tabs.length; s += 1) {
        if (tabs[s] && typeof tabs[s].server === 'string' && tabs[s].server) { server = tabs[s].server; break; }
      }
      draft = {
        type: 'draft',
        draftID: 'draft_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 12),
        server: server,
        directory: directory
      };
      tabs.push(draft);
      ls.setItem(prefix + 'tabs', JSON.stringify(tabs));
    }
    ls.setItem(prefix + 'tabs.recent', JSON.stringify({ key: 'draft:' + draft.draftID, target: null }));
    ls.setItem(prefix + 'lastActiveUrl', JSON.stringify('/new-session?draftId=' + draft.draftID));
  } catch (_) {}
})();
"""


def _is_public_asset(subpath: str) -> bool:
    if not subpath or subpath.startswith(_PRIVATE_SUBPATH_PREFIXES):
        return False
    if "\x00" in subpath or "\\" in subpath:
        return False
    parts = subpath.split("/")
    if any(part in ("", ".", "..") for part in parts):
        return False
    return subpath.lower().endswith(_PUBLIC_ASSET_SUFFIXES)


def _navigation(subpath: str) -> bool:
    return (
        not subpath
        or subpath == "index.html"
        or re.fullmatch(r"server/[^/]+/session/[^/]+(?:/.*)?", subpath) is not None
        or request.headers.get("Sec-Fetch-Mode") == "navigate"
        or request.accept_mimetypes.best == "text/html"
    )


def _inject_base_href(html: str) -> str:
    if re.search(r"<base\b", html, re.I):
        return html
    for pattern in (r"<head\b[^>]*>", r"<html\b[^>]*>"):
        marker = re.search(pattern, html, re.I)
        if marker:
            return html[:marker.end()] + BASE_HREF_TAG + html[marker.end():]
    doctype = re.match(r"<!doctype[^>]*>", html, re.I)
    if doctype:
        return html[:doctype.end()] + BASE_HREF_TAG + html[doctype.end():]
    return BASE_HREF_TAG + html


def _inject_theme_script(html: str) -> str:
    html = _inject_base_href(html)
    if THEME_SCRIPT_TAG in html:
        return html
    marker = re.search(r'<script\b[^>]*\btype=["\']module["\'][^>]*>', html, re.I)
    if marker:
        return html[:marker.start()] + THEME_SCRIPT_TAG + html[marker.start():]
    if "</head>" in html:
        return html.replace("</head>", THEME_SCRIPT_TAG + "</head>", 1)
    return THEME_SCRIPT_TAG + html


def _inject_launch_script(html: str) -> str:
    if LAUNCH_SCRIPT_TAG in html:
        return html
    marker = re.search(r'<script\b[^>]*\btype=["\']module["\'][^>]*>', html, re.I)
    if marker:
        return html[:marker.start()] + LAUNCH_SCRIPT_TAG + html[marker.start():]
    if "</head>" in html:
        return html.replace("</head>", LAUNCH_SCRIPT_TAG + "</head>", 1)
    return LAUNCH_SCRIPT_TAG + html


@bp.get("/oc/__agentcontrol_bridge.js")
def opencode_inbox_bridge_js():
    # Same-origin first-party bridge; /oc/ is intentionally outside panel CSP.
    # _live replaces __file__ with app.py's path, so resolve against INSTALL_DIR.
    path = Path(INSTALL_DIR) / "panel" / "static" / "agent_inbox_bridge.js"
    try:
        body = path.read_text(encoding="utf-8")
    except OSError:
        return Response("", status=404, content_type="application/javascript")
    response = Response(body, content_type="application/javascript; charset=utf-8")
    response.headers["Cache-Control"] = "no-store"
    return response


@bp.get("/oc/__agentcontrol_theme.js")
def opencode_default_theme_js():
    response = Response(OPENCODE_THEME_JS, content_type="application/javascript; charset=utf-8")
    response.headers["Cache-Control"] = "no-store"
    return response


@bp.get("/oc/__agentcontrol_launch.js")
def opencode_launch_js():
    response = Response(OPENCODE_LAUNCH_JS, content_type="application/javascript; charset=utf-8")
    response.headers["Cache-Control"] = "no-store"
    return response


@bp.get("/oc")
def opencode_proxy_redirect():
    denied = opencode_proxy_access()
    if denied is not None:
        return denied
    query = request.query_string.decode("ascii")
    return redirect("/oc/" + ("?" + query if query else ""), code=308)


@bp.route("/oc/", defaults={"subpath": ""}, methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"])
@bp.route("/oc/<path:subpath>", methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"])
def opencode_proxy(subpath: str):
    started = time.perf_counter()

    @after_this_request
    def _opencode_timing(response):
        if response is not None and "Server-Timing" not in response.headers:
            response.headers["Server-Timing"] = f"app;dur={(time.perf_counter() - started) * 1000:.1f}"
        return response

    denied = opencode_proxy_access()
    if denied is not None:
        return denied
    scoped = _scoped()
    body_bytes = request.get_data(cache=True) if request.method not in {"GET", "HEAD", "OPTIONS"} else None
    if scoped is not None:
        if not subpath.startswith("api/"):
            session_route_early = re.fullmatch(r"server/[^/]+/session/([^/]+)(?:/.*)?", subpath)
            if session_route_early and not _owned(scoped, unquote(session_route_early.group(1))):
                return Response("Session is not available for this account.", status=403, content_type="text/plain")
        else:
            blocked = _scoped_guard(scoped, subpath, request.method, body_bytes)
            if blocked is not None:
                return blocked
            return _proxy_scoped(subpath, request.method, body_bytes)
    # Official boot.js converts /server/.../session/... to /?session=...
    # Redirecting back would loop. Only the legacy UI needs the path form.
    if request.method in {"GET", "HEAD"} and not subpath:
        query = parse_qs(request.query_string.decode("ascii", errors="ignore"))
        session_id = (query.get("session") or [""])[0].strip()
        if session_id and re.fullmatch(r"[A-Za-z0-9_.:-]{1,200}", session_id):
            if scoped is not None and not _owned(scoped, session_id):
                return Response("Session is not available for this account.", status=403, content_type="text/plain")
            if not opencode_panel.official_web_enabled():
                base = request.host_url.rstrip("/") + "/oc"
                key = base64.urlsafe_b64encode(base.encode("utf-8")).decode("ascii").rstrip("=")
                return redirect(f"/oc/server/{key}/session/{quote(session_id, safe='')}", code=302)
    # Official OpenCode serves its own web UI and assets. Proxy /oc and /oc/<path>
    # to the same loopback server (removing the prefix), including SPA routes.
    web_root = opencode_panel.opencode_web_root()
    if request.method in {"GET", "HEAD"} and subpath == "sw.js":
        response = Response(OPENCODE_SERVICE_WORKER, content_type="application/javascript; charset=utf-8")
        response.headers["Cache-Control"] = "no-store, max-age=0, must-revalidate"
        response.headers["Service-Worker-Allowed"] = "/oc/"
        return response
    if request.method in {"GET", "HEAD"} and not opencode_panel.official_web_enabled():
        asset = safe_join(str(web_root), subpath)
        session_route = re.fullmatch(r"server/[^/]+/session/([^/]+)", subpath)
        if scoped is not None and session_route and not _owned(scoped, unquote(session_route.group(1))):
            return Response("Session is not available for this account.", status=403, content_type="text/plain")
        navigation = (
            not subpath
            or subpath == "index.html"
            or session_route is not None
            or request.headers.get("Sec-Fetch-Mode") == "navigate"
            or request.accept_mimetypes.best == "text/html"
        )
        if subpath and asset and Path(asset).is_file() and not (subpath == "index.html" and navigation):
            response = send_from_directory(web_root, subpath)
            response.headers["Cache-Control"] = "private, no-cache"
            return response
        if subpath:
            if subpath.startswith("assets/"):
                return Response("OpenCode asset not found.", status=404)
        if navigation:
            if not (web_root / "index.html").is_file():
                return Response("OpenCode web build missing. Install the official OpenCode release.", status=503)
            index_file = Path(web_root) / "index.html"
            html = index_file.read_text(encoding="utf-8")
            html = _inject_theme_script(html)
            bridge = '<script src="/oc/__agentcontrol_bridge.js"></script>'
            if bridge not in html:
                # Run the bridge before the OpenCode module so a ?session= deep
                # link is redirected before the app rewrites the URL to /new-session.
                if THEME_SCRIPT_TAG in html:
                    html = html.replace(THEME_SCRIPT_TAG, THEME_SCRIPT_TAG + bridge, 1)
                elif '<script type="module"' in html:
                    html = html.replace('<script type="module"', bridge + '<script type="module"', 1)
                elif "</head>" in html:
                    html = html.replace("</head>", bridge + "</head>", 1)
                elif "</body>" in html:
                    html = html.replace("</body>", bridge + "</body>", 1)
                else:
                    html += bridge
            response = Response(html, content_type="text/html; charset=utf-8")
            response.headers["Cache-Control"] = "no-store"
            return response
    if request.method in {"GET", "HEAD"} and opencode_panel.official_web_enabled():
        if _is_public_asset(subpath):
            query = parse_qs(request.query_string.decode("ascii", errors="ignore"))
            supplied = (query.get("v") or [""])[0].strip()
            token = getattr(g, "opencode_build_token", "")
            if not token:
                try:
                    token = opencode_panel.web_build_token(CFG, serve_password_for_panel())
                except OSError:
                    token = ""
                g.opencode_build_token = token
            immutable = bool(token and supplied == token)
            cache_control = "private, max-age=31536000, immutable" if immutable else "private, no-cache"
            status, headers, payload, close = opencode_panel.proxy_request(
                CFG, read_panel_password(), subpath, request.method, request.query_string,
                dict(request.headers), None, allow_encoding=True, cache_control=cache_control,
            )
            response = Response(payload, status=status, headers=headers)
            if close is not None:
                response.call_on_close(close)
            return response
        if _navigation(subpath):
            status, headers, payload, close = opencode_panel.proxy_request(
                CFG, read_panel_password(), subpath, request.method, request.query_string,
                dict(request.headers), None, allow_encoding=False, cache_control="no-store",
            )
            content_type = next((value for key, value in headers if key.lower() == "content-type"), "")
            if request.method == "GET" and status == 200 and content_type.partition(";")[0].strip().lower() == "text/html":
                _, _, raw = _read_payload(status, headers, payload, close)
                html = raw.decode("utf-8", errors="replace")
                opencode_panel._remember_build_token(CFG, html)
                keep_headers = [
                    (key, value) for key, value in headers
                    if key.lower() not in {
                        "content-length", "content-encoding", "content-type", "etag",
                        "cache-control", "transfer-encoding", "connection",
                    }
                ]
                response = Response(
                    _inject_launch_script(_inject_theme_script(html)), status=200, headers=keep_headers,
                    content_type="text/html; charset=utf-8",
                )
                response.headers["Cache-Control"] = "no-store"
                return response
            response = Response(payload, status=status, headers=headers)
            if close is not None:
                response.call_on_close(close)
            return response
    status, headers, payload, close = opencode_panel.proxy_request(
        CFG, read_panel_password(), subpath, request.method, request.query_string,
        dict(request.headers), body_bytes if body_bytes is not None else (request.get_data(cache=False) or None),
    )
    response = Response(payload, status=status, headers=headers)
    if close is not None:
        response.call_on_close(close)
    return response


@bp.route("/oc/pty/<terminal>/connect", websocket=True)
def opencode_terminal_proxy(terminal: str):
    return opencode_terminal_proxy_for(terminal, "pty")


@bp.route("/oc/api/pty/<terminal>/connect", websocket=True)
def opencode_api_terminal_proxy(terminal: str):
    return opencode_terminal_proxy_for(terminal, "api/pty")


@bp.route("/oc/api/experimental/persistent-pty/<terminal>/connect", websocket=True)
def opencode_persistent_terminal_proxy(terminal: str):
    return opencode_terminal_proxy_for(terminal, "api/experimental/persistent-pty")
