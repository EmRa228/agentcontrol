"""Route group: local Agent Inbox pairing, bridge presence and Fleet handoff."""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import re
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path
from urllib.parse import urlencode, urlsplit

from flask import Blueprint, g, jsonify, redirect, request

from . import _live
from panel.agents.store import AgentStore
from panel.agents.opencode_v2 import OpenCodeError, location_ref, project_ref
from panel.agents.watcher import opencode_client, pairing_file

bp = Blueprint("inbox", __name__)

_STORES: dict[str, AgentStore] = {}


def install(panel_app):
    _live.install(globals(), panel_app)


def _store() -> AgentStore:
    path = str(Path(STATE_DIR) / "panel.db")
    store = _STORES.get(path)
    if store is None:
        store = AgentStore(path)
        store.initialize()
        _STORES[path] = store
    return store


def _fleet_origin(origin: str | None = None) -> str:
    """Return the pinned Fleet origin, or validate the admin-supplied origin.

    When `agent_inbox_fleet_origin` is configured it is enforced exactly. If it
    is empty, the authenticated pairing request establishes the HTTPS origin so
    every installation can use its own Fleet hostname.
    """
    configured = str(CFG.get("agent_inbox_fleet_origin") or os.environ.get("AGENT_INBOX_FLEET_ORIGIN") or "").strip().rstrip("/")
    value = configured or str(origin or "").strip().rstrip("/")
    parsed = urlsplit(value)
    if parsed.scheme != "https" or not parsed.hostname or parsed.path not in {"", "/"} or parsed.query or parsed.fragment:
        raise ValueError("invalid Fleet origin")
    if configured and origin is not None and str(origin).strip().rstrip("/") != configured:
        raise PermissionError("origin_not_allowed")
    return value


def _valid_name(value: str, *, max_len: int = 128) -> bool:
    return bool(value) and len(value) <= max_len and re.fullmatch(r"[A-Za-z0-9_.:-]+", value) is not None


@bp.get("/api/agent-inbox/capabilities")
def api_agent_inbox_capabilities():
    store = _store()
    pair_path = pairing_file(CFG)
    paired = False
    generation = None
    try:
        raw = json.loads(pair_path.read_text(encoding="utf-8"))
        paired = bool(raw.get("sourceId") and raw.get("keyId") and raw.get("origin"))
        generation = raw.get("generation")
    except (OSError, json.JSONDecodeError):
        raw = {}
    source = store.source() or {}
    return jsonify(
        {
            "version": 1,
            "provider": "opencode",
            "contract": "agent-inbox-v1",
            "capabilities": {
                "opencode": {"supported": True, "realtime": True, "open_session": True},
                "cursor": {
                    "supported": False,
                    "reason": "Cursor worker process state does not expose a verified task outcome",
                },
            },
            "paired": paired,
            "scoped_launch": True,
            "scoped_launch_version": 1,
            "sourceId": raw.get("sourceId"),
            "fleetOrigin": raw.get("origin"),
            "generation": generation,
            "localSourceId": source.get("source_id"),
            "lastSyncAt": source.get("last_sync_at"),
            "lastErrorCode": source.get("last_error_code") or "",
            "outboxPending": store.outbox_depth(),
            "watcherSeenAt": store.meta_get("watcher_seen_at", ""),
        }
    )


