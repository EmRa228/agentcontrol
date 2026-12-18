"""Backup status, history, manual runs and settings (admin)."""

from __future__ import annotations

import subprocess
import threading
import time
from pathlib import Path

from flask import Blueprint, jsonify, request

from . import _live

bp = Blueprint("backup", __name__)


def install(panel_app):
    _live.install(globals(), panel_app)


_BACKUP_THREAD_LOCK = threading.Lock()


def _run_backup_job(kind: str) -> tuple[dict, int]:
    """Start scripts/backup.py in the background; return immediately."""
    if backup_mod.backup_running(STATE_DIR) or not _BACKUP_THREAD_LOCK.acquire(blocking=False):
        return {"error": "a backup job is already running"}, 409

    def _job() -> None:
        try:
            python = INSTALL_DIR / "venv" / "bin" / "python"
            if not python.is_file():
                python = INSTALL_DIR / "venv" / "bin" / "python3"
            if not python.is_file():
                import sys

                python = Path(sys.executable)
            cmd = [str(python), str(INSTALL_DIR / "scripts" / "backup.py"), "run"]
            if kind == "maintain":
                cmd.append("--maintain")
            elif kind == "verify":
                cmd.append("--verify-only")
            subprocess.run(cmd, capture_output=True, text=True, timeout=4 * 3600)
        except Exception:  # noqa: BLE001
            pass
        finally:
            _BACKUP_THREAD_LOCK.release()

    threading.Thread(target=_job, name=f"backup-{kind}", daemon=True).start()
    return {"started": kind}, 202


def apply_backup_schedule() -> None:
    """Rewrite the systemd timer drop-ins from the current config."""
    cfg = backup_mod.normalize_backup(CFG.get("backup"))
    backup_mod.apply_schedule(
        str(cfg.get("schedule") or ""),
        str(cfg.get("maintain_schedule") or ""),
        str(cfg.get("timezone") or ""),
        verify_schedule=str(cfg.get("verify_schedule") or ""),
    )


def _save_backup_settings(payload: dict) -> tuple[dict, int]:
    payload = dict(payload)
    current = backup_mod.normalize_backup(CFG.get("backup"))
    incoming_restic = dict(payload.get("restic") or {})
    # A masked password means "unchanged" — keep the real one.
    if incoming_restic.get("password") in {"********", "", None}:
        incoming_restic.pop("password", None)
    payload["restic"] = incoming_restic
    for key, value in payload.items():
        if key in {"databases", "restic"} and isinstance(value, dict) and isinstance(current.get(key), dict):
            current[key].update(value)
        else:
            current[key] = value
    if incoming_restic:
        current["restic"] = {**(current.get("restic") or {}), **incoming_restic}
    problems = backup_mod.validate_backup(current)
    if problems:
        return {"error": "; ".join(problems)}, 400
    save_config_patch({"backup": current})
    schedule_error = None
    timer_error = None
    try:
        apply_backup_schedule()
    except Exception as exc:  # noqa: BLE001
        schedule_error = str(exc)
        audit_log.record(STORE, "backup.settings", target="backup", detail=f"schedule update failed: {exc}")
    try:
        backup_mod.set_timers_enabled(bool(current.get("enabled", True)))
    except Exception as exc:  # noqa: BLE001
        timer_error = str(exc)
        audit_log.record(STORE, "backup.settings", target="backup", detail=f"timer update failed: {exc}")
    audit_log.record(
        STORE, "backup.settings", target="backup",
        detail={"schedule": current.get("schedule"), "maintain": current.get("maintain_schedule"),
                "verify": current.get("verify_schedule")},
    )
    if schedule_error or timer_error:
        failed = "; ".join(part for part in (
            f"schedule update failed: {schedule_error}" if schedule_error else "",
            f"timer update failed: {timer_error}" if timer_error else "",
        ) if part)
        return {"ok": False, "error": f"Backup saved, but {failed}",
                "backup": backup_mod.backup_public_view(current)}, 500
    return {"ok": True, "backup": backup_mod.backup_public_view(current)}, 200


# -- endpoints ------------------------------------------------------------------

@bp.get("/api/backup")
def api_backup():
    cfg = backup_mod.normalize_backup(CFG.get("backup"))
    status = backup_mod.load_backup_status(STATE_DIR)
    return jsonify(
        {
            "config": backup_mod.backup_public_view(cfg),
            "status": status,
            "timer": backup_mod.timer_state(),
            "problems": backup_mod.validate_backup(cfg),
            "databases": backup_mod.discover_databases(cfg),
        }
    )


@bp.get("/api/backup/history")
def api_backup_history():
    limit = min(100, max(1, int(request.args.get("limit", 30))))
    return jsonify({"runs": STORE.backup_runs_list(limit)})


@bp.post("/api/backup/run")
def api_backup_run():
    body = request.get_json(silent=True) or {}
    kind = str(body.get("kind") or "daily")
    if kind not in {"daily", "maintain", "verify"}:
        return jsonify({"error": "kind must be daily | maintain | verify"}), 400
    result, code = _run_backup_job(kind)
    if code == 202:
        audit_log.record(STORE, "backup.run", target="backup", detail={"kind": kind})
    return jsonify(result), code


@bp.post("/api/backup/settings")
def api_backup_settings():
    body = request.get_json(silent=True) or {}
    result, code = _save_backup_settings(body)
    return jsonify(result), code


@bp.post("/api/backup/test-alert")
def api_backup_test_alert():
    NOTIFIER.notify(
        "backup", "warning", "Backup test alert", "This is a test of the backup alert channel.",
        key=f"backup:test:{int(time.time())}", force=True,
    )
    audit_log.record(STORE, "backup.test_alert", target="backup")
    return jsonify({"ok": True})
