#!/usr/bin/env python3
"""One-time, update-authorized migration to isolated systemd services.

Invoked from scripts/enable-caddy.sh only while an explicitly requested panel
rollout (AC_TARGET + AC_JOB_ID) is running. It backs up configuration/databases,
stops legacy OpenCode/Worker children in the panel cgroup, installs the three
isolated units and enables AGENTCONTROL_UNITS for the following panel restart.
Data and sessions are not deleted. Repeated calls are safe no-ops.
"""
from __future__ import annotations
import json, os, re, shutil, signal, sqlite3, subprocess, sys, time
from pathlib import Path

INSTALL = Path(os.environ.get('INSTALL_DIR', '/opt/agentcontrol'))
STATE = Path(os.environ.get('STATE_DIR', '/var/lib/agentcontrol'))
CONFIG = Path(os.environ.get('CONFIG_DIR', '/etc/agentcontrol'))
ENV_FILE = CONFIG / 'env'
UNIT_DIR = Path('/etc/systemd/system')
LOG = STATE / 'isolation-bootstrap.log'
TARGET = str(os.environ.get('AC_TARGET') or '')
JOB = str(os.environ.get('AC_JOB_ID') or '')
UNITS = ('agentcontrol-opencode.service', 'agentcontrol-worker@.service', 'agentcontrol-oc-update.service')


def log(message: str) -> None:
    STATE.mkdir(parents=True, exist_ok=True)
    with LOG.open('a', encoding='utf-8') as handle:
        handle.write(time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()) + ' ' + message + '\n')


def env_flag() -> bool:
    try:
        lines = ENV_FILE.read_text(encoding='utf-8').splitlines()
    except OSError:
        return False
    for line in lines:
        if line.strip() == 'AGENTCONTROL_UNITS=1':
            return True
    return False


def panel_pid() -> int:
    try:
        out = subprocess.check_output(['systemctl', 'show', 'agentcontrol.service', '-p', 'MainPID', '--value'], text=True, timeout=10).strip()
        return int(out or 0)
    except (OSError, ValueError, subprocess.SubprocessError):
        return 0


def cgroup_procs(pid: int) -> list[int]:
    try:
        line = next(x for x in Path(f'/proc/{pid}/cgroup').read_text().splitlines() if x.startswith('0::'))
        rel = line.split('::', 1)[1]
        path = Path('/sys/fs/cgroup') / rel.lstrip('/') / 'cgroup.procs'
        pids = [int(x) for x in path.read_text().split() if x.strip().isdigit()]
        return [p for p in pids if p != pid and p != os.getpid()]
    except (OSError, StopIteration, ValueError):
        return []


def stop_legacy_processes() -> list[int]:
    main = panel_pid()
    stopped = sorted(set(cgroup_procs(main))) if main else []
    for unit in ('agentcontrol-opencode.service', 'agentcontrol-worker@*.service'):
        try:
            names = subprocess.check_output(['systemctl', 'list-units', '--all', '--plain', '--no-legend', unit], text=True, timeout=10).splitlines()
            for row in names:
                name = row.split()[0] if row.split() else ''
                if name.startswith('agentcontrol-') and name.endswith('.service'):
                    subprocess.run(['systemctl', 'stop', name], timeout=30, check=False)
        except (OSError, subprocess.SubprocessError):
            pass
    for pid in stopped:
        try:
            os.kill(pid, signal.SIGTERM)
        except ProcessLookupError:
            continue
        except OSError:
            pass
    deadline = time.time() + 8
    while time.time() < deadline:
        alive = []
        for pid in stopped:
            try:
                os.kill(pid, 0); alive.append(pid)
            except OSError:
                pass
        if not alive:
            break
        time.sleep(0.25)
    for pid in stopped:
        try:
            os.kill(pid, signal.SIGKILL)
        except OSError:
            pass
    return stopped


