"""Bounded-memory dump writer and generation-based retention."""
import hashlib
import json
import os
import re
import shutil
import sqlite3
import subprocess
import tarfile
import tempfile
import time
from contextlib import closing
from pathlib import Path


def stream(cmd, path, timeout, *, env=None, validate=None, input_data=None):
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as out, \
         tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as err:
        tmp, errors = Path(out.name), Path(err.name)
        try:
            # Stream to a same-filesystem file. Diagnostics never enter the dump.
            try:
                result = subprocess.run(cmd, stdout=out, stderr=err, timeout=timeout,
                                        env={**os.environ, **(env or {})}, input=input_data)
            except subprocess.TimeoutExpired:
                raise
            out.flush()
            if result.returncode or not tmp.stat().st_size:
                raise ValueError(f'dump empty or command failed ({result.returncode}){diagnostic(errors)}')
            os.fsync(out.fileno())
            if validate:
                validate(tmp)
            os.replace(tmp, path)
        finally:
            tmp.unlink(missing_ok=True)
            errors.unlink(missing_ok=True)


def diagnostic(path, limit=2048):
    """Bounded, redacted process error excerpt; never full raw logs or credentials."""
    try:
        with path.open('rb') as handle:
            handle.seek(max(0, path.stat().st_size-limit))
            text = handle.read(limit).decode('utf-8', 'replace')
    except OSError:
        return ''
    text = re.sub(r'[^\x20-\x7e]+', ' ', text)
    text = re.sub(r'(?i)(password|token|secret|authorization|key)\s*[=:]\s*\S+', r'\1=[redacted]', text)
    text = re.sub(r'\bhttps?://\S+', '[url]', text)
    return (': ' + text.strip()[-400:]) if text.strip() else ''


def checksum(path):
    with path.open('rb') as f:
        digest=hashlib.sha256()
        for block in iter(lambda:f.read(1024*1024),b''):digest.update(block)
        return digest.hexdigest()


def atomic_json(path, data):
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    with tempfile.NamedTemporaryFile(dir=path.parent, mode='w', delete=False) as tmp:
        try:
            json.dump(data, tmp, ensure_ascii=False)
            tmp.flush()
            os.fsync(tmp.fileno())
            os.replace(tmp.name, path)
            fd=os.open(path.parent,os.O_DIRECTORY)
            try:os.fsync(fd)
            finally:os.close(fd)
        finally:
            Path(tmp.name).unlink(missing_ok=True)


def archive_state(state_dir, destination, config=Path('/etc/agentcontrol')):
    with tempfile.TemporaryDirectory(dir=destination.parent) as temp:
        root=Path(temp)
        archive=root/'state.tar.gz'
        with tarfile.open(archive,'w:gz') as tar:
            tar.add(config, arcname='agentcontrol')
            for name in ('panel.db','sessions.db'):
                src=state_dir/name
                if not src.exists():
                    continue
                with closing(sqlite3.connect(src.as_uri()+'?mode=ro',uri=True)) as con, closing(sqlite3.connect(root/name)) as dst:
                    con.backup(dst)
                    if dst.execute('PRAGMA integrity_check').fetchall()!=[('ok',)]:
                        raise ValueError('SQLite integrity check failed')
                tar.add(root/name,arcname='state/'+name)
        archive.chmod(0o600)
        os.replace(archive,destination)


def manifest(root,results):
    files=[{'path':str(p.relative_to(root)), 'bytes':p.stat().st_size, 'sha256':checksum(p)}
           for p in root.rglob('*') if p.is_file() and not p.is_symlink()]
    atomic_json(root/'manifest.json',{'format':'agentcontrol-1','run':root.name,'created':time.time(),
          'databases':results,'count':len(files),'files':files})


def prune(folder, current, days):
    cutoff=time.time()-max(1,days)*86400
    for run in folder.iterdir():
        if run==current or run.is_symlink() or not re.fullmatch(r'\d{8}T\d{12}Z',run.name):
            continue
        try:
            meta=json.loads((run/'manifest.json').read_text())
            if (meta['format']=='agentcontrol-1' and meta['run']==run.name and 0<meta['created']<cutoff
                    and not any(p.is_symlink() for p in run.rglob('*'))):
                shutil.rmtree(run)
        except (OSError,KeyError,ValueError,TypeError):
            continue
