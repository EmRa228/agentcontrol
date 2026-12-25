"""Reviewed release catalog, paired activation and crash recovery."""
import sqlite3
from contextlib import closing
import fcntl, hashlib, json, os, platform, re, shutil, socket, subprocess, tempfile, time, uuid
from pathlib import Path
from urllib.request import Request,urlopen
from contextlib import contextmanager
from .backup_files import atomic_json,checksum
from . import workers

ROOT=Path(__file__).resolve().parents[1]
SWITCHING={'switching','verifying','rolling_back','manual_recovery_required'}
UPSTREAM_REPO='anomalyco/opencode'
UPSTREAM_API=f'https://api.github.com/repos/{UPSTREAM_REPO}/releases?per_page=30'
DEFAULT_POLICY={'enabled':True,'interval':21600,'allow_major':True}
AUTO_RETRY_SECONDS=900

def number(v):
    return tuple(map(int,v.split('.'))) if isinstance(v,str) and re.fullmatch(r'\d+\.\d+\.\d+',v) else ()

def state_root(root=None):
    return Path(root) if root is not None else Path(os.environ.get('STATE_DIR','/var/lib/agentcontrol'))

def arch_asset(arch=None):
    arch=arch or platform.machine()
    if arch in ('x86_64','amd64'):return 'opencode-linux-x64-baseline.tar.gz'
    if arch in ('aarch64','arm64'):return 'opencode-linux-arm64.tar.gz'
    raise ValueError('unsupported_arch')

def _fetch_json(url,timeout=10):
    req=Request(url,headers={'User-Agent':'AgentControl','Accept':'application/vnd.github+json'})
    with urlopen(req,timeout=timeout) as response:
        return json.load(response)

def _release_digest(release,asset,version,timeout=10):
    for item in release.get('assets') or []:
        if isinstance(item,dict) and item.get('name')==asset:
            digest=str(item.get('digest') or '').removeprefix('sha256:')
            if re.fullmatch('[a-f0-9]{64}',digest):return digest
    url=f'https://github.com/{UPSTREAM_REPO}/releases/download/v{version}/SHA256SUMS'
    req=Request(url,headers={'User-Agent':'AgentControl'})
    with urlopen(req,timeout=timeout) as response:
        for line in response.read().decode('utf-8','ignore').splitlines():
            parts=line.split()
            if len(parts)>=2 and parts[-1].lstrip('*')==asset and re.fullmatch('[a-f0-9]{64}',parts[0]):
                return parts[0]
    raise ValueError('release_digest_unavailable')

def _tag_revision(version,timeout=20):
    result=subprocess.run(
        ['git','ls-remote',f'https://github.com/{UPSTREAM_REPO}.git',f'refs/tags/v{version}'],
        capture_output=True,text=True,timeout=timeout,check=False,
    )
    for line in result.stdout.splitlines():
        parts=line.split()
        if len(parts)>=2 and re.fullmatch('[a-f0-9]{40}',parts[0]):return parts[0]
    raise ValueError('release_revision_unavailable')

def upstream_valid(entry):
    return (isinstance(entry,dict) and entry.get('release_kind')=='official'
        and entry.get('source',UPSTREAM_REPO) in (None,UPSTREAM_REPO)
        and entry.get('arch')==platform.machine()
        and bool(re.fullmatch('[a-f0-9]{40}',str(entry.get('revision') or '')))
        and bool(re.fullmatch('[a-f0-9]{64}',str(entry.get('archive_sha256') or '')))
        and bool(number(entry.get('version'))) and not entry.get('suspended'))

