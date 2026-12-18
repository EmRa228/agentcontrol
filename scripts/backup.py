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
import json
import tempfile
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
from panel.backup_files import checksum,stream,manifest,prune,archive_state,atomic_json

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


LOCK = Path(os.environ.get("STATE_DIR", "/var/lib/agentcontrol")) / "backup.lock.flock"


_lock_fd=None

def take_lock() -> bool:
    import fcntl
    global _lock_fd
    LOCK.parent.mkdir(parents=True,exist_ok=True)
    fd=LOCK.open('a')
    try:fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
    except BlockingIOError:
        fd.close();return False
    fd.seek(0)
    fd.truncate()
    fd.write(str(os.getpid()))
    fd.flush()
    _lock_fd=fd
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


def _pg_container_user(container: str) -> str:
    from panel.backup_config import container_env

    user = container_env(container, "POSTGRES_USER")
    return user or "postgres"


def dump_postgres(container, target, cfg):
    user = _pg_container_user(container)
    base=['docker','exec',container]
    stream(base+['pg_dumpall','-U',user,'--globals-only'],target/'globals.sql',DUMP_TIMEOUT)
    sql='SELECT json_agg(datname ORDER BY datname) FROM pg_database WHERE NOT datistemplate;'
    listing=target/'databases.json'
    stream(base+['psql','-X','-U',user,'-d','postgres','-Atc',sql],listing,DUMP_TIMEOUT)
    databases=json.loads(listing.read_text())
    if not isinstance(databases,list) or not databases:
        raise ValueError('No databases discovered')
    def validate(path):
        with path.open('rb') as f:
            subprocess.run(['docker','exec','-i',container,'pg_restore','--list'],stdin=f,
                            stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,check=True,timeout=DUMP_TIMEOUT)
    for i,name in enumerate(databases):
        stream(base+['pg_dump','-U',user,'-Fc','-d',name],target/f'{i:06}.dump',DUMP_TIMEOUT,validate=validate)
    return True, f'{len(databases)} databases (index in databases.json)'


def dump_mariadb_mysql(container,engine,target,cfg):
    tool='mariadb-dump' if engine=='mariadb' else 'mysqldump'
    script='export MYSQL_PWD="${MARIADB_ROOT_PASSWORD:-${MYSQL_ROOT_PASSWORD:-$MYSQL_PASSWORD}}"; exec '+tool+' -uroot --all-databases --single-transaction --events --routines'
    stream(['docker','exec',container,'sh','-ec',script],target/'all-databases.sql',DUMP_TIMEOUT)
    return True,'all databases'


def dump_mongo(container,target,cfg):
    # mongodump accepts a JSON document as YAML config. Secret stays on stdin.
    from panel.backup_config import container_env
    import gzip
    user=container_env(container,'MONGO_INITDB_ROOT_USERNAME')
    cmd=['docker','exec','-i',container,'mongodump','--archive','--gzip']
    stdin=None
    if user:
        cmd+=['--authenticationDatabase=admin','--username',user,'--config=/dev/stdin']
        stdin=json.dumps({'password':container_env(container,'MONGO_INITDB_ROOT_PASSWORD')}).encode()
    def verify(path):
        with gzip.open(path) as gz:
            if not gz.read(1):raise ValueError('empty archive')
            while gz.read(1024*1024):pass
    stream(cmd,target/'all.archive.gz',DUMP_TIMEOUT,validate=verify,input_data=stdin)
    return True,'all databases'


def dump_redis(container,target,cfg):
    base=['docker','exec',container]
    def cli(*args):
        code,out=run(base+['redis-cli','--raw',*args],timeout=15)
        if code or out.startswith(('ERR','NOAUTH','WRONGPASS')):raise ValueError('Redis command failed')
        return out
    before=int(cli('LASTSAVE'))
    deadline=time.monotonic()+DUMP_TIMEOUT
    while int(cli('TIME').splitlines()[0])<=before:
        if time.monotonic()>deadline:raise TimeoutError()
        time.sleep(.25)
    if 'started' not in cli('BGSAVE').lower():raise ValueError('snapshot refused')
    while time.monotonic()<deadline:
        info=dict(line.split(':',1) for line in cli('INFO','persistence').splitlines() if ':' in line)
        if info.get('rdb_bgsave_in_progress')=='0':
            if info.get('rdb_last_bgsave_status')!='ok' or int(cli('LASTSAVE'))<=before:
                raise ValueError('Redis did not save a new snapshot')
            directory=cli('CONFIG','GET','dir').splitlines()[1]
            filename=cli('CONFIG','GET','dbfilename').splitlines()[1]
            stream(base+['cat',str(Path(directory)/filename)],target/'dump.rdb',DUMP_TIMEOUT)
            with (target/'dump.rdb').open('rb') as f:
                if f.read(5)!=b'REDIS':raise ValueError('invalid RDB')
            return True,'fresh RDB'
        time.sleep(.5)
    raise TimeoutError()