@bp.post("/api/agent-inbox/pair")
def api_agent_inbox_pair():
    data = request.get_json(silent=True) or {}
    path = pairing_file(CFG)
    old = {}
    try:
        old = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        old = {}
    configured_origin = str(CFG.get("agent_inbox_fleet_origin") or os.environ.get("AGENT_INBOX_FLEET_ORIGIN") or "").strip().rstrip("/")
    origin = str(data.get("origin") or "").strip().rstrip("/")
    try:
        origin = _fleet_origin(origin)
    except PermissionError:
        return jsonify({"error": "Fleet origin is not allowed for this panel", "code": "origin_not_allowed"}), 403
    except ValueError:
        return jsonify({"error": "A valid HTTPS Fleet origin is required", "code": "invalid_fleet_origin"}), 400
    old_origin = str(old.get("origin") or "").strip().rstrip("/")
    if not configured_origin and old_origin and old_origin != origin:
        return jsonify({"error": "Unpair this panel before changing its Fleet origin", "code": "origin_not_allowed"}), 403
    source_id = str(data.get("sourceId") or "").strip()
    key_id = str(data.get("keyId") or "").strip()
    challenge = str(data.get("challenge") or "").strip()
    try:
        generation = int(data.get("generation") or 1)
    except (TypeError, ValueError):
        generation = 0
    secret = str(data.get("secret") or "").strip()
    if not (_valid_name(source_id, max_len=80) and _valid_name(key_id, max_len=100) and generation >= 1):
        return jsonify({"error": "Invalid pairing identifiers"}), 400
    if not challenge or len(challenge) > 512:
        return jsonify({"error": "Pairing challenge is required"}), 400
    try:
        raw_secret = base64.urlsafe_b64decode(secret + "=" * (-len(secret) % 4))
    except Exception:
        raw_secret = b""
    if len(raw_secret) != 32 or "=" in secret:
        return jsonify({"error": "Invalid pairing key"}), 400

    path.parent.mkdir(parents=True, exist_ok=True)
    payload = {
        "version": 1,
        "origin": origin,
        "sourceId": source_id,
        "keyId": key_id,
        "secret": secret,
        "generation": generation,
        "pairedAt": int(time.time() * 1000),
        "challenge": challenge,
    }
    # Write atomically with owner-only permissions; a failed write leaves the old pair intact.
    fd, tmp = tempfile.mkstemp(prefix=".agent-inbox-", dir=str(path.parent))
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(payload, fh, ensure_ascii=False, separators=(",", ":"))
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, path)
    except Exception:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        return jsonify({"error": "Could not store pairing", "code": "pairing_write_failed"}), 500

    store = _store()
    source = store.ensure_source("opencode")
    changed_source = str(old.get("sourceId") or "") != source_id or int(old.get("generation") or 0) != generation
    if changed_source and (old.get("sourceId") or old.get("generation")):
        store.reset_sequence(str(source["source_id"]), generation)
    store.save_source(str(source["source_id"]), generation=generation, last_error_code="")
    store.meta_set("pair_source_id", source_id)
    store.meta_set("pair_key_id", key_id)
    proof = hmac.new(raw_secret, challenge.encode("utf-8"), hashlib.sha256).hexdigest()
    return jsonify(
        {
            "ok": True,
            "sourceId": source_id,
            "keyId": key_id,
            "generation": generation,
            "origin": origin,
            "proof": proof,
        }
    )


@bp.post("/api/agent-inbox/unpair")
def api_agent_inbox_unpair():
    """Called by Fleet when a source is revoked; removes only local pairing material."""
    path = pairing_file(CFG)
    try:
        path.unlink()
    except FileNotFoundError:
        pass
    except OSError:
        return jsonify({"error": "Could not remove pairing file", "code": "unpair_failed"}), 500
    store = _store()
    store.meta_set("pair_source_id", "")
    store.meta_set("pair_key_id", "")
    store.meta_set("presence", "{}")
    return jsonify({"ok": True, "paired": False})


