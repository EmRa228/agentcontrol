#!/usr/bin/env python3
"""AgentControl nightly backup: DB dumps + restic, host-native (no build).

Steps:
  1. discover database containers (postgres/pgvector, mariadb/mysql, mongo, redis)
  2. dump each via `docker exec` into dump_dir/<container>/
  3. `restic backup` the configured paths (host restic, S3/sftp/local repos)
  4. light verify + record status in state_dir/backup-status.json and panel.db
  5. alert on failure / resolve on recovery via the panel notifier

Usage:
  python scripts/backup.py run [--maintain] [--verify-only]
  python scripts/backup.py discover            # list DB containers found
  python scripts/backup.py import-legacy PATH  # import /opt/dockerbackup/.env
"""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
import tarfile
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

import yaml  # noqa: E402

from panel.backup_config import (  # noqa: E402
    apply_schedule,
    backup_check,
    discover_databases,
    load_backup_status,
    normalize_backup,
    status_path,
)
from panel.config import DEFAULT_NOTIFICATIONS_FILE, build_settings  # noqa: E402
from panel.db import Store  # noqa: E402
from panel.notify import Notifier  # noqa: E402

CONFIG_CANDIDATES = [
    Path(os.environ.get("CONFIG_FILE", "/etc/agentcontrol/config.yaml")),
    ROOT / "config.yaml",
    ROOT / "config.example.yaml",
]
LEGACY_ENV = Path(os.environ.get("LEGACY_BACKUP_ENV", "/opt/dockerbackup/.env"))

DUMP_TIMEOUT = int(os.environ.get("BACKUP_DUMP_TIMEOUT", "1800"))
RESTIC_TIMEOUT = int(os.environ.get("BACKUP_RESTIC_TIMEOUT", "7200"))

_ENGINES = {
    "postgres": ("postgres", "pgvector"),
    "mariadb": ("mariadb",),
    "mysql": ("mysql",),
    "mongo": ("mongo",),
    "redis": ("redis",),
}


def load_backup_cfg() -> tuple[dict[str, Any], Path]:
    for path in CONFIG_CANDIDATES:
        if path.is_file():
            raw = yaml.safe_load(path.read_text(encoding="utf-8")) or {}
            return normalize_backup(raw.get("backup")), path
    return normalize_backup(None), CONFIG_CANDIDATES[0]


def settings_notifications_file() -> str:
    for path in CONFIG_CANDIDATES:
        if path.is_file():
            raw = yaml.safe_load(path.read_text(encoding="utf-8")) or {}
            return build_settings(raw).notifications_file
    return DEFAULT_NOTIFICATIONS_FILE


def log(message: str) -> None:
    stamp = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    line = f"{stamp} {message}"
    print(line)
    state = Path(os.environ.get("STATE_DIR", "/var/lib/agentcontrol"))
    try:
        state.mkdir(parents=True, exist_ok=True)
        with (state / "backup.log").open("a", encoding="utf-8") as handle:
            handle.write(line + "\n")
    except OSError:
        pass


LOCK = Path(os.environ.get("STATE_DIR", "/var/lib/agentcontrol")) / "backup.lock"


def take_lock() -> bool:
    try:
        LOCK.parent.mkdir(parents=True, exist_ok=True)
        if LOCK.is_file():
            pid = int(LOCK.read_text(encoding="utf-8").strip() or 0)
            if pid:
                try:
                    os.kill(pid, 0)
                    return False
                except OSError:
                    pass
        LOCK.write_text(str(os.getpid()), encoding="utf-8")
        return True
    except (OSError, ValueError):
        return True


def load_restic_env(cfg: dict[str, Any]) -> dict[str, str]:
    """Restic repository/password/credentials from config + optional env_file."""
    env: dict[str, str] = {}
    restic = cfg.get("restic") or {}
    env_file = Path(str(restic.get("env_file") or ""))
    if env_file.is_file():
        for line in env_file.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, _, value = line.partition("=")
            env[key.strip()] = value.strip().strip("'\"")
    if restic.get("repository"):
        env.setdefault("RESTIC_REPOSITORY", str(restic["repository"]))
    if restic.get("password"):
        env.setdefault("RESTIC_PASSWORD", str(restic["password"]))
    env.setdefault("RESTIC_CACHE_DIR", "/var/cache/agentcontrol-restic")
    return env