def run_dumps(backup_cfg: dict[str, Any]) -> tuple[list[dict[str, Any]], bool]:
    dump_dir=Path(backup_cfg['_run'])
    targets = discover_databases(backup_cfg, strict=True)
    results: list[dict[str, Any]] = []
    all_ok = True
    for item in targets:
        container, engine = item["container"], item["engine"]
        try:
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
        except (OSError,ValueError,IndexError,subprocess.SubprocessError,EOFError) as exc:
            ok,detail=False,f'{engine} backup failed: {type(exc).__name__}'
        size = 0
        path = dump_dir / container
        if path.is_dir():
            size = sum(f.stat().st_size for f in path.rglob("*") if f.is_file())
        results.append({**item, "ok": ok, "detail": detail, "size": size})
        log(f"dump {container} ({engine}): {'OK' if ok else 'FAILED'} — {detail}")
        if not ok:
            all_ok = False
    return results, all_ok


def restic_unlock(env: dict[str, str]) -> tuple[bool, str]:
    """Remove only stale restic locks (active locks are refreshed by restic)."""
    restic = shutil.which("restic") or "/usr/bin/restic"
    if not Path(restic).is_file():
        return False, "restic binary not found"
    code, out = run([restic, "unlock"], env=env, timeout=300)
    if code != 0:
        return False, "restic unlock failed"
    return True, out


def restic_backup(backup_cfg: dict[str, Any], env: dict[str, str]) -> tuple[bool, str]:
    if not env.get("RESTIC_REPOSITORY"):
        return False, "no RESTIC_REPOSITORY configured"
    if not Path(shutil.which("restic") or "/usr/bin/restic").is_file():
        return False, "restic binary not found"
    restic = shutil.which("restic") or "/usr/bin/restic"
    unlocked, _ = restic_unlock(env)
    if not unlocked:
        return False, "restic unlock failed"
    cmd = [restic, "backup", "--tag", f"host:{(os.uname().nodename or 'host')[:63]}", "--tag", "automated", "--tag", "agentcontrol:backup"]
    excludes = str((backup_cfg.get("restic") or {}).get("excludes_file") or "")
    if excludes and Path(excludes).is_file():
        cmd += ["--exclude-file", excludes]
    cmd += [str(p) for p in (backup_cfg.get("restic") or {}).get("paths") or []]
    root=Path(backup_cfg['_run'])
    if not any(root.is_relative_to(Path(p)) for p in backup_cfg['restic']['paths']):cmd.append(str(root))
    with tempfile.TemporaryDirectory() as tmp:
        events=Path(tmp)/'events'
        stream(cmd+['--json'],events,RESTIC_TIMEOUT,env=env)
        with events.open() as f:
            snapshot=next((e.get('snapshot_id') for e in map(json.loads,f) if e.get('message_type')=='summary'),None)
        if not snapshot:return False,'missing snapshot id'
        listing=Path(tmp)/'ls'
        stream([restic,'ls','--recursive','--json',snapshot,str(root)],listing,300,env=env)
        expected={str(p):p.stat().st_size for p in root.rglob('*') if p.is_file()}
        with listing.open() as f:
            for node in map(json.loads,f):
                if node.get('type')=='file' and expected.get(node['path'])==node.get('size'):
                    expected.pop(node['path'],None)
        if expected:return False,'snapshot missing required files'
    backup_cfg['_snapshot']=snapshot
    return True,f'verified snapshot {snapshot}'