def refresh_upstream(root=None,timeout=10):
    root=state_root(root);asset=arch_asset()
    try:
        rows=_fetch_json(UPSTREAM_API,timeout)
    except (OSError,ValueError):
        req=Request(f'https://github.com/{UPSTREAM_REPO}/releases/latest',headers={'User-Agent':'AgentControl'})
        rows=[]
        try:
            with urlopen(req,timeout=timeout) as response:
                match=re.search(r'/releases/tag/v?(\d+\.\d+\.\d+)(?:[?#].*)?$',response.geturl())
                if match:rows=[dict(tag_name='v'+match.group(1),prerelease=False,draft=False,assets=[])]
        except (OSError,ValueError):rows=[]
    if not isinstance(rows,list):raise ValueError('invalid_release_list')
    candidates=[]
    for rel in rows:
        if not isinstance(rel,dict) or rel.get('prerelease') or rel.get('draft'):continue
        version=str(rel.get('tag_name') or '').lstrip('v')
        if number(version):candidates.append((number(version),version,rel))
    for _,version,rel in sorted(candidates,reverse=True)[:5]:
        try:
            digest=_release_digest(rel,asset,version,timeout)
            revision=_tag_revision(version,max(10,timeout*2))
        except (OSError,ValueError,TypeError,KeyError):continue
        entry=dict(version=version,release_kind='official',source=UPSTREAM_REPO,revision=revision,
            arch=platform.machine(),asset=asset,archive_sha256=digest,
            data_compatibility='same-schema',approved=True,suspended=False,
            dynamic=True,checked_at=time.time())
        atomic_json(root/'opencode-upstream.json',entry)
        return entry
    raise ValueError('no_official_release_available')

def read_upstream(root=None):
    try:
        data=json.loads((state_root(root)/'opencode-upstream.json').read_text())
        return data if upstream_valid(data) else {}
    except (OSError,ValueError,TypeError):return {}

def normalize_policy(data):
    data=data if isinstance(data,dict) else {}
    enabled=data.get('enabled',DEFAULT_POLICY['enabled'])
    if isinstance(enabled,str):enabled=enabled.strip().lower() not in ('false','0','off','no')
    enabled=bool(enabled)
    try:interval=int(float(data.get('interval',DEFAULT_POLICY['interval'])))
    except (TypeError,ValueError):interval=DEFAULT_POLICY['interval']
    interval=max(900,min(7*86400,interval))
    allow_major=data.get('allow_major',DEFAULT_POLICY['allow_major'])
    if isinstance(allow_major,str):allow_major=allow_major.strip().lower() not in ('false','0','off','no')
    return {'enabled':enabled,'interval':interval,'allow_major':bool(allow_major)}

def read_policy(root):
    try:
        data=json.loads((Path(root)/'opencode-update-policy.json').read_text())
        return normalize_policy(data)
    except (OSError,ValueError,TypeError):return dict(DEFAULT_POLICY)

def write_policy(root,data):
    policy=normalize_policy(data)
    atomic_json(Path(root)/'opencode-update-policy.json',policy)
    return policy

def read_auto(root):
    try:
        data=json.loads((Path(root)/'opencode-auto.json').read_text())
        return data if isinstance(data,dict) else {}
    except (OSError,ValueError,TypeError):return {}

def write_auto(root,data):
    atomic_json(Path(root)/'opencode-auto.json',data)

def integration_enabled(cfg):
    return str(cfg.get('opencode_enabled', True)).lower() not in ('false','0','off','no')

def candidate(installed,root=None):
    if not number(installed): return None
    dynamic=read_upstream(root)
    if dynamic and upstream_valid(dynamic) and number(dynamic['version'])>number(installed):
        return dynamic
    return None

def current_release(installed,root=None):
    """Return the verified upstream release matching the installed version."""
    if not number(installed): return None
    dynamic=read_upstream(root)
    if dynamic and upstream_valid(dynamic) and number(dynamic['version'])==number(installed):
        return dynamic
    return None


def _error_code(exc):
    message=str(exc)
    if re.fullmatch(r'[a-z][a-z0-9_]{1,39}',message):
        return message
    if isinstance(exc,subprocess.TimeoutExpired):return 'timeout'
    if isinstance(exc,subprocess.CalledProcessError):return 'staging_failed'
    return type(exc).__name__

def status(root):
    try:return json.loads((root/'opencode-job.json').read_text())
    except FileNotFoundError:return {}
    except (OSError,ValueError):return {'stage':'manual_recovery_required'}


def save(root,job,stage):
    job.update(stage=stage,updated_at=time.time())
    atomic_json(root/'opencode-job.json',job)


@contextmanager
def exclusive(root):
    with (root/'opencode-install.lock').open('a') as fd:
        fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
        yield