def run(cmd: list[str], *, env: dict[str, str] | None = None, timeout: int = DUMP_TIMEOUT) -> tuple[int, str]:
    merged = dict(os.environ)
    if env:
        merged.update(env)
    try:
        result = subprocess.run(
            cmd, capture_output=True, text=True, timeout=timeout, env=merged,
        )
        output = ((result.stdout or "") + (result.stderr or "")).strip()
        return result.returncode, output[-4000:]
    except subprocess.TimeoutExpired:
        return 124, f"timeout after {timeout}s: {' '.join(cmd[:4])}"
    except FileNotFoundError as exc:
        return 127, f"missing binary: {exc}"


def run_bytes(cmd: list[str], *, env: dict[str, str] | None = None, timeout: int = DUMP_TIMEOUT) -> tuple[int, bytes, str]:
    """Run a command keeping stdout clean for binary dumps (stderr is separate)."""
    merged = dict(os.environ)
    if env:
        merged.update(env)
    try:
        result = subprocess.run(
            cmd, capture_output=True, timeout=timeout, env=merged,
        )
        stderr = (result.stderr or b"").decode("utf-8", "replace").strip()
        return result.returncode, result.stdout or b"", stderr[-2000:]
    except subprocess.TimeoutExpired:
        return 124, b"", f"timeout after {timeout}s"
    except FileNotFoundError as exc:
        return 127, b"", f"missing binary: {exc}"


# -- dumps ----------------------------------------------------------------------

def _pg_container_user(container: str) -> str:
    from panel.backup_config import container_env

    user = container_env(container, "POSTGRES_USER")
    return user or "postgres"


def dump_postgres(container: str, target: Path, cfg: dict[str, Any]) -> tuple[bool, str]:
    user = _pg_container_user(container)
    target.mkdir(parents=True, exist_ok=True)
    code, out = run(["docker", "exec", container, "pg_dumpall", "-U", user, "--globals-only"],
                    timeout=DUMP_TIMEOUT)
    if code != 0:
        return False, f"pg_dumpall failed: {out}"
    (target / "globals.sql").write_text(out + "\n", encoding="utf-8")
    code, listing = run(
        ["docker", "exec", container, "psql", "-U", user, "-d", "postgres", "-Atc",
         "SELECT datname FROM pg_database WHERE datistemplate = false ORDER BY datname;"],
    )
    if code != 0:
        return False, f"database list failed: {listing}"
    databases = [db for db in listing.splitlines() if db.strip()]
    errors: list[str] = []
    count = 0
    for db in databases:
        name = db.strip()
        if not name or name.startswith("template"):
            continue
        # No -t: a TTY would corrupt the -Fc binary format. stdout stays clean.
        code, blob, err = run_bytes(
            ["docker", "exec", container, "pg_dump", "-U", user, "-Fc", "-d", name],
            timeout=DUMP_TIMEOUT,
        )
        if code != 0 or not blob:
            errors.append(f"{name}: {err or out}")
            continue
        (target / f"{name}.dump").write_bytes(blob)
        count += 1
    if errors:
        return False, "; ".join(errors)[:2000]
    return True, f"{count} databases"


def dump_mariadb_mysql(container: str, engine: str, target: Path, cfg: dict[str, Any]) -> tuple[bool, str]:
    from panel.backup_config import container_env

    target.mkdir(parents=True, exist_ok=True)
    tool = "mariadb-dump" if engine == "mariadb" else "mysqldump"
    password = (
        container_env(container, "MARIADB_ROOT_PASSWORD")
        or container_env(container, "MYSQL_ROOT_PASSWORD")
        or container_env(container, "MYSQL_PASSWORD")
    )
    auth = f"-p{password}" if password else ""
    code, blob, err = run_bytes(
        ["docker", "exec", container, tool, "-uroot", auth,
         "--all-databases", "--single-transaction", "--events"],
        timeout=DUMP_TIMEOUT,
    )
    if code != 0 or not blob:
        return False, f"{tool} failed: {err}"
    (target / "all-databases.sql").write_bytes(blob)
    return True, "all databases"