def restic_maintain(backup_cfg: dict[str, Any], env: dict[str, str]) -> tuple[bool, str]:
    if not env.get("RESTIC_REPOSITORY"):
        return False, "no RESTIC_REPOSITORY configured"
    restic = shutil.which("restic") or "/usr/bin/restic"
    if not Path(restic).is_file():
        return False, "restic binary not found"
    unlocked, _ = restic_unlock(env)
    if not unlocked:
        return False, "restic unlock failed"
    restic_cfg = backup_cfg.get("restic") or {}
    cmd = [
        restic, "forget",
        "--tag", "agentcontrol:backup",
        "--group-by", "host,tags",
        "--keep-last", str(int(restic_cfg.get("keep_last") or 1)),
        "--keep-daily", str(int(restic_cfg.get("keep_daily") or 7)),
        "--keep-within-weekly", str(restic_cfg.get("keep_within_weekly") or "30d"),
        "--keep-within-monthly", str(restic_cfg.get("keep_within_monthly") or "90d"),
        "--prune",
    ]
    code, out = run(cmd, env=env, timeout=RESTIC_TIMEOUT)
    if code != 0:
        return False, "restic forget failed"
    mode = str(restic_cfg.get("maintain_check_mode") or "none")
    if mode == "metadata":
        code, out = run([restic, "check"], env=env, timeout=RESTIC_TIMEOUT)
    elif mode == "subset":
        code, out = run([restic, "check", f"--read-data-subset={restic_cfg.get('maintain_check_subset') or '0.2%'}"],
                        env=env, timeout=RESTIC_TIMEOUT)
    else:
        return True, "restic forget + prune OK (check skipped)"
    if code != 0:
        return False, "restic check failed"
    return True, "restic maintain OK"


def verify_candidates(files: list[dict[str, Any]]) -> list[dict[str, Any]]:
    dumps = [f for f in files if f.get("path") not in {"manifest.json", "state.tar.gz"} and isinstance(f.get("sha256"), str)]
    if dumps:
        return dumps
    state = next((f for f in files if f.get("path") == "state.tar.gz"), None)
    return [state] if state else []