def api(cfg,password,endpoint):
    import opencode_panel as oc
    if cfg.get('opencode_hostname','127.0.0.1') not in ('127.0.0.1','localhost'):raise ValueError('loopback_required')
    req=Request(oc.serve_base_url(cfg)+'/api/'+endpoint,headers={'Authorization':oc._basic_auth_header(password)})
    with urlopen(req,timeout=3) as r:
        response=json.load(r)
        return response.get('data',response) if isinstance(response,dict) else response


def runtime(cfg,password):
    try:return api(cfg,password,'info').get('version')
    except (ValueError,AttributeError,OSError):return None


def empty_collection(value):
    return isinstance(value,(list,dict)) and len(value)==0


def idle(cfg,password):
    try:return empty_collection(api(cfg,password,'session/active')) and empty_collection(api(cfg,password,'pty'))
    except (ValueError,OSError,TypeError,AttributeError):return False


def web_hash(web):
    digest=hashlib.sha256()
    for file in sorted(web.rglob('*')):
        if file.is_symlink():raise ValueError('unexpected_link')
        if file.is_file():digest.update((str(file.relative_to(web))+'\0'+checksum(file)).encode())
    return digest.hexdigest()


def verify_web_files(web,version):
    asset_dirs=[web/'assets',web/'_assets']
    if (not (web/'index.html').is_file() or not (web/'index.html').stat().st_size
        or not any(d.is_dir() and any(d.iterdir()) for d in asset_dirs)
        or not (web/'OPENCODE_VERSION').is_file()
        or (web/'OPENCODE_VERSION').read_text().strip()!=version):
        raise ValueError('invalid_web_artifact')
    index=(web/'index.html').read_text(encoding='utf-8',errors='ignore')
    referenced=re.findall(r'/oc/(?:_assets|assets)/([^"\'?#\s]+)',index)
    if not referenced:raise ValueError('missing_referenced_asset')
    for name in referenced:
        if not any((directory/name).is_file() for directory in asset_dirs):
            raise ValueError('missing_referenced_asset')


def validate(path,meta):
    binary_digest=checksum(path/'opencode')
    if meta.get('binary') and binary_digest!=meta['binary']:
        raise ValueError('invalid_artifact')
    if meta.get('release_kind')=='official':
        if (path/'release-kind').read_text().strip()!='official' or (path/'revision').read_text().strip()!=meta['revision']:
            raise ValueError('invalid_artifact')
        if not meta.get('binary'):
            marker=path/'binary-sha256'
            if not marker.is_file() or marker.read_text().strip()!=binary_digest:
                raise ValueError('invalid_artifact')
        return
    web=path/'web'
    if web_hash(web)!=meta['web']:
        raise ValueError('invalid_artifact')
    verify_web_files(web,meta['version'])


def schema(db):
    if not db.exists():return None
    with closing(sqlite3.connect(db.as_uri()+'?mode=ro',uri=True)) as conn:
        if conn.execute('pragma integrity_check').fetchall()!=[('ok',)]:raise ValueError('database_corrupt')
        rows=conn.execute('select name,sql from sqlite_master order by name').fetchall()
        return hashlib.sha256(json.dumps([rows,conn.execute('pragma user_version').fetchone()]).encode()).hexdigest()


def data_root():
    return Path(os.environ.get('XDG_DATA_HOME',Path.home()/'.local/share'))/'opencode'


def releases_kind(path):
    try:return (path/'release-kind').read_text().strip()
    except OSError:return 'legacy'


def _norm_sql(sql):
    text=str(sql or '').strip().rstrip(';').strip()
    out=[];i=0;n=len(text);quote=None
    while i<n:
        ch=text[i]
        if quote:
            out.append(ch)
            if ch==quote:
                if quote!=']' and i+1<n and text[i+1]==quote:
                    out.append(text[i+1]);i+=2;continue
                quote=None
            i+=1;continue
        if ch in ("'",'"','`'):quote=ch;out.append(ch);i+=1;continue
        if ch=='[':quote=']';out.append(ch);i+=1;continue
        if ch.isspace():
            while i<n and text[i].isspace():i+=1
            if out and out[-1]!=' ':out.append(' ')
            continue
        out.append(ch);i+=1
    return ''.join(out).strip()


