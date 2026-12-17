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
from pathlib import Path
from typing import Any

DEFAULT_BACKUP: dict[str, Any] = {
    "enabled": True,
    "schedule": "*-*-* 02:15:00",
    "maintain_schedule": "Sun *-*-* 04:30:00",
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
    for name in ("schedule", "maintain_schedule"):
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


def backup_check(status: dict[str, Any], *, enabled: bool, now: float | None = None) -> dict[str, Any]:
    """Turn the status file into a health check dict (key=backup)."""
    now = time_now(now)
    if not enabled:
        return {"key": "backup", "status": "info", "message": "backup disabled", "value": None}
    if not status:
        return {"key": "backup", "status": "warning", "message": "no backup has run yet", "value": None}
    running=status.get('running') or {}
    if running and now-running.get('last_run_ts',0)>10800:
        return dict(key='backup',status='critical',message='Backup job stalled',value=None)
    if status.get('kind') in {'verify','maintain'} or status.get('status')=='unknown':
        return dict(key='backup',status='warning',message='No confirmed daily backup',value=None)
    if status.get('status') in {'partial','ok_with_errors'}:
        return dict(key='backup',status='warning',message='Incomplete daily backup',value=None)
    last_ts = (status.get('daily') or {}).get('last_success') or status.get('last_run_ts') or 0
    last_status = str(status.get("status") or "unknown")
    age = now - float(last_ts or 0)
    if last_status in {"running"}:
        return {"key": "backup", "status": "info", "message": "backup running", "value": None}
    if last_status not in {"ok", "ok_with_errors"}:
        detail = str(status.get("message") or "last backup failed")
        return {"key": "backup", "status": "critical", "message": f"last backup failed: {detail}", "value": None}
    if age > STATUS_MAX_AGE:
        days = round(age / 86400, 1)
        return {"key": "backup", "status": "warning", "message": f"last backup was {days} days ago", "value": days}
    dbs = len(status.get("containers") or [])
    return {"key": "backup", "status": "ok", "message": f"last backup OK ({dbs} containers)", "value": None}


def time_now(now: float | None = None) -> float:
    import time

    return time.time() if now is None else now


# -- systemd timer wiring -------------------------------------------------------

SYSTEMD_DIR = Path(os.environ.get("AGENTCONTROL_TIMER_DIR") or "/etc/systemd/system/agentcontrol-backup.timer.d")


def apply_schedule(
    schedule: str,
    maintain_schedule: str,
    timezone: str = "",
    *,
    systemd_dir: Path | None = None,
    daemon_reload: bool = True,
) -> dict[str, str]:
    """Write timer drop-ins so the panel can change backup times at runtime."""
    base = systemd_dir or SYSTEMD_DIR
    base.mkdir(parents=True, exist_ok=True)
    units = {
        "schedule.conf": (schedule, "agentcontrol-backup.timer"),
        "maintain.conf": (maintain_schedule, "agentcontrol-backup-maintain.timer"),
    }
    tz = f" {timezone}" if timezone else ""
    written: dict[str, str] = {}
    for fname, (calendar, unit) in units.items():
        content = (
            "# Written by agentcontrol — do not edit (panel Settings → Backup)\n"
            "[Timer]\n"
            f"OnCalendar={calendar}{tz}\n"
            "Persistent=true\n"
            f"Unit={unit}\n"
        )
        (base / fname).write_text(content, encoding="utf-8")
        written[fname] = content
    if daemon_reload and shutil.which("systemctl"):
        subprocess.run(["systemctl", "daemon-reload"], check=False, capture_output=True)
    return written


def remove_schedule_dropins(*, systemd_dir: Path | None = None) -> None:
    base = systemd_dir or SYSTEMD_DIR
    if base.is_dir():
        shutil.rmtree(base, ignore_errors=True)


def set_timers_enabled(enabled: bool) -> None:
    """Enable/disable the backup timers (config-driven, admin UI)."""
    if os.environ.get("PANEL_DISABLE_BACKGROUND") == "1":
        return  # test process — never touch real systemd units
    systemctl = shutil.which("systemctl")
    if not systemctl:
        return
    action = ["enable", "--now"] if enabled else ["disable", "--now"]
    subprocess.run(
        [systemctl, *action, "agentcontrol-backup.timer", "agentcontrol-backup-maintain.timer"],
        check=False, capture_output=True,
    )


def timer_state() -> dict[str, Any]:
    """Best-effort readout of the installed backup timers for the UI."""
    state: dict[str, Any] = {"next_run": None, "next_maintain": None, "installed": False}
    systemctl = shutil.which("systemctl")
    if not systemctl:
        return state
    for name, key in (("agentcontrol-backup.timer", "next_run"), ("agentcontrol-backup-maintain.timer", "next_maintain")):
        result = subprocess.run(
            ["systemctl", "show", name, "--property=NextElapseUSecRealtime,LoadState", "--no-pager"],
            capture_output=True, text=True, timeout=5,
        )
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
            engine = "redis"
        if engine:
            found.append({"container": name, "image": image, "engine": engine})
    if strict and set(explicit)-skip-{r["container"] for r in found}:raise ValueError("Database missing")
    return found