def pick_verify_sample(files: list[dict[str, Any]], now: float | None = None) -> dict[str, Any] | None:
    candidates = verify_candidates(files)
    if not candidates:
        return None
    day = int((time.time() if now is None else now) // 86400)
    return candidates[day % len(candidates)]


def restic_verify(backup_cfg: dict[str, Any], env: dict[str, str]) -> tuple[bool, str]:
    if not env.get("RESTIC_REPOSITORY"):
        return False, "no RESTIC_REPOSITORY configured"
    restic = shutil.which("restic") or "/usr/bin/restic"
    if not Path(restic).is_file():
        return False, "restic binary not found"
    unlocked, _ = restic_unlock(env)
    if not unlocked:
        return False, "restic unlock failed"
    restic_cfg = backup_cfg.get("restic") or {}
    mode = str(restic_cfg.get("verify_mode") or "snapshots")
    state=Path(os.environ.get('STATE_DIR','/var/lib/agentcontrol'))
    daily=(load_backup_status(state).get('daily') or {}).get('last_result') or {}
    ref=backup_cfg.get('_snapshot') or daily.get('snapshot')
    root=backup_cfg.get('_run') or daily.get('run_path')
    if not root or not ref:return False,'No verified run available for restore'
    root=Path(root)
    with tempfile.TemporaryDirectory() as dest:
        def restore(name):
            out=Path(dest)/'restored'
            stream([restic,'dump',ref,str(root/name)],out,RESTIC_TIMEOUT,env=env)
            return out
        meta=json.loads(restore('manifest.json').read_text())
        if meta.get('run')!=root.name or meta.get('format')!='agentcontrol-1':return False,'Invalid manifest'
        files=meta['files']
        if not files:return False,'Empty manifest'
        sample=pick_verify_sample(files)
        if not sample or not sample.get('path'):return False,'No dump sample available'
        if checksum(restore(sample['path']))!=sample['sha256']:return False,'Restore checksum mismatch'
    if mode == "subset":
        code, out = run([restic, "check", f"--read-data-subset={restic_cfg.get('verify_subset') or '0.2%'}"],
                        env=env, timeout=RESTIC_TIMEOUT)
        if code != 0:
            return False, "restic check failed"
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
        log(f"healthcheck ping failed: {type(exc).__name__}")


def save_status(state_dir: Path, status: dict[str, Any]) -> None:
    path = status_path(state_dir)
    previous = load_backup_status(state_dir)
    kind = status.get('kind', 'daily')
    daily = previous.get('daily') if isinstance(previous.get('daily'), dict) else {}
    if not daily and 'daily' not in previous and previous.get('kind', 'daily') == 'daily':
        old_status = previous.get('status')
        if old_status in {'ok', 'partial', 'failed', 'running'}:
            daily = {
                'last_attempt': previous.get('last_run_ts'),
                'last_result': {k: v for k, v in previous.items() if k not in {'daily', 'verify', 'maintain', 'running'}},
            }
            if old_status == 'ok':
                daily['last_success'] = previous.get('last_run_ts')
    summary = {k: previous[k] for k in ('verify', 'maintain') if isinstance(previous.get(k), dict)}
    summary.pop('running', None)
    if status.get('status') == 'running':
        summary['running'] = status
    elif kind == 'daily':
        daily['last_result'] = status
        daily['last_attempt'] = status.get('last_run_ts')
        if status.get('status') == 'ok':
            daily['last_success'] = status.get('last_run_ts')
    else:
        summary[kind] = status
    top = dict(daily.get('last_result') or {'status': 'unknown'})
    top.update(summary)
    top['daily'] = daily
    atomic_json(path, top)


def json_dumps(data: dict[str, Any]) -> str:
    import json

    return json.dumps(data, ensure_ascii=False, sort_keys=True)


def record_run(store: Store, kind: str, status: str, duration: float, message: str, detail: dict[str, Any]) -> None:
    try:
        store.backup_run_add(kind=kind, status=status, duration_s=round(duration, 1),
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
    apply_schedule(backup_cfg.get("schedule"), backup_cfg.get("maintain_schedule"), backup_cfg.get("timezone") or "",
                   verify_schedule=backup_cfg.get("verify_schedule"))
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
    if args and args[0] == "apply-schedule":
        cfg, _ = load_backup_cfg()
        apply_schedule(cfg.get("schedule"), cfg.get("maintain_schedule"), cfg.get("timezone") or "",
                       verify_schedule=cfg.get("verify_schedule"))
        return 0

    os.umask(0o077)
    maintain = "--maintain" in args
    verify_only = "--verify-only" in args
    status_kind="maintain" if maintain else "verify" if verify_only else "daily"
    state_dir = Path(os.environ.get("STATE_DIR", "/var/lib/agentcontrol"))
    if not take_lock():
        log("backup already running")
        try:
            store = Store(state_dir / "panel.db")
            store.initialize()
            record_run(store, status_kind, "busy", 0.0, "backup already running", {})
        except Exception as exc:  # noqa: BLE001
            log(f"busy run record failed: {exc}")
        return 75
    started = time.time()
    try:
        cfg, _ = load_backup_cfg()
        store = Store(state_dir / "panel.db")
        store.initialize()
        notifier = Notifier(store, settings_notifications_file())
        env = load_restic_env(cfg)
        log(f"backup start maintain={maintain} verify_only={verify_only}")
        save_status(state_dir, {"status": "running", "last_run_ts": started, "kind": status_kind})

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
            root=Path(cfg['dump_dir'])/datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%S%fZ')
            root.mkdir(parents=True,mode=0o700)
            cfg['_run']=root
            results,dumps_ok=run_dumps(cfg)
            if not results and cfg.get('require_databases'):raise ValueError('Missing databases')
            archive_state(state_dir,root/'state.tar.gz')
            manifest(root,results)
            ok,message=restic_backup(cfg,env)
            if not results:message+='; no databases discovered'
            if ok and dumps_ok:prune(root.parent,root,int(cfg.get('keep_dumps_days') or 7))
        duration=time.time()-started
        partial=bool(ok and not dumps_ok and any(item['ok'] for item in results))
        if not dumps_ok:
            message='Database dump failure; '+message
            ok=False
        final_status = "partial" if partial else "ok" if ok else "failed"
        status = {
            "status": final_status,
            "kind": status_kind,
            "last_run_ts": started,
            "duration_s": round(duration, 1),
            "message": message[:1000],
            "containers": results,
            'snapshot':cfg.get('_snapshot'),'run_path':str(cfg.get('_run','')),
        }
        save_status(state_dir, status)
        record_run(store, status_kind, final_status, duration, message, {"containers": results})
        if cfg.get("alert_on_failure", True):
            if status_kind!='daily':
                if ok:notifier.resolve('backup:'+status_kind,status_kind+' OK',message)
                else:notifier.notify('backup','critical',status_kind+' failed',message,key='backup:'+status_kind)
            elif partial:
                notifier.notify(
                    "backup", "warning", "Backup finished with dump errors", message,
                    key="backup:partial", detail=json_dumps(status)[:4000],
                )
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
        log(f"backup failed: {type(exc).__name__}")
        try:
            save_status(state_dir, {"status": "failed", "last_run_ts": started,
                                    "duration_s": round(time.time() - started, 1),
                                    "message": type(exc).__name__, "kind":status_kind, "containers": locals().get("results",[])})
        except Exception:  # noqa: BLE001
            pass
        try:
            reason=type(exc).__name__
            record_run(store,status_kind,"failed",time.time()-started,reason,{})
            if cfg.get('alert_on_failure',True):
                notifier.notify('backup','critical','Backup failed',reason,key='backup:'+status_kind)
        except Exception:
            log('Failure reporting unavailable')
        return 1
    finally:
        try:
            _lock_fd.close()
        except OSError:
            pass


if __name__ == "__main__":
    raise SystemExit(main())