def _table_sql_parts(sql):
    text=str(sql or '').strip().rstrip(';').strip()
    quote=None;i=0;open_at=None;n=len(text)
    while i<n:
        ch=text[i]
        if quote:
            if ch==quote:
                if quote!=']' and i+1<n and text[i+1]==quote:i+=2;continue
                quote=None
            i+=1;continue
        if ch in ("'",'"','`'):quote=ch;i+=1;continue
        if ch=='[':quote=']';i+=1;continue
        if ch=='(':open_at=i;break
        i+=1
    if open_at is None:return None
    depth=0;quote=None;i=open_at;close_at=None
    while i<n:
        ch=text[i]
        if quote:
            if ch==quote:
                if quote!=']' and i+1<n and text[i+1]==quote:i+=2;continue
                quote=None
            i+=1;continue
        if ch in ("'",'"','`'):quote=ch;i+=1;continue
        if ch=='[':quote=']';i+=1;continue
        if ch=='(':depth+=1
        elif ch==')':
            depth-=1
            if depth==0:close_at=i;break
        i+=1
    if close_at is None:return None
    body=text[open_at+1:close_at];defs=[];start=0;depth=0;quote=None;i=0;m=len(body)
    while i<m:
        ch=body[i]
        if quote:
            if ch==quote:
                if quote!=']' and i+1<m and body[i+1]==quote:i+=2;continue
                quote=None
            i+=1;continue
        if ch in ("'",'"','`'):quote=ch;i+=1;continue
        if ch=='[':quote=']';i+=1;continue
        if ch=='(':depth+=1
        elif ch==')':depth=max(0,depth-1)
        elif ch==',' and depth==0:
            defs.append(_norm_sql(body[start:i]));start=i+1
        i+=1
    defs.append(_norm_sql(body[start:]))
    return _norm_sql(text[:open_at]),[d for d in defs if d],_norm_sql(text[close_at+1:])


def _definition_column(definition):
    text=str(definition or '').strip()
    if not text:return None
    quoted=text[0] in ('`','"','[')
    if text[0] in ('`','"'):
        q=text[0];i=1;buf=[]
        while i<len(text):
            if text[i]==q:
                if i+1<len(text) and text[i+1]==q:buf.append(q);i+=2;continue
                break
            buf.append(text[i]);i+=1
        else:return None
        name=''.join(buf);rest=text[i+1:].strip()
    elif text[0]=='[':
        end=text.find(']')
        if end<0:return None
        name=text[1:end];rest=text[end+1:].strip()
    else:
        match=re.match(r'([A-Za-z_][A-Za-z0-9_$]*)(.*)$',text,re.S)
        if not match:return None
        name=match.group(1);rest=match.group(2).strip()
    if not name or not rest or (not quoted and name.upper() in {'CONSTRAINT','PRIMARY','UNIQUE','CHECK','FOREIGN'}):
        return None
    return name


def _quote_ident(name):
    return '"'+str(name).replace('"','""')+'"'


def schema_backward_compatible(old_db,new_db):
    """Allow additive migrations that keep the previous binary usable on the DB."""
    old_db=Path(old_db);new_db=Path(new_db)
    with closing(sqlite3.connect(old_db.as_uri()+'?mode=ro',uri=True)) as old,closing(sqlite3.connect(new_db.as_uri()+'?mode=ro',uri=True)) as new:
        if old.execute('pragma user_version').fetchone()!=new.execute('pragma user_version').fetchone():
            return False
        def objects(conn):
            return {(kind,name):(table,sql) for kind,name,table,sql in conn.execute(
                "select type,name,tbl_name,sql from sqlite_master where name not like 'sqlite_%' order by name")}
        before=objects(old);after=objects(new)
        for key,(table,sql) in before.items():
            if key not in after:return False
            new_table,new_sql=after[key]
            if table!=new_table:return False
            if key[0]!='table':
                if _norm_sql(sql)!=_norm_sql(new_sql):return False
                continue
            if _norm_sql(sql)==_norm_sql(new_sql):continue
            old_parts=_table_sql_parts(sql);new_parts=_table_sql_parts(new_sql)
            if not old_parts or not new_parts:return False
            old_prefix,old_defs,old_suffix=old_parts
            new_prefix,new_defs,new_suffix=new_parts
            if old_prefix!=new_prefix or old_suffix!=new_suffix:return False
            cursor=0;extras=[]
            for definition in new_defs:
                if cursor<len(old_defs) and definition==old_defs[cursor]:
                    cursor+=1
                else:
                    extras.append(definition)
            if cursor!=len(old_defs):return False
            extra_names=[]
            for definition in extras:
                name=_definition_column(definition)
                if not name:return False
                extra_names.append(name)
            table_name=key[1]
            old_cols=list(old.execute(f'pragma table_xinfo({_quote_ident(table_name)})'))
            new_cols=list(new.execute(f'pragma table_xinfo({_quote_ident(table_name)})'))
            old_by_name={row[1]:row for row in old_cols}
            new_by_name={row[1]:row for row in new_cols}
            if any(new_by_name.get(name)!=row for name,row in old_by_name.items()):return False
            added=[row for row in new_cols if row[1] not in old_by_name]
            if [row[1] for row in added]!=extra_names:return False
            for row in added:
                _,_,_,notnull,default,primary,hidden=row
                if hidden!=0 or primary!=0:return False
                if notnull and (default is None or str(default).strip().upper()=='NULL'):return False
        return True


