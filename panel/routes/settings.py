"""Route group: settings."""

import hashlib
import json
import re
import threading

from flask import Blueprint

from . import _live

bp = Blueprint("settings", __name__)

_SETTINGS_SYNC_LOCK = threading.Lock()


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
            **integration_flags(),
            "cursor_bridge": public_bridge_settings(),
            "totp": panel_totp.public_totp_status(socket.gethostname()),
            "opencode": opencode_panel.opencode_status(CFG, STATE_DIR, read_panel_password()) if integration_flags()["opencode_enabled"] else {},
        }
    )


@bp.get('/api/settings/flags')
def api_get_flags():
    return jsonify(integration_flags())


@bp.post("/api/settings/flags")
def api_settings_flags():
    data = request.get_json(silent=True) or {}
    if not isinstance(data, dict) or not data or any(
        k not in integration_flags() or type(v) is not bool for k, v in data.items()
    ):
        return jsonify(error="Expected boolean integration flags"), 400
    patch = data
    save_config_patch(patch)
    try:
        audit_log.record(STORE, "settings.flags", detail=patch)
    except Exception:
        pass
    return jsonify({"ok": True, **integration_flags()})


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
    if data.get("restart_serve") and not integration_flags()["opencode_enabled"]:
        return jsonify(error="Integration disabled in Settings", code="integration_disabled"), 409
    secrets = opencode_panel.save_secrets(CFG, data)
    if data.get("restart_serve"):
        try:
            with releases.exclusive(STATE_DIR):
                result=opencode_panel.start_serve_process(CFG,STATE_DIR,serve_password_for_panel(),force=True)
                if not result.get('ok'):return jsonify(error='Restart failed'),503
        except OSError:return jsonify(error='Service busy'),409
    return jsonify({"ok": True, "secrets": secrets})


# -- fleet settings sync ----------------------------------------------------

MODEL_STORE_FILE = "opencode-model-store.json"


def _model_store_path():
    from pathlib import Path

    return Path(str(STATE_DIR)) / MODEL_STORE_FILE


def _read_opencode_config() -> dict:
    import json

    from pathlib import Path

    path = opencode_panel.global_config_file(CFG)
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError, json.JSONDecodeError):
        return {}


def _read_model_store() -> dict:
    import json

    try:
        return json.loads(_model_store_path().read_text(encoding="utf-8"))
    except (OSError, ValueError, json.JSONDecodeError):
        return {}


@bp.get("/api/settings/sync")
def api_settings_sync_export():
    """Full OpenCode settings blob for Fleet-based cross-server sync (admin)."""
    if request.args.get('capabilities')=='1':return jsonify(version=2,enabled=integration_flags()['opencode_enabled'])
    payload = {
        'enabled':integration_flags()['opencode_enabled'],
        "version": 2,
        "opencode_secrets": opencode_panel.load_secrets(CFG),
        "opencode_json": _read_opencode_config(),
        "model_store": _read_model_store(),
        "opencode_credentials": [],
    }
    try:
        payload["opencode_credentials"] = opencode_panel.list_credentials(CFG, read_panel_password())
    except Exception as exc:  # noqa: BLE001
        payload["opencode_credentials_error"] = str(exc)
    return jsonify(payload)