def dump_mongo(container: str, target: Path, cfg: dict[str, Any]) -> tuple[bool, str]:
    from panel.backup_config import container_env

    target.mkdir(parents=True, exist_ok=True)
    user = container_env(container, "MONGO_INITDB_ROOT_USERNAME")
    password = container_env(container, "MONGO_INITDB_ROOT_PASSWORD")
    auth = ""
    if user and password:
        auth = f"--username={user} --password={password}"
    code, blob, err = run_bytes(
        ["docker", "exec", container, "mongodump", "--archive", "--gzip", "--db", "admin", auth],
        timeout=DUMP_TIMEOUT,
    )
    if (code != 0 or not blob) and auth:
        code, blob, err = run_bytes(
            ["docker", "exec", container, "mongodump", "--archive", "--gzip"],
            timeout=DUMP_TIMEOUT,
        )
    if code != 0 or not blob:
        return False, f"mongodump failed: {err}"
    (target / "admin.archive.gz").write_bytes(blob)
    return True, "archive"


def dump_redis(container: str, target: Path, cfg: dict[str, Any]) -> tuple[bool, str]:
    """Redis: trigger a snapshot; the .rdb lives in the volume (restic covers it)."""
    code, out = run(["docker", "exec", container, "redis-cli", "BGSAVE"], timeout=120)
    if code != 0:
        code2, out2 = run(["docker", "exec", container, "redis-cli", "SAVE"], timeout=600)
        if code2 != 0:
            return False, f"BGSAVE/SAVE failed: {out2 or out}"
    time.sleep(2)
    target.mkdir(parents=True, exist_ok=True)
    return True, "bgsave (volume snapshot)"


def run_dumps(backup_cfg: dict[str, Any]) -> tuple[list[dict[str, Any]], bool]:
    dump_dir = Path(str(backup_cfg.get("dump_dir") or "/var/backups/agentcontrol"))
    dump_dir.mkdir(parents=True, exist_ok=True)
    targets = discover_databases(backup_cfg)
    results: list[dict[str, Any]] = []
    all_ok = True
    for item in targets:
        container, engine = item["container"], item["engine"]
        if engine == "postgres":
            ok, detail = dump_postgres(container, dump_dir / container, backup_cfg)
        elif engine in {"mariadb", "mysql"}:
            ok, detail = dump_mariadb_mysql(container, engine, dump_dir / container, backup_cfg)
        elif engine == "mongo":
            ok, detail = dump_mongo(container, dump_dir / container, backup_cfg)
        elif engine == "redis":
            ok, detail = dump_redis(container, dump_dir / container, backup_cfg)
        else:
            ok, detail = False, f"unknown engine {engine}"
        size = 0
        path = dump_dir / container
        if path.is_dir():
            size = sum(f.stat().st_size for f in path.rglob("*") if f.is_file())
        results.append({**item, "ok": ok, "detail": detail, "size": size})
        log(f"dump {container} ({engine}): {'OK' if ok else 'FAILED'} — {detail}")
        if not ok:
            all_ok = False
    prune_dumps(backup_cfg)
    return results, all_ok


def prune_dumps(backup_cfg: dict[str, Any]) -> int:
    dump_dir = Path(str(backup_cfg.get("dump_dir") or "/var/backups/agentcontrol"))
    keep_days = int(backup_cfg.get("keep_dumps_days") or 7)
    cutoff = time.time() - max(1, keep_days) * 86400
    removed = 0
    if dump_dir.is_dir():
        for child in dump_dir.iterdir():
            try:
                if child.stat().st_mtime < cutoff:
                    shutil.rmtree(child, ignore_errors=True)
                    removed += 1
            except OSError:
                continue
    return removed


def snapshot_agentcontrol_state(state_dir: Path) -> Path | None:
    """Tar /etc/agentcontrol + sqlite copies so restic picks up consistent files."""
    backups = state_dir / "backups"
    backups.mkdir(parents=True, exist_ok=True)
    stamp = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")
    archive = backups / f"agentcontrol-etc-{stamp}.tar.gz"
    try:
        with tarfile.open(archive, "w:gz") as tar:
            tar.add("/etc/agentcontrol", arcname="agentcontrol")
        archive.chmod(0o600)
    except OSError as exc:
        log(f"agentcontrol state snapshot failed: {exc}")
        return None
    return archive