def _smoke_runtime(binary,version,home,port,password,*,official=False,schema_db=None,baseline_db=None,before=None):
    env=dict(HOME=str(home),PATH='/usr/bin:/bin',OPENCODE_SERVER_PASSWORD=password,XDG_DATA_HOME=str(Path(home)/'data'),XDG_CONFIG_HOME=str(Path(home)/'config'),XDG_CACHE_HOME=str(Path(home)/'cache'))
    with subprocess.Popen([str(binary),'serve','--hostname','127.0.0.1','--port',str(port)],cwd=str(home),env=env,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL) as proc:
        try:
            for _ in range(60):
                if proc.poll() is not None:break
                cfg={'opencode_port':port}
                if runtime(cfg,password)==version:
                    if runtime(cfg,'invalid') is not None:raise ValueError('auth_required')
                    if not empty_collection(api(cfg,password,'session/active')) or not empty_collection(api(cfg,password,'pty')):
                        raise ValueError('isolation_check_failed')
                    after=schema(schema_db) if schema_db else None
                    if baseline_db and schema_db and after!=before:
                        if not schema_backward_compatible(baseline_db,schema_db):raise ValueError('migration_not_reversible')
                    if official:
                        import opencode_panel as oc
                        req=Request(oc.serve_base_url(cfg)+'/',headers={'Authorization':oc._basic_auth_header(password)})
                        with urlopen(req,timeout=5) as web_response:
                            html=web_response.read(200000).decode('utf-8','ignore')
                            if web_response.status!=200 or '<html' not in html.lower() or not any(x in html for x in ('<script','_assets','assets/')):
                                raise ValueError('official_web_check_failed')
                    check_sse(cfg,password)
                    return after
                time.sleep(.5)
            raise ValueError('smoke_failed')
        finally:
            proc.terminate()
            try:proc.wait(5)
            except subprocess.TimeoutExpired:proc.kill()


def smoke(path,version,source=None,rollback_binary=None,rollback_version=None):
    path=Path(path);official=releases_kind(path)=='official'
    if not official: verify_web_files(path/'web',version)
    with tempfile.TemporaryDirectory() as home, socket.socket() as sock:
        sock.bind(('127.0.0.1',0));port=sock.getsockname()[1];sock.close()
        db=Path(home)/'data/opencode/opencode.db';before=None;source=Path(source) if source else None
        if source:
            db.parent.mkdir(parents=True,mode=0o700)
            with closing(sqlite3.connect(source.as_uri()+'?mode=ro',uri=True)) as src,closing(sqlite3.connect(db)) as dest:
                src.backup(dest)
            before=schema(db)
        password=uuid.uuid4().hex
        after=_smoke_runtime(path/'opencode',version,Path(home),port,password,
            official=official,schema_db=db if source else None,baseline_db=source,before=before)
        migrated=bool(source and after!=before)
        if migrated and rollback_binary:
            rollback_home=Path(home)/'rollback';rdb=rollback_home/'data/opencode/opencode.db'
            rdb.parent.mkdir(parents=True,mode=0o700)
            with closing(sqlite3.connect(db.as_uri()+'?mode=ro',uri=True)) as src,closing(sqlite3.connect(rdb)) as dest:
                src.backup(dest)
            with socket.socket() as rsock:
                rsock.bind(('127.0.0.1',0));rport=rsock.getsockname()[1]
            rollback_after=_smoke_runtime(Path(rollback_binary),rollback_version or version,rollback_home,rport,password,
                schema_db=rdb)
            if rollback_after!=after:raise ValueError('migration_not_reversible')
        return {'schema':after,'migrated':migrated}


