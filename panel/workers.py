"""Per-project locking and isolated host systemd services."""
import fcntl
import os
import socket
import subprocess
import time
from contextlib import contextmanager
from pathlib import Path
from .backup_files import atomic_json

RUNTIME=Path('/run/agentcontrol-services')

@contextmanager
def lock(root,key):
    directory=root/'locks'
    directory.mkdir(mode=0o700,parents=True,exist_ok=True)
    with (directory/f'{key}.lock').open('a') as file:
        fcntl.flock(file,fcntl.LOCK_EX)
        yield


def free_port(start,base,count,used):
    for i in range(count):
        port=base+(start-base+i)%count
        if port in used:continue
        with socket.socket() as sock:
            try:sock.bind(('127.0.0.1',port))
            except OSError:continue
            return port
    raise OSError('No free worker ports')


def identity(pid):
    try:
        fields=Path(f'/proc/{pid}/stat').read_text().rsplit(')',1)[1].split()
        if fields[0] in ('Z','X'):return None
        return Path('/proc/sys/kernel/random/boot_id').read_text().strip()+':'+fields[19]
    except (OSError,IndexError):return None


def enabled():
    return os.environ.get('AGENTCONTROL_UNITS')=='1'


def ctl(*args):
    try:
        return subprocess.run(['systemctl',*args],capture_output=True,text=True,timeout=45,check=True).stdout.strip()
    except (subprocess.SubprocessError,OSError) as exc:
        raise OSError('systemd operation failed') from exc


def main_pid(unit):return int(ctl('show',unit,'-p','MainPID','--value') or '0')


class Managed:
    def __init__(self,unit,cmd,env,log):
        self.unit=unit
        if main_pid(unit):raise OSError('Service already running')
        RUNTIME.mkdir(mode=0o700,exist_ok=True)
        atomic_json(RUNTIME/unit,dict(cmd=cmd,env={k:v for k,v in env.items() if not k.startswith(('NOTIFY_SOCKET','INVOCATION_ID','WATCHDOG_','LISTEN_'))},log=str(log)))
        ctl('start',unit)
        self.pid=main_pid(unit)
        if not self.pid:raise OSError('Service did not start')
    def poll(self):return None if main_pid(self.unit) else 1


def stop(unit):
    ctl('stop',unit)
    if main_pid(unit):raise OSError('Service still active')
    (RUNTIME/unit).unlink(missing_ok=True)