def _canonical_project(directory: str) -> tuple[str, str] | None:
    """Return (project name, canonical root) for a directory inside scan_root."""
    try:
        target = Path(directory).expanduser().resolve(strict=True)
    except (OSError, RuntimeError):
        return None
    if not target.is_dir():
        return None
    folders = list_folders()
    best: tuple[str, Path] | None = None
    for folder in folders:
        try:
            root = Path(str(folder.get("path") or "")).resolve(strict=True)
        except (OSError, RuntimeError):
            continue
        if target == root or root in target.parents:
            if best is None or len(root.parts) > len(best[1].parts):
                best = (str(folder.get("name") or root.name), root)
    if best is not None:
        return best[0], str(target)
    # Sessions opened directly in the AgentControl repository (for example the
    # chat that configures the panel) are valid even when scan_root is /root.
    try:
        install_root = Path(INSTALL_DIR).resolve(strict=True)
    except (OSError, RuntimeError):
        install_root = None
    if install_root is not None and (target == install_root or install_root in target.parents):
        return install_root.name, str(target)
    # A session in a parent directory outside the project root is never opened.
    return None


@bp.post("/api/agent-inbox/open")
def api_agent_inbox_open():
    if not integration_flags()["opencode_enabled"]:
        return jsonify({"ok": False, "error": "OpenCode integration is disabled", "code": "integration_disabled"}), 409
    data = request.get_json(silent=True) or {}
    provider = str(data.get("provider") or "opencode")
    session_id = str(data.get("sessionId") or "").strip()
    if provider != "opencode" or not session_id or len(session_id) > 200:
        return jsonify({"ok": False, "error": "Unknown agent session", "code": "invalid_session"}), 400
    if opencode_panel.web_install_required(CFG):
        return jsonify({"ok": False, "status": "install_required", "version": opencode_panel.latest_installed_version(CFG)}), 409
    try:
        client = opencode_client(CFG)
        session = client.get_session(session_id)
    except OpenCodeError as exc:
        status = 404 if exc.status == 404 else 503
        return jsonify({"ok": False, "error": "Session is no longer available", "code": "session_not_found" if status == 404 else "opencode_unavailable"}), status
    except Exception:
        return jsonify({"ok": False, "error": "OpenCode is unavailable", "code": "opencode_unavailable"}), 503
    location = session.get("location") if isinstance(session.get("location"), dict) else {}
    directory = str(location.get("directory") or "")
    resolved = _canonical_project(directory)
    if not resolved:
        return jsonify(
            {
                "ok": False,
                "error": "This session belongs to a directory outside the panel's project scope",
                "code": "session_out_of_scope",
            }
        ), 403
    project_name, canonical = resolved
    expected_project = project_ref(canonical)
    expected_location = location_ref(session_id, canonical)
    if data.get("projectRef") and str(data.get("projectRef")) != expected_project:
        return jsonify({"ok": False, "error": "Session has moved to another project", "code": "session_moved"}), 409
    if data.get("locationRef") and str(data.get("locationRef")) != expected_location:
        return jsonify({"ok": False, "error": "Session location changed", "code": "session_moved"}), 409
    ensure = opencode_panel.ensure_serve(CFG, STATE_DIR, read_panel_password())
    if not ensure.get("ok"):
        return jsonify({"ok": False, "error": "OpenCode could not be started", "code": "opencode_unavailable"}), 503
    touch_project(project_name)
    public_path = opencode_panel.opencode_public_path(canonical, session_id, request.host_url)
    launch_path = ""
    if auth_enabled() and (not panel_totp.totp_enabled() or opencode_sso_with_totp()):
        launch_path = opencode_panel.create_launch_path(canonical, session_id)
    return jsonify(
        {
            "ok": True,
            "status": "ready",
            "provider": "opencode",
            "sessionId": session_id,
            "project": project_name,
            "directory": canonical,
            "projectRef": expected_project,
            "locationRef": expected_location,
            "opencode_path": public_path,
            "launch_path": launch_path,
            "public_base": request.host_url.rstrip("/"),
        }
    )


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