def check_sse(cfg,password):
    import opencode_panel as oc
    from urllib.error import HTTPError,URLError
    for path in ('/api/event','/global/event'):
        url=oc.serve_base_url(cfg)+path
        req=Request(url,headers={'Authorization':oc._basic_auth_header(password),'Accept':'text/event-stream'})
        try:
            with urlopen(req,timeout=5) as response:
                if response.status==200 and 'text/event-stream' in (response.headers.get('Content-Type') or '').lower():
                    return
        except (HTTPError,URLError,OSError):
            continue
    raise ValueError('sse_check_failed')

def releases_dir(root):
    return root/'oc-releases'

def point(root,path,name="current"):
    temp=root/f'.link-{uuid.uuid4().hex}'
    temp.symlink_to(path);os.replace(temp,root/name)
    fd=os.open(root,os.O_DIRECTORY)
    try:os.fsync(fd)
    finally:os.close(fd)


def restart(cfg,root,password,version):
    import opencode_panel as oc
    if not oc.start_serve_process(cfg,root,password,force=True).get('ok'):raise ValueError('restart_failed')
    for _ in range(3):
        if runtime(cfg,password)!=version or oc.web_build_version()!=version:raise ValueError('version_mismatch')
        time.sleep(2)


def rollback(cfg,root,password,job):
    save(root,job,'rolling_back')
    try:
        import opencode_panel as oc
        oc.kill_serve_process(root)
        allowed={job['schema']} if 'schema' in job else set()
        if 'target_schema' in job:allowed.add(job['target_schema'])
        if schema(data_root()/'opencode.db') not in allowed:raise ValueError('incompatible_data')
        point(root/'oc-releases',Path(job['previous']))
        restart(cfg,root,password,job['from_version'])
        save(root,job,'rolled_back')
    except Exception:
        save(root,job,'manual_recovery_required');raise


def execute(cfg,root,password,job):
    import opencode_panel as oc
    force=job.get('force') is True
    with exclusive(root):
        if job['stage'] in SWITCHING:
            if job['stage']!='manual_recovery_required':rollback(cfg,root,password,job)
            return
        try:
            old=job['from_version'];version=job['version'];meta=candidate(old,root=root)
            if not workers.enabled() or not integration_enabled(cfg) or not meta or meta['version']!=version or runtime(cfg,password)!=old or oc.web_build_version()!=old:raise ValueError('preflight')
            releases=root/'oc-releases';releases.mkdir(mode=0o700,exist_ok=True)
            dst=releases/job['id']
            if job['stage'] in ('queued','running'):
                save(root,job,'running')
                if shutil.disk_usage(root).free<2**30:raise ValueError('space')
                if dst.is_symlink():
                    raise ValueError('staging_path_invalid')
                if dst.exists():shutil.rmtree(dst)
                dst.mkdir(mode=0o700)
                env={**os.environ,'STATE_DIR':str(root),'AC_REVISION':meta['revision']}
                if meta.get('archive_sha256'):env['AC_ARCHIVE_SHA256']=meta['archive_sha256']
                if meta.get('binary'):env['AC_BINARY_HASH']=meta['binary']
                subprocess.run(['bash',str(ROOT/'scripts/update-opencode.sh'),'--version',version,'--stage',str(dst)],check=True,timeout=1800,env=env)
                validate(dst,meta);smoke(dst,version);save(root,job,'prepared')
                if not force:return
            else:
                validate(dst,meta)
            if not integration_enabled(cfg):raise ValueError('integration_disabled')
            if not force and not idle(cfg,password):save(root,job,'waiting_for_idle');return
            current=releases/'current'
            if not current.exists():
                prev=Path(tempfile.mkdtemp(dir=releases,prefix='legacy-'))
                shutil.copy2(oc.find_opencode_bin(cfg),prev/'opencode')
                current_root=releases_dir(root)/'current'
                if releases_kind(current_root)=='official':
                    shutil.copy2(current_root/'release-kind',prev/'release-kind'); shutil.copy2(current_root/'revision',prev/'revision')
                elif oc.opencode_web_root().is_dir():
                    shutil.copytree(oc.opencode_web_root(),prev/'web')
            else:prev=current.resolve()
            if not workers.main_pid('agentcontrol-opencode.service'):raise ValueError('legacy_owner')
            database=data_root()/'opencode.db'
            if not database.is_file():raise ValueError('unknown_database')
            job['schema']=schema(database)
            previous_binary=oc.find_opencode_bin(cfg)
            smoke_result=smoke(dst,version,database,rollback_binary=previous_binary,rollback_version=old)
            if isinstance(smoke_result,dict) and smoke_result.get('schema'):
                job['target_schema']=smoke_result['schema']
            if schema(database)!=job['schema']:raise ValueError('schema_changed')
            job['previous']=str(prev)
            point(releases,prev,'previous')
            save(root,job,'switching')
            if not force and not idle(cfg,password):save(root,job,'waiting_for_idle');return
            oc.kill_serve_process(root)
            data=data_root()
            if data.exists():shutil.copytree(data,releases/('snapshot-'+job['id']),symlinks=True)
            point(releases,dst);save(root,job,'verifying')
            restart(cfg,root,password,version)
            allowed={job['schema']}
            if 'target_schema' in job:allowed.add(job['target_schema'])
            if schema(database) not in allowed:raise ValueError('schema_changed')
            save(root,job,'succeeded')
        except Exception as exc:
            job['error_code']=_error_code(exc)
            if job['stage'] in SWITCHING:rollback(cfg,root,password,job)
            else:save(root,job,'failed')
            raise


