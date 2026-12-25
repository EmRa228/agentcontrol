"""Run only the root-owned service descriptor kept on tmpfs."""
import json,os,re,sys
from pathlib import Path
unit=sys.argv[1]
if not re.fullmatch(r'agentcontrol-(worker@[0-9a-f-]{36}|opencode)\.service',unit):raise SystemExit(64)
path=Path('/run/agentcontrol-services')/unit
if path.is_symlink() or path.stat().st_uid or path.stat().st_mode & 0o077:raise SystemExit(64)
spec=json.loads(path.read_text())
with open(spec['log'],'ab') as log:
    os.dup2(log.fileno(),1);os.dup2(log.fileno(),2)
os.execve(spec['cmd'][0],spec['cmd'],spec['env'])