@bp.post("/api/agent-inbox/relay/ntfy")
def api_agent_inbox_relay_ntfy():
    """Publish a prepared ntfy payload from the panel's own egress IP.

    The Fleet Worker's shared Cloudflare egress is frequently rate-limited
    (HTTP 429) by ntfy.sh. Fleet authenticates this relay with the server's
    normal panel credential; the ntfy token is forwarded only over HTTPS and
    never stored here.
    """
    data = request.get_json(silent=True) or {}
    if not isinstance(data, dict):
        return jsonify({"error": "Expected object"}), 400
    base = str(data.get("url") or "https://ntfy.sh").strip().rstrip("/")
    topic = str(data.get("topic") or "").strip()
    token = str(data.get("token") or "").strip()
    payload = data.get("payload")
    if not base.startswith("https://") or not topic or not re.fullmatch(r"[-_A-Za-z0-9]{1,64}", topic):
        return jsonify({"error": "Invalid ntfy URL or topic"}), 400
    if not isinstance(payload, dict):
        return jsonify({"error": "Expected payload object"}), 400
    body_payload = dict(payload)
    body_payload["topic"] = topic
    body = json.dumps(body_payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    headers = {"Content-Type": "application/json; charset=utf-8", "User-Agent": "AgentControl-Inbox/1"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    req = urllib.request.Request(f"{base}/", data=body, headers=headers, method="POST")
    opener = urllib.request.build_opener(_NoRedirect)
    status = 0
    detail = ""
    retry_after = ""
    try:
        with opener.open(req, timeout=9) as response:
            status = int(response.status or 200)
            detail = response.read(512).decode("utf-8", errors="replace")
    except urllib.error.HTTPError as exc:
        status = int(exc.code)
        retry_after = str(exc.headers.get("Retry-After") or "")
        try:
            detail = exc.read(512).decode("utf-8", errors="replace")
        except Exception:
            detail = ""
    except Exception as exc:
        return jsonify({"ok": False, "retryable": True, "code": "network", "detail": str(exc)[:240]})
    if 300 <= status < 400:
        return jsonify({"ok": False, "retryable": False, "code": "redirect", "status": status, "detail": detail[:240]})
    if status == 429 or status >= 500:
        code = f"http_{status}"
        if retry_after:
            code = f"{code}:retry_after={retry_after}"
        return jsonify({"ok": False, "retryable": True, "code": code, "status": status, "detail": detail[:240]})
    if status < 200 or status >= 300:
        return jsonify({"ok": False, "retryable": False, "code": f"http_{status}", "status": status, "detail": detail[:240]})
    return jsonify({"ok": True, "retryable": False, "code": "delivered", "status": status})


@bp.post("/api/agent-inbox/bridge/presence")
def api_agent_inbox_bridge_presence():
    data = request.get_json(silent=True) or {}
    if not isinstance(data, dict):
        return jsonify({"error": "Expected object"}), 400
    store = _store()
    session_id = str(data.get("sessionId") or "")[:200]
    owner_user_id = ""
    scoped = getattr(g, "scoped_session", None)
    if scoped:
        owner_user_id = str(scoped.get("user_id") or "")
    if not owner_user_id and session_id:
        try:
            from panel import ownership
            row = ownership.session_owner(str(Path(STATE_DIR) / "panel.db"), "opencode", session_id)
            if row:
                owner_user_id = str(row.get("owner_user_id") or "")
        except Exception:
            pass
    presence = {
        "clientId": str(data.get("clientId") or "")[:128],
        "owner_user_id": owner_user_id,
        "visible": bool(data.get("visible")),
        "focused": bool(data.get("focused")),
        "sessionId": session_id,
        "lastInteractionAt": int(data.get("lastInteractionAt") or 0),
        "at": int(time.time() * 1000),
    }
    store.meta_set("presence", json.dumps(presence, ensure_ascii=False, separators=(",", ":")))
    store.meta_set("watcher_seen_at", str(int(time.time())))
    return jsonify({"ok": True})


@bp.get("/api/agent-inbox/bridge/presence")
def api_agent_inbox_bridge_presence_get():
    try:
        return jsonify(json.loads(_store().meta_get("presence", "{}")))
    except json.JSONDecodeError:
        return jsonify({})