# ---- durable idle-safe OpenCode schedule (standalone panel; no browser timer) ----
def schedule_path(root):
    return root/'opencode-schedule.json'

def read_schedule(root):
    try:
        data=json.loads(schedule_path(root).read_text())
        return data if isinstance(data,dict) else {}
    except (OSError,ValueError): return {}

def write_schedule(root, data):
    atomic_json(schedule_path(root), data)
    return data

def _manual_scheduled_tick(cfg, root, password, trigger, data):
    try:
        if time.time() < float(data.get('due_at') or 0):
            return None
        installed=runtime(cfg,password)
        meta=candidate(installed,root=root)
        if not meta or meta.get('version')!=data.get('version') or not integration_enabled(cfg): raise ValueError('preflight')
        job=status(root)
        stage=job.get('stage')
        if job.get('version')==data['version'] and stage in ('succeeded',):
            data.update(stage='completed', completed_at=time.time()); write_schedule(root,data); return data
        if job.get('version')==data['version'] and stage in ('failed','rolled_back','manual_recovery_required'):
            data.update(stage=stage, error_code=job.get('error_code') or ''); write_schedule(root,data); return data
        if stage in SWITCHING or stage in ('queued','running','applying'):
            if data.get('stage')!='preparing': data.update(stage='preparing'); write_schedule(root,data)
            return data
        if job.get('version')==data['version'] and stage in ('prepared','waiting_for_idle') and (job.get('force') is True or idle(cfg,password)):
            with exclusive(root):
                current=status(root)
                if current.get('id')==job.get('id'):
                    current.update(stage='applying',updated_at=time.time()); atomic_json(root/'opencode-job.json',current)
            data.update(stage='waiting_for_idle', job_id=job.get('id')); write_schedule(root,data)
            trigger(); return data
        if not (job.get('version')==data['version'] and stage in ('prepared','waiting_for_idle')):
            if not idle(cfg,password): return data
            with exclusive(root):
                current=status(root)
                if current.get('stage') in SWITCHING|{'queued','running','applying','prepared','waiting_for_idle'}: return data
                created=dict(id=uuid.uuid4().hex,version=data['version'],from_version=installed,created_at=time.time())
                save(root,created,'queued')
            data.update(stage='preparing', job_id=created['id']); write_schedule(root,data)
            trigger()
        return data
    except Exception as exc:
        data.update(stage='failed', error_code=_error_code(exc), updated_at=time.time()); write_schedule(root,data)
        return data

