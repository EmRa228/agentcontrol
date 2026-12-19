"""Versioned scoped Fleet launch endpoints (multi-user)."""

from __future__ import annotations

import time
from pathlib import Path

from flask import Blueprint, Response, g, jsonify, redirect, request

from . import _live
from panel import ownership
from panel.agents.opencode_v2 import OpenCodeError, project_ref
from panel.agents.watcher import opencode_client

bp = Blueprint("scoped", __name__)


def install(panel_app):
    _live.install(globals(), panel_app)


def _db_path() -> str:
    return str(Path(STATE_DIR) / "panel.db")


def _canonical_project(directory: str) -> tuple[str, str] | None:
    try:
        target = Path(directory).expanduser().resolve(strict=True)
    except (OSError, RuntimeError):
        return None
    if not target.is_dir():
        return None
    best: tuple[str, Path] | None = None
    for folder in list_folders():
        try:
            root = Path(str(folder.get("path") or "")).resolve(strict=True)
        except (OSError, RuntimeError):
            continue
        if target == root or root in target.parents:
            if best is None or len(root.parts) > len(best[1].parts):
                best = (str(folder.get("name") or root.name), root)
    if best is not None:
        return best[0], str(target)
    try:
        install_root = Path(INSTALL_DIR).resolve(strict=True)
    except (OSError, RuntimeError):
        install_root = None
    if install_root is not None and (target == install_root or install_root in target.parents):
        return install_root.name, str(target)
    return None


def _fleet_auth() -> bool:
    if request.headers.get("X-AgentControl-Fleet", "").strip() != "1":
        return False
    if auth_enabled() and not (panel_session_ok() or resolve_actor()):
        return False
    return True


def _resolve_issue_target(data: dict) -> tuple[str, str, str, str] | None:
    """Return (directory, project_id, project_name, session_id)."""
    session_id = str(data.get("session_id") or data.get("sessionId") or "").strip()
    project_name = str(data.get("project_name") or data.get("project") or "").strip()
    project_id = str(data.get("project_id") or data.get("projectId") or "").strip()
    directory = ""
    if session_id:
        try:
            client = opencode_client(CFG)
            session = client.get_session(session_id)
        except Exception:
            return None
        location = session.get("location") if isinstance(session.get("location"), dict) else {}
        directory = str(location.get("directory") or "")
        if not directory:
            return None
        resolved = _canonical_project(directory)
        if not resolved:
            return None
        project_name, canonical = resolved
        if project_name != str(data.get("project_name") or project_name) and str(data.get("project_name") or ""):
            # Fleet may use a different display project name; directory is authoritative.
            project_name = resolved[0]
        return canonical, project_ref(canonical), project_name, session_id
    if not project_name:
        return None
    path = folder_path(project_name)
    if not path:
        # Accept a canonical directory only if it resolves inside scan_root.
        candidate = Path(str(data.get("directory") or ""))
        if not str(candidate):
            return None
        resolved = _canonical_project(str(candidate))
        if not resolved:
            return None
        project_name, canonical = resolved
        return canonical, project_ref(canonical), project_name, ""
    resolved = _canonical_project(str(path))
    if not resolved:
        return None
    project_name, canonical = resolved
    return canonical, project_ref(canonical), project_name, ""


@bp.get("/api/fleet/scoped-launch/capabilities")
def api_fleet_scoped_capabilities():
    if not _fleet_auth():
        return jsonify({"error": "unauthorized"}), 401
    return jsonify({"version": 1, "supported": True, "cookie": "ac_scoped", "max_ttl_seconds": 60})


@bp.post("/api/fleet/scoped-launch/issue")
def api_fleet_scoped_issue():
    if not _fleet_auth():
        return jsonify({"error": "unauthorized"}), 401
    data = request.get_json(silent=True) or {}
    if not isinstance(data, dict) or not data.get("grant_id") or not data.get("user_id"):
        return jsonify({"error": "grant_id and user_id are required"}), 400
    target = _resolve_issue_target(data)
    if target is None:
        return jsonify({"error": "project or session is unavailable", "code": "session_out_of_scope"}), 404
    directory, computed_project, project_name, session_id = target
    expires_raw = float(data.get("expires_at") or 0)
    if expires_raw > 1e12:
        expires_raw /= 1000.0
    now = time.time()
    if expires_raw <= now - 2 or expires_raw > now + 75:
        return jsonify({"error": "invalid launch expiry"}), 400
    token = ownership.create_launch_grant(
        _db_path(),
        grant_id=str(data["grant_id"]),
        user_id=str(data["user_id"]),
        project_id=str(data.get("project_id") or computed_project),
        directory=directory,
        session_id=session_id,
        ttl_seconds=max(1.0, expires_raw - now),
    )
    return jsonify({"ok": True, "launch_path": "/api/fleet/scoped-launch/redeem?token=" + token, "project": project_name, "project_id": str(data.get("project_id") or computed_project), "session_id": session_id})


@bp.get("/api/fleet/scoped-launch/redeem")
def api_fleet_scoped_redeem():
    if auth_enabled() and request.cookies.get(SESSION_COOKIE):
        return Response("Close the direct panel login or use a separate browser context for scoped Fleet access.", status=409, content_type="text/plain")
    token = str(request.args.get("token") or "")
    grant = ownership.consume_launch_grant(_db_path(), token)
    if not grant:
        return Response("This OpenCode link expired. Open the project from Fleet again.", status=401, content_type="text/plain")
    if auth_enabled() and panel_totp.totp_enabled() and not opencode_sso_with_totp():
        return Response("Panel sign-in is required for this deployment.", status=401, content_type="text/plain")
    session_token = ownership.create_scoped_session(_db_path(), grant)
    path = opencode_panel.opencode_public_path(grant["directory"], grant.get("session_id") or None, request.host_url)
    response = redirect(path, code=302)
    response.set_cookie(
        "ac_scoped", session_token, max_age=12 * 3600, httponly=True, samesite="Lax",
        secure=request.is_secure, path="/",
    )
    response.headers["Cache-Control"] = "no-store"
    response.headers["Referrer-Policy"] = "no-referrer"
    return response


@bp.post("/api/fleet/scoped-launch/revoke")
def api_fleet_scoped_revoke():
    if not _fleet_auth():
        return jsonify({"error": "unauthorized"}), 401
    data = request.get_json(silent=True) or {}
    removed = 0
    if isinstance(data, dict) and data.get("grant_id"):
        removed = ownership.revoke_grant(_db_path(), str(data["grant_id"]))
    elif isinstance(data, dict) and data.get("user_id"):
        removed = ownership.revoke_user(_db_path(), str(data["user_id"]))
    else:
        return jsonify({"error": "user_id or grant_id required"}), 400
    return jsonify({"ok": True, "revoked": removed})
