"""Route group: settings."""

import re

from flask import Blueprint

from . import _live

bp = Blueprint("settings", __name__)


def install(panel_app):
    _live.install(globals(), panel_app)


@bp.get("/api/models")
def api_models():
    return jsonify({"models": list_agent_models()})


@bp.get("/api/settings")
def api_settings():
    return jsonify(
        {
            "default_model": CFG.get("default_model") or "",
            "idle_hours": round(CFG["idle_release_seconds"] / 3600, 1),
            "scan_root": CFG["scan_root"],
            "port": CFG["port"],
            "api_key_set": bool(read_api_key()),
            "cursor_enabled": CFG.get("cursor_enabled", True) not in {False, "false", "0", 0, "False"},
            "opencode_enabled": CFG.get("opencode_enabled", True) not in {False, "false", "0", 0, "False"},
            "cursor_bridge": public_bridge_settings(),
            "totp": panel_totp.public_totp_status(socket.gethostname()),
            "opencode": opencode_panel.opencode_status(CFG, STATE_DIR, read_panel_password()),
        }
    )


@bp.post("/api/settings/flags")
def api_settings_flags():
    data = request.get_json(silent=True) or {}
    patch = {}
    for key in ("cursor_enabled", "opencode_enabled"):
        if key in data:
            patch[key] = bool(data[key])
    if not patch:
        return jsonify({"error": "no flags"}), 400
    save_config_patch(patch)
    try:
        audit_log.record(STORE, "settings.flags", detail=patch)
    except Exception:
        pass
    return jsonify({"ok": True, **patch})


@bp.get("/api/settings/bridge")
def api_settings_bridge_get():
    return jsonify(public_bridge_settings())


@bp.post("/api/settings/bridge")
def api_settings_bridge_save():
    data = request.get_json(silent=True) or {}
    try:
        settings = save_bridge_from_panel(data)
    except (ValueError, OSError) as exc:
        return jsonify({"error": str(exc)}), 400
    return jsonify({"ok": True, "cursor_bridge": public_bridge_settings(), "endpoint": settings.endpoint})


@bp.post("/api/settings/bridge/test")
def api_settings_bridge_test():
    api_key = read_api_key()
    result = test_cursor_bridge(api_key=api_key)
    status = 200 if result.get("ok") else 502
    return jsonify(result), status


@bp.post("/api/settings/model")
def api_settings_model():
    data = request.get_json(silent=True) or {}
    model = str(data.get("model", "")).strip()
    save_config_patch({"default_model": model})
    return jsonify({"ok": True, "default_model": model})


@bp.get("/api/settings/opencode")
def api_settings_opencode_get():
    return jsonify(
        {
            "status": opencode_panel.opencode_status(CFG, STATE_DIR, read_panel_password()),
            "secrets": opencode_panel.public_secrets(opencode_panel.load_secrets(CFG)),
        }
    )


@bp.post("/api/settings/opencode")
def api_settings_opencode_save():
    data = request.get_json(silent=True) or {}
    secrets = opencode_panel.save_secrets(CFG, data)
    if data.get("restart_serve"):
        opencode_panel.start_serve_process(
            CFG, STATE_DIR, serve_password_for_panel(), force=True
        )
    return jsonify({"ok": True, "secrets": secrets})


@bp.post("/api/settings/opencode/remote/refresh")
def api_settings_opencode_remote_refresh():
    result = opencode_panel.try_refresh_remote_url(CFG, STATE_DIR, read_panel_password())
    code = 200 if result.get("ok") else 502
    return jsonify(result), code


@bp.get("/api/settings/opencode/network")
def api_settings_opencode_network_get():
    import opencode_network

    return jsonify(opencode_network.status(CFG))