def auto_tick(cfg, root, password, trigger):
    """Durable automatic official OpenCode updates. Network/policy/tick work is
    throttled; execute() still owns artifact checks, idle wait and rollback."""
    policy=read_policy(root)
    if not policy['enabled'] or not cfg: return None
    if not integration_enabled(cfg) or not workers.enabled(): return None
    root=Path(root);now=time.time();auto=read_auto(root);job=status(root);stage=job.get('stage')
    if job.get('auto') and stage in SWITCHING|{'queued','running','applying'}:
        stale=now-float(job.get('updated_at') or 0)>=60
        if stale and stage in {'queued','running','applying'}:
            try:
                trigger()
                auto.update(last_error='',last_trigger_at=now,updated_at=now)
            except Exception as exc:
                auto.update(last_error=_error_code(exc),last_trigger_at=now,updated_at=now)
            write_auto(root,auto)
        return auto
    if job.get('auto') and stage in ('prepared','waiting_for_idle'):
        if idle(cfg,password) or job.get('force') is True:
            with exclusive(root):
                current=status(root)
                if current.get('id')==job.get('id') and current.get('stage') in ('prepared','waiting_for_idle'):
                    current.update(stage='applying',updated_at=now);atomic_json(root/'opencode-job.json',current)
            try:trigger()
            except Exception as exc:
                auto.update(last_error=_error_code(exc),updated_at=now);write_auto(root,auto)
        elif stage!='waiting_for_idle':
            job.update(stage='waiting_for_idle',updated_at=now);atomic_json(root/'opencode-job.json',job)
        return auto
    if now < float(auto.get('next_check_at') or 0): return auto
    installed=runtime(cfg,password)
    if not number(installed):
        auto.update(last_check_at=now,next_check_at=now+AUTO_RETRY_SECONDS,last_error='runtime_unavailable',updated_at=now)
        write_auto(root,auto);return auto
    cache=read_upstream(root)
    if not upstream_valid(cache) or now-float(cache.get('checked_at') or 0)>=policy['interval']:
        try:cache=refresh_upstream(root)
        except Exception as exc:
            auto.update(last_check_at=now,next_check_at=now+min(policy['interval'],AUTO_RETRY_SECONDS*2),last_error=_error_code(exc),updated_at=now)
            write_auto(root,auto);return auto
    auto.update(last_check_at=now,next_check_at=now+policy['interval'],updated_at=now)
    meta=candidate(installed,root=root)
    if not meta:
        auto['last_error']='';write_auto(root,auto);return auto
    if not policy['allow_major'] and number(meta['version'])[0]!=number(installed)[0]:
        auto['last_error']='major_version_disabled';write_auto(root,auto);return auto
    if job.get('version')==meta['version'] and stage in ('failed','rolled_back','manual_recovery_required'):
        auto['last_error']=str(job.get('error_code') or stage)
        if stage=='manual_recovery_required' or now-float(job.get('updated_at') or 0)<max(900,policy['interval']):
            write_auto(root,auto);return auto
    if stage in SWITCHING|{'queued','running','applying','prepared','waiting_for_idle'}:
        write_auto(root,auto);return auto
    try:
        with exclusive(root):
            current=status(root)
            if current.get('stage') in SWITCHING|{'queued','running','applying','prepared','waiting_for_idle'}:
                write_auto(root,auto);return auto
            created=dict(id=uuid.uuid4().hex,version=meta['version'],from_version=installed,created_at=now,auto=True)
            save(root,created,'queued')
    except BlockingIOError:
        write_auto(root,auto);return auto
    auto.update(last_attempt_at=now,last_version=meta['version'],last_error='',updated_at=now)
    write_auto(root,auto)
    try:trigger()
    except Exception as exc:
        auto['last_error']=_error_code(exc);write_auto(root,auto)
    return auto

def scheduled_tick(cfg, root, password, trigger):
    """Called by the panel monitor. Manual due schedules take precedence; then
    automatic official updates run under the durable policy."""
    data=read_schedule(root)
    if data and data.get('stage') in ('scheduled','preparing','waiting_for_idle'):
        return _manual_scheduled_tick(cfg,root,password,trigger,data)
    return auto_tick(cfg,root,password,trigger)