# -- restic ---------------------------------------------------------------------

def restic_backup(backup_cfg: dict[str, Any], env: dict[str, str]) -> tuple[bool, str]:
    if not env.get("RESTIC_REPOSITORY"):
        return False, "no RESTIC_REPOSITORY configured"
    restic = shutil.which("restic") or "/usr/bin/restic"
    if not Path(restic).is_file():
        return False, "restic binary not found"
    cmd = [restic, "backup", "--tag", f"host:{(os.uname().nodename or 'host')[:63]}", "--tag", "automated"]
    excludes = str((backup_cfg.get("restic") or {}).get("excludes_file") or "")
    if excludes and Path(excludes).is_file():
        cmd += ["--exclude-file", excludes]
    cmd += [str(p) for p in (backup_cfg.get("restic") or {}).get("paths") or []]
    code, out = run(cmd, env=env, timeout=RESTIC_TIMEOUT)
    if code != 0:
        return False, f"restic backup failed: {out}"
    code, out = run([restic, "snapshots", "--latest", "1", "--compact"], env=env, timeout=300)
    if code != 0:
        return False, f"restic light-verify failed: {out}"
    return True, "restic backup + light-verify OK"


def restic_maintain(backup_cfg: dict[str, Any], env: dict[str, str]) -> tuple[bool, str]:
    if not env.get("RESTIC_REPOSITORY"):
        return False, "no RESTIC_REPOSITORY configured"
    restic = shutil.which("restic") or "/usr/bin/restic"
    restic_cfg = backup_cfg.get("restic") or {}
    cmd = [
        restic, "forget",
        "--keep-last", str(int(restic_cfg.get("keep_last") or 1)),
        "--keep-daily", str(int(restic_cfg.get("keep_daily") or 7)),
        "--keep-within-weekly", str(restic_cfg.get("keep_within_weekly") or "30d"),
        "--keep-within-monthly", str(restic_cfg.get("keep_within_monthly") or "90d"),
        "--prune",
    ]
    code, out = run(cmd, env=env, timeout=RESTIC_TIMEOUT)
    if code != 0:
        return False, f"restic forget failed: {out}"
    mode = str(restic_cfg.get("maintain_check_mode") or "none")
    if mode == "metadata":
        code, out = run([restic, "check"], env=env, timeout=RESTIC_TIMEOUT)
    elif mode == "subset":
        code, out = run([restic, "check", f"--read-data-subset={restic_cfg.get('maintain_check_subset') or '0.2%'}"],
                        env=env, timeout=RESTIC_TIMEOUT)
    else:
        return True, "restic forget + prune OK (check skipped)"
    if code != 0:
        return False, f"restic check failed: {out}"
    return True, "restic maintain OK"


def restic_verify(backup_cfg: dict[str, Any], env: dict[str, str]) -> tuple[bool, str]:
    if not env.get("RESTIC_REPOSITORY"):
        return False, "no RESTIC_REPOSITORY configured"
    restic = shutil.which("restic") or "/usr/bin/restic"
    restic_cfg = backup_cfg.get("restic") or {}
    mode = str(restic_cfg.get("verify_mode") or "snapshots")
    code, out = run([restic, "snapshots", "--latest", "1", "--compact"], env=env, timeout=300)
    if code != 0:
        return False, f"restic snapshots failed: {out}"
    if mode == "subset":
        code, out = run([restic, "check", f"--read-data-subset={restic_cfg.get('verify_subset') or '0.2%'}"],
                        env=env, timeout=RESTIC_TIMEOUT)
        if code != 0:
            return False, f"restic check failed: {out}"
    return True, "restic verify OK"


# -- status / alerts ------------------------------------------------------------

def ping(url: str, kind: str) -> None:
    if not url:
        return
    try:
        import urllib.request

        target = url.rstrip("/")
        if kind == "fail":
            target += "/fail"
        urllib.request.urlopen(target, timeout=10)
    except Exception as exc:  # noqa: BLE001
        log(f"healthcheck ping failed: {exc}")


