"""Identity of the running process, never inferred from a changing checkout."""
import hmac,json, os, re, stat, subprocess, uuid,time
from pathlib import Path
from .backup_files import atomic_json
from .workers import lock

ROOT=Path(__file__).resolve().parents[1]
INSTANCE=uuid.uuid4().hex
VERSION=json.loads((ROOT/'version.json').read_text())['version']
try:
    SHA=subprocess.check_output(['git','rev-parse','HEAD'],cwd=ROOT,timeout=3,text=True,stderr=subprocess.DEVNULL).strip()
except (OSError,subprocess.SubprocessError):SHA=''



def token_path(root):
    return Path(root) / 'update-runtime-token'


def write_runtime_token(root, token):
    path = token_path(root)
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    path.unlink(missing_ok=True)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, 'w', encoding='utf-8') as handle:
        handle.write(token)
        handle.flush()
        os.fsync(handle.fileno())
    os.chmod(path, 0o600)


def read_runtime_token(root):
    path = token_path(root)
    try:
        info = path.lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_mode & 0o077 or info.st_uid != os.geteuid():
            return ''
        return path.read_text(encoding='utf-8').strip()[:256]
    except OSError:
        return ''


def clear_runtime_token(root, expected=None):
    path = token_path(root)
    try:
        if expected is not None and read_runtime_token(root) != expected:
            return
        path.unlink(missing_ok=True)
    except OSError:
        pass


def token_matches(root, supplied):
    expected = read_runtime_token(root)
    return bool(expected and supplied and hmac.compare_digest(expected, str(supplied)))

def status(root):
    try:job=json.loads((root/'update-job.json').read_text())
    except (ValueError,OSError):job={}
    return dict(protocol=2,runtime_sha=SHA,instance_id=INSTANCE,runtime_version=VERSION,job=job)


def request_job(root,body,launch):
    target=body.get('target','');request_id=body.get('request_id','')
    if not isinstance(target,str) or not re.fullmatch('[0-9a-f]{40}',target) or not isinstance(request_id,str) or not re.fullmatch('[0-9a-f]{32}',request_id):
        return {'error':'Expected immutable target and request ID'},400
    with lock(root,'rollout'):
        old=status(root)['job']
        if old.get('id')==request_id:
            if old['target']!=target:return {'error':'request conflict'},409
            return old,200
        if old.get('stage') in ('queued','running') and time.time()-old['updated_at']<1800:return {'error':'busy'},409
        if SHA==target:return {'stage':'already_current'},200
        if not SHA:return {'error':'unknown runtime'},409
        try:
            remote=subprocess.check_output(['git','ls-remote','origin','refs/heads/main'],cwd=ROOT,text=True,timeout=15,stderr=subprocess.DEVNULL)
        except (OSError,subprocess.SubprocessError):return {'error':'release unavailable'},503
        if not remote or remote.split()[0]!=target:return {'error':'release changed'},409
        job=dict(id=request_id,target=target,stage='queued',updated_at=time.time())
        atomic_json(root/'update-job.json',job)
        result,code=launch(target,request_id)
        if code!=202:
            job['stage']='failed';atomic_json(root/'update-job.json',job);return result,code
        return job,202
