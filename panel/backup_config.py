"""Backup configuration: defaults, validation, masking and systemd timer wiring.

The backup feature is host-native: DB dumps via ``docker exec`` (no runner
image to build) plus host ``restic``. Configuration lives in a nested
``backup:`` section of ``config.yaml``.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import tempfile
from pathlib import Path
from typing import Any

DEFAULT_BACKUP: dict[str, Any] = {
    "enabled": True,
    "schedule": "*-*-* 02:15:00",
    "maintain_schedule": "Sun *-*-* 04:30:00",
    "verify_schedule": "Sun *-*-* 05:00:00",
    "timezone": "",  # systemd timer timezone, e.g. Asia/Tehran (empty = server TZ)
    "dump_dir": "/var/backups/agentcontrol",
    "keep_dumps_days": 7,
    "require_databases": False,
    "alert_on_failure": True,
    "healthcheck_url": "",
    "databases": {
        "auto_discover": True,
        "containers": [],  # explicit container list overrides discovery
        "skip": [],
        "include_redis": False,  # opt-in: Redis is usually cache/ephemeral state
        "image_substrings": ["postgres", "pgvector", "mariadb", "mysql", "mongo", "redis"],
    },
    "restic": {
        "repository": "",
        "password": "",
        "env_file": "",  # optional /etc/agentcontrol/backup.env with RESTIC_*/AWS_* vars
        "paths": [
            "/etc",
            "/opt",
            "/root",
            "/srv",
            "/var/backups/agentcontrol",
            "/var/lib/docker/volumes",
            "/etc/agentcontrol",
        ],
        "excludes_file": "",
        "keep_last": 1,
        "keep_daily": 7,
        "keep_within_weekly": "30d",
        "keep_within_monthly": "90d",
        "maintain_check_mode": "none",  # none | metadata | subset
        "maintain_check_subset": "0.2%",
        "verify_mode": "snapshots",  # none | snapshots | subset
        "verify_subset": "0.2%",
    },
}

STATUS_FILE = "backup-status.json"
STATUS_MAX_AGE = 3 * 86400  # seconds without a run before the health check warns

_CONTAINER_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$")
_CALENDAR_RE = re.compile(r"^[*0-9A-Za-z][*0-9A-Za-z :.,/-]{1,120}$")
_TZ_RE = re.compile(r"^[A-Za-z][A-Za-z0-9_+\-/]{0,64}$")


def normalize_backup(raw: Any) -> dict[str, Any]:
    """Merge a raw ``backup:`` config value over :data:`DEFAULT_BACKUP`."""
    merged = json.loads(json.dumps(DEFAULT_BACKUP))  # deep copy without imports
    if not isinstance(raw, dict):
        return merged
    for key, value in raw.items():
        if key in {"databases", "restic"} and isinstance(value, dict):
            merged[key].update(value)
        elif key in merged:
            merged[key] = value
    return merged


def backup_public_view(backup_cfg: dict[str, Any]) -> dict[str, Any]:
    """Return a copy with secrets masked so it can be shown over the API."""
    public = json.loads(json.dumps(backup_cfg))
    restic = public.get("restic") or {}
    if restic.get("password"):
        restic["password"] = "********"
    if restic.get("env_file"):
        restic["env_file"] = str(restic["env_file"])
    for name in ("healthcheck_url",):
        if public.get(name):
            public[name] = re.sub(r"([?&](?:key|token|uuid|id)=)[^&]*", r"\1***", str(public[name]))
    return public


def validate_backup(backup_cfg: dict[str, Any]) -> list[str]:
    problems: list[str] = []
    for name in ("schedule", "maintain_schedule", "verify_schedule"):
        value = str(backup_cfg.get(name) or "")
        if value and not _CALENDAR_RE.match(value):
            problems.append(f"backup.{name}: invalid systemd calendar spec")
    tz = str(backup_cfg.get("timezone") or "")
    if tz and not _TZ_RE.match(tz):
        problems.append("backup.timezone: invalid timezone identifier")
    dump_dir = str(backup_cfg.get("dump_dir") or "")
    if dump_dir and not dump_dir.startswith("/"):
        problems.append("backup.dump_dir: must be an absolute path")
    keep = backup_cfg.get("keep_dumps_days")
    if not isinstance(keep, int) or keep < 1 or keep > 365:
        problems.append("backup.keep_dumps_days: must be an integer between 1 and 365")
    containers = (backup_cfg.get("databases") or {}).get("containers") or []
    for name in containers:
        if not _CONTAINER_RE.match(str(name)):
            problems.append(f"backup.databases.containers: invalid container name {name!r}")
    restic = backup_cfg.get("restic") or {}
    repo = str(restic.get("repository") or "")
    if repo and not re.match(r"^(s3:|sftp:|rest:|/)", repo):
        problems.append("backup.restic.repository: only s3:/sftp:/rest:/local paths are supported")
    env_file = str(restic.get("env_file") or "")
    if env_file and not env_file.startswith("/"):
        problems.append("backup.restic.env_file: must be an absolute path")
    check_mode = str(restic.get("maintain_check_mode") or "none")
    if check_mode not in {"none", "metadata", "subset"}:
        problems.append("backup.restic.maintain_check_mode: use none | metadata | subset")
    verify_mode = str(restic.get("verify_mode") or "snapshots")
    if verify_mode not in {"none", "snapshots", "subset"}:
        problems.append("backup.restic.verify_mode: use none | snapshots | subset")
    if not backup_cfg.get("enabled"):
        return problems
    if not repo and not env_file:
        problems.append("backup: restic.repository or restic.env_file is required when enabled")
    return problems


# -- status file ---------------------------------------------------------------

def status_path(state_dir: str | Path) -> Path:
    return Path(state_dir) / STATUS_FILE


def load_backup_status(state_dir: str | Path) -> dict[str, Any]:
    try:
        data = json.loads(status_path(state_dir).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def backup_running(state_dir: str | Path) -> bool:
    """Check the cross-process backup flock without altering the running job."""
    import fcntl
    path = Path(state_dir) / "backup.lock.flock"
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a") as handle:
        try:
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return True
        fcntl.flock(handle, fcntl.LOCK_UN)
    return False


def backup_check(status: dict[str, Any], *, enabled: bool, now: float | None = None, configured: bool = True) -> dict[str, Any]:
    """Health decision table for daily backup, independent of verify/maintain."""
    now = time_now(now)
    if not enabled:
        return {"key": "backup", "status": "info", "message": "backup disabled", "value": None, "reason": "backup_disabled", "enabled": False, "configured": bool(configured)}
    if not configured:
        return {"key": "backup", "status": "info", "message": "backup not configured", "value": None, "reason": "backup_unconfigured", "enabled": True, "configured": False}
    if not status:
        return {"key": "backup", "status": "warning", "message": "no backup has run yet", "value": None, "reason": "backup_no_run", "enabled": True, "configured": True}
    running = status.get("running") if isinstance(status.get("running"), dict) else None
    if running and now - float(running.get("last_run_ts") or 0) > 10800:
        return {"key": "backup", "status": "critical", "message": "Backup job stalled", "value": None, "reason": "backup_stalled", "enabled": True, "configured": True}
    if "daily" in status:
        daily = status.get("daily") if isinstance(status.get("daily"), dict) else {}
        result = daily.get("last_result") if isinstance(daily.get("last_result"), dict) else None
        last_success = daily.get("last_success")
        if not last_success and result and result.get("status") == "ok":
            last_success = result.get("last_run_ts")
    else:
        daily = {}
        result = status if status.get("kind", "daily") == "daily" else None
        last_success = status.get("last_run_ts") if result and result.get("status") == "ok" else None
    if running and running.get("kind", "daily") == "daily":
        return {"key": "backup", "status": "info", "message": "backup running", "value": None, "reason": "backup_running", "enabled": True, "configured": True}
    if result is None:
        return {"key": "backup", "status": "warning", "message": "No confirmed daily backup", "value": None, "reason": "backup_no_run", "enabled": True, "configured": True}
    result_status = str(result.get("status") or "unknown")
    if result_status in {"partial", "ok_with_errors"}:
        return {"key": "backup", "status": "warning", "message": "Incomplete daily backup", "value": None, "reason": "backup_incomplete", "enabled": True, "configured": True}
    if result_status == "running":
        return {"key": "backup", "status": "info", "message": "backup running", "value": None, "reason": "backup_running", "enabled": True, "configured": True}
    if result_status == "failed":
        detail = str(result.get("message") or "last backup failed")
        return {"key": "backup", "status": "critical", "message": f"last backup failed: {detail}", "value": None, "reason": "backup_failed", "enabled": True, "configured": True}
    if result_status != "ok":
        return {"key": "backup", "status": "warning", "message": "No confirmed daily backup", "value": None, "reason": "backup_no_run", "enabled": True, "configured": True}
    if not last_success:
        return {"key": "backup", "status": "warning", "message": "No confirmed daily backup", "value": None, "reason": "backup_no_run", "enabled": True, "configured": True}
    age = now - float(last_success)
    if age > STATUS_MAX_AGE:
        days = round(age / 86400, 1)
        return {"key": "backup", "status": "warning", "message": f"last backup was {days} days ago", "value": days, "reason": "backup_stale", "enabled": True, "configured": True}
    dbs = len(result.get("containers") or status.get("containers") or [])
    return {"key": "backup", "status": "ok", "message": f"last backup OK ({dbs} containers)", "value": None, "reason": "ok", "enabled": True, "configured": True}


def time_now(now: float | None = None) -> float:
    import time

    return time.time() if now is None else now


# -- systemd timer wiring -------------------------------------------------------

SYSTEMD_DIR = Path("/etc/systemd/system")


def systemd_root(systemd_dir: Path | None = None) -> Path:
    if systemd_dir is not None:
        return Path(systemd_dir)
    return Path(os.environ.get("AGENTCONTROL_TIMER_DIR") or "/etc/systemd/system")


def _write_timer_dropin(directory: Path, calendar: str, timezone: str) -> str:
    directory.mkdir(parents=True, exist_ok=True, mode=0o755)
    content = (
        "# Written by agentcontrol — do not edit (panel Settings → Backup)\n"
        "[Timer]\n"
        "OnCalendar=\n"
        f"OnCalendar={calendar}{(' ' + timezone) if timezone else ''}\n"
        "Persistent=true\n"
    )
    with tempfile.NamedTemporaryFile('w', dir=directory, prefix='.schedule-', delete=False, encoding='utf-8') as handle:
        temp = Path(handle.name)
        try:
            handle.write(content)
            handle.flush()
            os.fsync(handle.fileno())
            os.chmod(temp, 0o644)
        except Exception:
            temp.unlink(missing_ok=True)
            raise
    try:
        os.replace(temp, directory / "schedule.conf")
    finally:
        temp.unlink(missing_ok=True)
    return content


def apply_schedule(
    schedule: str,
    maintain_schedule: str,
    timezone: str = "",
    *,
    verify_schedule: str | None = None,
    systemd_dir: Path | None = None,
    daemon_reload: bool = True,
) -> dict[str, str]:
    """Write per-timer drop-ins without Unit= (which systemd ignores)."""
    base = systemd_root(systemd_dir)
    base.mkdir(parents=True, exist_ok=True)
    units = {
        "agentcontrol-backup.timer": (schedule, "schedule.conf"),
        "agentcontrol-backup-maintain.timer": (maintain_schedule, "schedule.conf"),
        "agentcontrol-backup-verify.timer": (verify_schedule or DEFAULT_BACKUP["verify_schedule"], "schedule.conf"),
    }
    # Old releases wrote maintain.conf inside the daily timer directory, where
    # systemd saw two Unit= targets and ignored the whole drop-in. Only remove
    # files that carry our ownership header.
    legacy = base / "agentcontrol-backup.timer.d" / "maintain.conf"
    if legacy.is_file() and _owned_dropin(legacy):
        legacy.unlink(missing_ok=True)
    written: dict[str, str] = {}
    for unit, (calendar, filename) in units.items():
        directory = base / f"{unit}.d"
        content = _write_timer_dropin(directory, calendar, timezone)
        written[f"{unit}.d/{filename}"] = content
    if daemon_reload and os.environ.get("PANEL_DISABLE_BACKGROUND") != "1" and shutil.which("systemctl"):
        _systemctl_checked(["systemctl", "daemon-reload"])
        _systemctl_checked(["systemctl", "try-restart", *units.keys()])
    return written


def _owned_dropin(path: Path) -> bool:
    try:
        first = path.read_text(encoding="utf-8").splitlines()[0]
    except (OSError, IndexError):
        return False
    return first.startswith("# Written by agentcontrol")


def _systemctl_checked(cmd: list[str]) -> None:
    try:
        result = subprocess.run(cmd, check=False, capture_output=True, text=True, timeout=30)
    except (OSError, subprocess.SubprocessError) as exc:
        raise RuntimeError(f"systemctl failed: {type(exc).__name__}") from exc
    if result.returncode:
        detail = (result.stderr or result.stdout or "").strip().splitlines()
        raise RuntimeError(f"systemctl {cmd[1]} failed: {detail[-1][:200] if detail else result.returncode}")


def remove_schedule_dropins(*, systemd_dir: Path | None = None) -> None:
    base = systemd_root(systemd_dir)
    for name in (
        "agentcontrol-backup.timer.d",
        "agentcontrol-backup-maintain.timer.d",
        "agentcontrol-backup-verify.timer.d",
    ):
        target = base / name
        if not target.is_dir():
            continue
        for path in target.iterdir():
            if path.is_file() and _owned_dropin(path):
                path.unlink(missing_ok=True)
        try:
            target.rmdir()
        except OSError:
            pass  # keep directory if foreign files remain


def set_timers_enabled(enabled: bool) -> None:
    """Enable/disable the backup timers (config-driven, admin UI)."""
    if os.environ.get("PANEL_DISABLE_BACKGROUND") == "1":
        return  # test process — never touch real systemd units
    systemctl = shutil.which("systemctl")
    if not systemctl:
        return
    action = ["enable", "--now"] if enabled else ["disable", "--now"]
    _systemctl_checked(
        [systemctl, *action, "agentcontrol-backup.timer", "agentcontrol-backup-maintain.timer",
         "agentcontrol-backup-verify.timer"]
    )


def timer_state() -> dict[str, Any]:
    """Best-effort readout of the installed backup timers for the UI."""
    state: dict[str, Any] = {"next_run": None, "next_maintain": None, "next_verify": None, "installed": False}
    systemctl = shutil.which("systemctl")
    if not systemctl:
        return state
    for name, key in (
        ("agentcontrol-backup.timer", "next_run"),
        ("agentcontrol-backup-maintain.timer", "next_maintain"),
        ("agentcontrol-backup-verify.timer", "next_verify"),
    ):
        try:
            result = subprocess.run(
                ["systemctl", "show", name, "--property=NextElapseUSecRealtime,LoadState", "--no-pager"],
                capture_output=True, text=True, timeout=5,
            )
        except (OSError, subprocess.SubprocessError):
            continue
        values = dict(
            line.split("=", 1) for line in result.stdout.splitlines() if "=" in line
        )
        if values.get("LoadState") == "loaded":
            state["installed"] = True
        raw = values.get("NextElapseUSecRealtime", "").strip()
        if raw and raw.isdigit() and int(raw) > 0:
            state[key] = int(raw) / 1_000_000
    return state


def container_env(container: str, name: str) -> str:
    """Read one env var from a docker container config (empty string if unset)."""
    try:
        result = subprocess.run(
            ["docker", "inspect", container, "--format", "{{range .Config.Env}}{{println .}}{{end}}"],
            capture_output=True, text=True, timeout=10,
        )
    except (OSError, subprocess.SubprocessError):
        return ""
    if result.returncode != 0:
        return ""
    for line in result.stdout.splitlines():
        if line.startswith(f"{name}="):
            return line.split("=", 1)[1]
    return ""


def container_image(container: str) -> str:
    try:
        result = subprocess.run(
            ["docker", "inspect", container, "--format", "{{.Config.Image}}"],
            capture_output=True, text=True, timeout=10,
        )
    except (OSError, subprocess.SubprocessError):
        return ""
    return (result.stdout or "").strip().lower() if result.returncode == 0 else ""


def discover_databases(backup_cfg: dict[str, Any], *, strict=False) -> list[dict[str, str]]:
    """Find running database containers and classify their dump engine."""
    dbs_cfg = backup_cfg.get("databases") or {}
    explicit = [str(c) for c in (dbs_cfg.get("containers") or []) if str(c).strip()]
    skip = {str(c) for c in (dbs_cfg.get("skip") or [])}
    include_redis = bool(dbs_cfg.get("include_redis", False))
    ignored: set[str] = set()
    substrings = [str(s).lower() for s in (dbs_cfg.get("image_substrings") or DEFAULT_BACKUP["databases"]["image_substrings"])]
    containers = explicit
    if not containers and dbs_cfg.get("auto_discover", True):
        try:
            result = subprocess.run(
                ["docker", "ps", "--format", "{{.Names}}"], capture_output=True, text=True, timeout=15,
            )
            if strict and result.returncode:raise ValueError("Docker discovery failed")
            containers = [line.strip() for line in result.stdout.splitlines() if line.strip()]
        except (OSError, subprocess.SubprocessError):
            if strict:raise
            containers = []
    found: list[dict[str, str]] = []
    for name in containers:
        if name in skip or not _CONTAINER_RE.match(name):
            continue
        image = container_image(name)
        if not image:
            if strict:raise ValueError("Database inspection failed")
            continue
        engine = ""
        if any(s in image for s in ("postgres", "pgvector")):
            engine = "postgres"
        elif "mariadb" in image:
            engine = "mariadb"
        elif "mysql" in image:
            engine = "mysql"
        elif "mongo" in image:
            engine = "mongo"
        elif "redis" in image:
            if not include_redis:
                ignored.add(name)
                continue
            engine = "redis"
        if engine:
            found.append({"container": name, "image": image, "engine": engine})
    if strict and set(explicit)-skip-ignored-{r["container"] for r in found}:raise ValueError("Database missing")
    return found