def save_status(state_dir: Path, status: dict[str, Any]) -> None:
    path = status_path(state_dir)
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json_dumps(status), encoding="utf-8")
        path.chmod(0o600)
    except OSError as exc:
        log(f"status save failed: {exc}")


def json_dumps(data: dict[str, Any]) -> str:
    import json

    return json.dumps(data, ensure_ascii=False, sort_keys=True)


def record_run(store: Store, kind: str, ok: bool, duration: float, message: str, detail: dict[str, Any]) -> None:
    try:
        store.backup_run_add(kind=kind, status="ok" if ok else "failed", duration_s=round(duration, 1),
                             message=message[:500], detail=detail)
    except Exception as exc:  # noqa: BLE001
        log(f"run record failed: {exc}")


# -- legacy import ----------------------------------------------------------------

def import_legacy(env_path: Path, config_path: Path) -> int:
    """Import RESTIC/AWS vars from a dockerbackup .env into config.yaml + backup.env."""
    if not env_path.is_file():
        log(f"legacy env not found: {env_path}")
        return 1
    values: dict[str, str] = {}
    for line in env_path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, value = line.partition("=")
        values[key.strip()] = value.strip().strip("'\"")
    wanted = (
        "RESTIC_REPOSITORY", "RESTIC_PASSWORD", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY",
        "AWS_DEFAULT_REGION", "KEEP_LAST", "KEEP_DAILY", "KEEP_WITHIN_WEEKLY", "KEEP_WITHIN_MONTHLY",
        "BACKUP_PATHS", "RESTIC_EXCLUDES_FILE", "RESTIC_MAINTAIN_CHECK_MODE",
    )
    picked = {k: values[k] for k in wanted if values.get(k)}
    if not picked.get("RESTIC_REPOSITORY"):
        log("legacy env has no RESTIC_REPOSITORY")
        return 1
    raw = yaml.safe_load(config_path.read_text(encoding="utf-8")) or {}
    backup_cfg = normalize_backup(raw.get("backup"))
    restic = backup_cfg.setdefault("restic", {})
    if restic.get("repository"):
        log("backup.restic already configured — legacy import skipped")
        return 0
    restic["repository"] = picked["RESTIC_REPOSITORY"]
    if picked.get("BACKUP_PATHS"):
        restic["paths"] = picked["BACKUP_PATHS"].split()
    if picked.get("KEEP_DAILY"):
        restic["keep_daily"] = int(picked["KEEP_DAILY"])
    if picked.get("KEEP_LAST"):
        restic["keep_last"] = int(picked["KEEP_LAST"])
    if picked.get("KEEP_WITHIN_WEEKLY"):
        restic["keep_within_weekly"] = picked["KEEP_WITHIN_WEEKLY"]
    if picked.get("KEEP_WITHIN_MONTHLY"):
        restic["keep_within_monthly"] = picked["KEEP_WITHIN_MONTHLY"]
    if picked.get("RESTIC_MAINTAIN_CHECK_MODE"):
        restic["maintain_check_mode"] = picked["RESTIC_MAINTAIN_CHECK_MODE"]
    # Secrets go to a dedicated env file, never into config.yaml.
    secrets = {k: picked[k] for k in ("RESTIC_PASSWORD", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_DEFAULT_REGION") if picked.get(k)}
    if secrets:
        env_file = Path("/etc/agentcontrol/backup.env")
        env_file.parent.mkdir(parents=True, exist_ok=True)
        lines = [f"{k}={v}" for k, v in secrets.items()]
        env_file.write_text("\n".join(lines) + "\n", encoding="utf-8")
        env_file.chmod(0o600)
        restic["env_file"] = str(env_file)
    excludes = picked.get("RESTIC_EXCLUDES_FILE")
    if excludes and Path(excludes).is_file():
        target = Path("/etc/agentcontrol/restic-excludes.txt")
        if not target.exists():
            shutil.copy(excludes, target)
        restic["excludes_file"] = str(target)
    raw["backup"] = backup_cfg
    config_path.write_text(yaml.safe_dump(raw, sort_keys=False), encoding="utf-8")
    os.chmod(config_path, 0o600)
    apply_schedule(backup_cfg.get("schedule"), backup_cfg.get("maintain_schedule"), backup_cfg.get("timezone") or "")
    log(f"legacy backup config imported from {env_path} -> {config_path}")
    return 0


# -- main -------------------------------------------------------------------------

def main() -> int:
    args = list(sys.argv[1:])
    if args and args[0] == "discover":
        cfg, _ = load_backup_cfg()
        for item in discover_databases(cfg):
            print(f"{item['container']}  engine={item['engine']}  image={item['image']}")
        return 0
    if args and args[0] == "import-legacy":
        cfg, config_path = load_backup_cfg()
        env_path = Path(args[1]) if len(args) > 1 else LEGACY_ENV
        return import_legacy(env_path, config_path)
    if args and args[0] == "status":
        state_dir = Path(os.environ.get("STATE_DIR", "/var/lib/agentcontrol"))
        print(json_dumps(load_backup_status(state_dir)))
        return 0

    maintain = "--maintain" in args
    verify_only = "--verify-only" in args
    if not take_lock():
        log("backup already running")
        return 0
    started = time.time()
    state_dir = Path(os.environ.get("STATE_DIR", "/var/lib/agentcontrol"))
    try:
        cfg, _ = load_backup_cfg()
        store = Store(state_dir / "panel.db")
        store.initialize()
        notifier = Notifier(store, settings_notifications_file())
        env = load_restic_env(cfg)
        log(f"backup start maintain={maintain} verify_only={verify_only}")
        save_status(state_dir, {"status": "running", "last_run_ts": started, "kind": "maintain" if maintain else "daily"})

        results: list[dict[str, Any]] = []
        dumps_ok = True
        message = ""
        if verify_only:
            ok, message = restic_verify(cfg, env)
            status_kind = "verify"
        elif maintain:
            ok, message = restic_maintain(cfg, env)
            status_kind = "maintain"
        else:
            results, dumps_ok = run_dumps(cfg)
            snapshot_agentcontrol_state(state_dir)
            ok, message = restic_backup(cfg, env)
            status_kind = "daily"
            if not dumps_ok and ok:
                ok = False
                message = f"dumps failed: {results} / restic: {message}"
            elif not dumps_ok:
                message = f"dumps failed: {results} / restic: {message}"
        duration = time.time() - started
        partial = results and any(item["ok"] for item in results) and not dumps_ok
        status_kind = "maintain" if maintain else "verify" if verify_only else "daily"
        status = {
            "status": ("ok_with_errors" if partial else "ok" if ok else "failed"),
            "kind": status_kind,
            "last_run_ts": started,
            "duration_s": round(duration, 1),
            "message": message[:1000],
            "containers": results,
        }
        save_status(state_dir, status)
        record_run(store, status_kind, ok, duration, message, {"containers": results})
        if cfg.get("alert_on_failure", True):
            if ok and partial:
                notifier.notify(
                    "backup", "warning", "Backup finished with dump errors", message,
                    key="backup:partial", detail=json_dumps(status)[:4000],
                )
                notifier.resolve("backup:daily", "Backup OK", message)
            elif ok:
                notifier.resolve("backup:daily", "Backup OK", message)
                notifier.resolve("backup:partial", "Dump errors resolved", message)
            else:
                notifier.notify(
                    "backup", "critical", "Backup FAILED", message,
                    key="backup:daily", detail=json_dumps(status)[:4000],
                )
        ping(str(cfg.get("healthcheck_url") or ""), "ok" if ok else "fail")
        log(f"backup {'OK' if ok else 'FAILED'} in {duration:.1f}s — {message[:300]}")
        return 0 if ok else 1
    except Exception as exc:  # noqa: BLE001
        log(f"backup crashed: {exc}")
        try:
            save_status(state_dir, {"status": "failed", "last_run_ts": started,
                                    "duration_s": round(time.time() - started, 1),
                                    "message": str(exc)[:500], "containers": []})
        except Exception:  # noqa: BLE001
            pass
        return 1
    finally:
        try:
            LOCK.unlink(missing_ok=True)
        except OSError:
            pass


if __name__ == "__main__":
    raise SystemExit(main())