@bp.post("/api/settings/sync")
def api_settings_sync_apply():
    """Apply a shared settings blob from Fleet (admin), idempotent per request_id."""
    from pathlib import Path

    data = request.get_json(silent=True) or {}
    if not isinstance(data, dict):
        return jsonify(error="Invalid request"), 400
    if data.get("restart_serve") and not integration_flags()["opencode_enabled"]:
        return jsonify(error="Integration disabled in Settings", code="integration_disabled"), 409
    request_id = data.get("request_id")
    if request_id is not None and (not isinstance(request_id, str) or not re.fullmatch(r"[a-f0-9]{32}", request_id)):
        return jsonify(error="Invalid request ID"), 400
    requested = [
        component for component, value in (
            ("opencode_secrets", data.get("opencode_secrets")),
            ("opencode_json", data.get("opencode_json")),
            ("model_store", data.get("model_store")),
            ("opencode_credentials", data.get("opencode_credentials")),
        ) if value
    ]
    if data.get("restart_serve"):
        requested.append("restart_serve")
    with _SETTINGS_SYNC_LOCK:
        errors: list[str] = []
        meta_key = f"sync_applied:{request_id}" if request_id else None
        hash_key = f"sync_payload:{request_id}" if request_id else None
        payload_hash = hashlib.sha256(
            json.dumps({k: v for k, v in data.items() if k != "request_id"}, sort_keys=True, separators=(",", ":")).encode()
        ).hexdigest() if request_id else ""
        applied: list[str] = []
        if meta_key:
            try:
                previous_hash = STORE.meta_get(hash_key, "")
                if previous_hash and previous_hash != payload_hash:
                    return jsonify(error="Request ID already used for different settings"), 409
                if not previous_hash:
                    STORE.meta_set(hash_key, payload_hash)
                previous = json.loads(STORE.meta_get(meta_key, "[]"))
                if isinstance(previous, list):
                    applied = [str(item) for item in previous if isinstance(item, str)]
            except (TypeError, ValueError):
                applied = []

        def mark_applied(component: str) -> None:
            if component not in applied:
                applied.append(component)
            if meta_key:
                try:
                    STORE.meta_set(meta_key, json.dumps(applied))
                except Exception:  # noqa: BLE001
                    pass

        def already(component: str) -> bool:
            return component in applied

        secrets = data.get("opencode_secrets")
        if isinstance(secrets, dict) and secrets and not already("opencode_secrets"):
            try:
                opencode_panel.save_secrets(CFG, secrets)
                mark_applied("opencode_secrets")
            except Exception as exc:  # noqa: BLE001
                errors.append(f"opencode_secrets: {exc}")
        opencode_json = data.get("opencode_json")
        if isinstance(opencode_json, dict) and opencode_json and not already("opencode_json"):
            path = opencode_panel.global_config_file(CFG)
            try:
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(json.dumps(opencode_json, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
                path.chmod(0o600)
                mark_applied("opencode_json")
            except OSError as exc:
                errors.append(f"opencode_json: {exc}")
        model_store = data.get("model_store")
        if isinstance(model_store, dict) and model_store and not already("model_store"):
            store_path = _model_store_path()
            try:
                store_path.parent.mkdir(parents=True, exist_ok=True)
                store_path.write_text(json.dumps(model_store, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
                store_path.chmod(0o600)
                mark_applied("model_store")
            except OSError as exc:
                errors.append(f"model_store: {exc}")
        credentials = data.get("opencode_credentials")
        if isinstance(credentials, list) and credentials and not already("opencode_credentials"):
            try:
                result = opencode_panel.apply_credentials(CFG, read_panel_password(), credentials)
                credential_errors = result.get("errors") or []
                if (result.get("created") or result.get("activated") or result.get("skipped")) and not credential_errors:
                    mark_applied("opencode_credentials")
                for detail in credential_errors:
                    errors.append(f"opencode_credentials: {detail}")
            except Exception as exc:  # noqa: BLE001
                errors.append(f"opencode_credentials: {exc}")
        if data.get("restart_serve") and not already("restart_serve") and not errors:
            try:
                with releases.exclusive(STATE_DIR):
                    result = opencode_panel.start_serve_process(CFG, STATE_DIR, serve_password_for_panel(), force=True)
                    if not result.get("ok"):
                        raise ValueError("Restart failed")
                mark_applied("restart_serve")
            except Exception as exc:  # noqa: BLE001
                errors.append(f"restart_serve: {exc}")
        reported = [component for component in applied if component in requested]
        audit_log.record(STORE, "settings.sync", target="opencode",
                         detail={"applied": reported, "error_count": len(errors), "request_id": request_id})
        code = 200 if reported and not errors else (207 if reported else 400)
        return jsonify({"ok": bool(reported) and not errors, "applied": reported, "errors": errors}), code


@bp.get("/api/opencode/model-store")
def api_model_store_get():
    return jsonify({"model_store": _read_model_store()})


@bp.post("/api/opencode/model-store")
def api_model_store_put():
    data = request.get_json(silent=True) or {}
    store = data.get("model_store")
    if not isinstance(store, dict):
        return jsonify({"error": "model_store must be an object"}), 400
    path = _model_store_path()
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(store, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        path.chmod(0o600)
    except OSError as exc:
        return jsonify({"error": str(exc)}), 500
    audit_log.record(STORE, "opencode.model_store", target="opencode")
    return jsonify({"ok": True})


@bp.post("/api/settings/opencode/remote/refresh")
def api_settings_opencode_remote_refresh():
    if not integration_flags()["opencode_enabled"]:
        return jsonify(error="Integration disabled in Settings", code="integration_disabled"), 409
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
    if data.get("restart_serve") and not integration_flags()["opencode_enabled"]:
        return jsonify(error="Integration disabled in Settings", code="integration_disabled"), 409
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
        try:
            with releases.exclusive(STATE_DIR):
                ensure=opencode_panel.start_serve_process(CFG,STATE_DIR,serve_password_for_panel(),force=True)
        except OSError:return jsonify(error='Service busy'),409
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