def sqlite_backup(source: Path, destination: Path) -> None:
    if not source.is_file():
        return
    destination.parent.mkdir(parents=True, exist_ok=True)
    src = sqlite3.connect(f'file:{source}?mode=ro', uri=True)
    dst = sqlite3.connect(destination)
    try:
        src.backup(dst)
    finally:
        dst.close(); src.close()


def write_env_flag() -> None:
    ENV_FILE.parent.mkdir(parents=True, exist_ok=True)
    current = ENV_FILE.read_text(encoding='utf-8') if ENV_FILE.is_file() else ''
    lines = []
    replaced = False
    for line in current.splitlines():
        if re.match(r'^\s*AGENTCONTROL_UNITS\s*=', line):
            if not replaced:
                lines.append('AGENTCONTROL_UNITS=1'); replaced = True
        else:
            lines.append(line)
    if not replaced:
        lines.append('AGENTCONTROL_UNITS=1')
    temp = CONFIG / '.env.isolation.tmp'
    temp.write_text('\n'.join(lines) + '\n', encoding='utf-8')
    os.chmod(temp, 0o600)
    os.replace(temp, ENV_FILE)


def main() -> int:
    if not (re.fullmatch(r'[0-9a-f]{40}', TARGET) and re.fullmatch(r'[0-9a-f]{32}', JOB)):
        return 0
    if env_flag():
        log('already isolated; bootstrap no-op')
        return 0
    stamp = time.strftime('%Y%m%d-%H%M%S', time.gmtime())
    backup = STATE / f'isolation-backup-{stamp}'
    backup.mkdir(mode=0o700, parents=True, exist_ok=True)
    try:
        if ENV_FILE.is_file():
            shutil.copy2(ENV_FILE, backup / 'env'); os.chmod(backup / 'env', 0o600)
        for unit in UNITS:
            source = UNIT_DIR / unit
            if source.exists():
                shutil.copy2(source, backup / unit)
        sqlite_backup(STATE / 'panel.db', backup / 'panel.db')
        sqlite_backup(STATE / 'sessions.db', backup / 'sessions.db')
        (backup / 'metadata.json').write_text(json.dumps({'target': TARGET, 'job': JOB, 'created_at': time.time()}, indent=2), encoding='utf-8')
        log(f'backup created at {backup}')
        for name in UNITS:
            source = INSTALL / name
            if not source.is_file():
                raise RuntimeError(f'missing unit {name}')
            shutil.copy2(source, UNIT_DIR / name)
            os.chmod(UNIT_DIR / name, 0o644)
        subprocess.run(['systemctl', 'daemon-reload'], check=True, timeout=30)
        subprocess.run(['systemctl', 'enable', 'agentcontrol-oc-update.service'], check=True, timeout=30)
        try:
            subprocess.check_output(['systemd-analyze', 'verify', str(UNIT_DIR / 'agentcontrol-opencode.service')], stderr=subprocess.STDOUT, timeout=30)
        except (OSError, subprocess.CalledProcessError, subprocess.TimeoutExpired):
            pass
        stopped = stop_legacy_processes()
        log(f'stopped legacy panel cgroup children: {stopped}')
        write_env_flag()
        log('enabled AGENTCONTROL_UNITS=1; next panel restart owns isolated services')
        return 0
    except Exception as exc:
        log(f'bootstrap failed: {type(exc).__name__}: {exc}')
        try:
            if (backup / 'env').is_file():
                shutil.copy2(backup / 'env', ENV_FILE); os.chmod(ENV_FILE, 0o600)
            else:
                ENV_FILE.unlink(missing_ok=True)
            subprocess.run(['systemctl', 'daemon-reload'], timeout=30, check=False)
            log(f'configuration restored from {backup}')
        except Exception as restore_exc:
            log(f'restore failed: {type(restore_exc).__name__}: {restore_exc}')
        return 0  # never block the already-authorized panel update on optional migration


if __name__ == '__main__':
    sys.exit(main())