@bp.post("/api/settings/opencode/network")
def api_settings_opencode_network_save():
    import opencode_network

    data = request.get_json(silent=True) or {}
    try:
        mode = opencode_network.normalize_mode(data.get("mode"))
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400

    bridge_ip = str(data.get("bridge_ip") or opencode_network.DEFAULT_BRIDGE_IP).strip()
    if mode == "bridge" and not re.match(r"^[0-9a-fA-F.:]+$", bridge_ip):
        return jsonify({"error": "invalid bridge IP"}), 400
    raw_domains = data.get("domains")
    if isinstance(raw_domains, str):
        raw_domains = [d.strip() for d in raw_domains.split(",") if d.strip()]
    domains = [str(d).strip() for d in (raw_domains or opencode_network.DEFAULT_DOMAINS) if str(d).strip()]

    updates = {
        opencode_network.CONFIG_KEY_MODE: mode,
        opencode_network.CONFIG_KEY_BRIDGE_IP: bridge_ip,
        opencode_network.CONFIG_KEY_DOMAINS: domains,
    }
    save_config_patch(updates)
    settings = opencode_network.get_settings({**CFG, **updates})
    try:
        applied = opencode_network.apply_mode(CFG, settings)
    except OSError as exc:
        return jsonify({"error": str(exc)}), 500
    if not applied.get("ok"):
        return jsonify({"error": applied.get("hosts", {}).get("error") or "failed to apply"}), 500
    audit_log.record(STORE, "opencode.network", detail={"mode": mode, "bridge_ip": bridge_ip})

    restarted = False
    if data.get("restart_serve"):
        opencode_panel.kill_serve_process(STATE_DIR)
        ensure = opencode_panel.ensure_serve(CFG, STATE_DIR, read_panel_password())
        restarted = bool(ensure.get("ok"))
        if not restarted:
            return jsonify(
                {
                    "error": "serve did not come back healthy",
                    "ensure": ensure,
                    "network": opencode_network.status(CFG),
                }
            ), 503
    return jsonify({"ok": True, "mode": mode, "restarted": restarted, "network": opencode_network.status(CFG)})


@bp.post("/api/settings/opencode/network/test")
def api_settings_opencode_network_test():
    import opencode_network

    report = opencode_network.test_routes(CFG)
    return jsonify({"ok": bool(report.get("winner")), "report": report})


@bp.get("/api/settings/totp")
def api_settings_totp_get():
    host = socket.gethostname()
    return totp_json(panel_totp.public_totp_status(host))


@bp.post("/api/settings/totp/begin")
def api_settings_totp_begin():
    # Generates a pending secret and returns a scannable QR code. The current
    # authenticator (if any) stays active until the code is verified.
    return totp_json(panel_totp.begin_totp_setup(socket.gethostname()))


@bp.post("/api/settings/totp/enable")
def api_settings_totp_enable():
    data = request.get_json(silent=True) or {}
    code = str(data.get("code", ""))
    fallback = str(data.get("secret", "")).strip()
    ok, err = panel_totp.enable_pending_totp(code, fallback)
    if not ok:
        return jsonify({"error": err or "invalid code"}), 400
    # A change to the second factor invalidates existing browser sessions so they
    # must re-authenticate with the new factor configuration.
    SESSIONS.revoke_all()
    resp = jsonify(
        {
            "ok": True,
            "totp": panel_totp.public_totp_status(socket.gethostname()),
            "reauthentication_required": True,
        }
    )
    return clear_session_cookie(resp)


@bp.post("/api/settings/totp/rotate")
def api_settings_totp_rotate():
    # Only creates a new pending secret, so rotating never locks the panel out
    # before the new secret has been verified.
    return totp_json(panel_totp.rotate_totp_secret(socket.gethostname()))


@bp.post("/api/settings/totp/disable")
def api_settings_totp_disable():
    panel_totp.disable_totp()
    SESSIONS.revoke_all()
    resp = jsonify(
        {
            "ok": True,
            "totp": panel_totp.public_totp_status(socket.gethostname()),
            "reauthentication_required": True,
        }
    )
    return clear_session_cookie(resp)
