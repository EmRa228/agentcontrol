import io,os,tempfile,time,unittest,threading,sqlite3,json,hashlib,subprocess
from unittest.mock import patch,Mock
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor
import app,opencode_panel
from panel import releases,workers,updates,db
from panel.system_info import Samples

class Lifecycle(unittest.TestCase):
    def setUp(self):
        tmp=tempfile.TemporaryDirectory();self.addCleanup(tmp.cleanup);self.root=Path(tmp.name)
    def test_dynamic_release_rejects_foreign_arch_or_invalid_metadata(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp)
            entry=dict(version='2.6.7',release_kind='official',source='anomalyco/opencode',
                       revision='a'*40,arch=releases.platform.machine(),archive_sha256='b'*64,approved=True)
            releases.atomic_json(root/'opencode-upstream.json',entry)
            self.assertEqual(releases.candidate('2.4.1',root)['version'],'2.6.7')
            for bad in [dict(release_kind='legacy'),dict(revision='main'),dict(archive_sha256='bad'),
                        dict(arch='foreign'),dict(suspended=True)]:
                releases.atomic_json(root/'opencode-upstream.json',dict(entry,**bad))
                self.assertIsNone(releases.candidate('2.4.1',root),bad)
            self.assertIsNone(releases.candidate('not-a-version',root))
    def test_staging_script_rejects_unapproved_or_busy_inputs(self):
        script=Path('scripts/update-opencode.sh').resolve()
        result=subprocess.run(['bash',str(script),'--version','99.99.99','--stage',str(self.root/'missing')],capture_output=True,text=True)
        self.assertNotEqual(result.returncode,0)
        result=subprocess.run(['bash',str(script),'--version','latest','--stage',str(self.root)],capture_output=True,text=True)
        self.assertNotEqual(result.returncode,0)
        (self.root/'busy').mkdir();(self.root/'busy/file').touch()
        result=subprocess.run(['bash',str(script),'--version','2.2.0','--stage',str(self.root/'busy')],capture_output=True,text=True)
        self.assertNotEqual(result.returncode,0)
    def test_api_unverified(self):
        with patch.object(app,'panel_session_ok',return_value=True),patch.object(app,'auth_enabled',return_value=True),patch.object(app,'resolve_actor',return_value={'role':'admin','name':'test','source':'session'}),patch.object(opencode_panel,'find_opencode_bin',return_value=None),patch.object(app,'STATE_DIR',self.root),app.app.test_client() as client:
            versions=client.get('/api/opencode/versions').json
            self.assertFalse(versions['eligible'])
            self.assertTrue(versions['install_required'])
            for target in ['','99.0.0','2.1.1-rc']:
                self.assertEqual(client.post('/api/opencode/update',json={'version':target}).status_code,409)
    def test_release_failure_and_restore(self):
        self.assertGreater(releases.number('2.10.1'),releases.number('2.9.2'))
        self.assertFalse(releases.number('3.0.0-dev'))
        current=self.root/'oc-releases';current.mkdir();old=current/'old';old.mkdir()
        releases.point(current,current/'new')
        job={'previous':str(old),'from_version':'1.0.0','schema':None}
        with patch.object(releases,'data_root',return_value=self.root),patch.object(opencode_panel,'kill_serve_process'),patch.object(releases,'restart') as restart:
            releases.rollback({},self.root,'',job)
            self.assertEqual((current/'current').resolve(),old)
            self.assertEqual(releases.status(self.root)['stage'],'rolled_back')
            sqlite3.connect(self.root/'opencode.db').close()
            with self.assertRaises(ValueError):releases.rollback({},self.root,'',job)
            self.assertEqual(releases.status(self.root)['stage'],'manual_recovery_required');restart.assert_called_once()
    def test_busy_and_unknown(self):
        with releases.exclusive(self.root),self.assertRaises(BlockingIOError),releases.exclusive(self.root):pass
        for response in [{},[]]:
            with patch.object(releases,'api',return_value=response):self.assertTrue(releases.idle({},''))
        for response in [None,{'active':1},[1],{'active':[]}]:
            with patch.object(releases,'api',return_value=response):self.assertFalse(releases.idle({},''))
        with patch.object(releases,'api',side_effect=[[],{}]):self.assertTrue(releases.idle({},''))
    def test_idempotency(self):
        launch=Mock(return_value=({},202));target='a'*40;body=dict(target=target,request_id='b'*32)
        with patch.object(updates,'SHA','c'*40),patch.object(updates.subprocess,'check_output',return_value=target):
            self.assertEqual(updates.request_job(self.root,body,launch)[1],202)
            self.assertEqual(updates.request_job(self.root,body,launch)[1],200)
            self.assertEqual(updates.request_job(self.root,dict(body,target='d'*40),launch)[1],409)
            launch.assert_called_once()
    def test_internal_update_channel_and_verification_helper(self):
        from scripts import verify_panel_update
        target='a'*40;job='b'*32;token='fixture-updater-token'
        updates.write_runtime_token(self.root,token)
        self.assertEqual(updates.read_runtime_token(self.root),token)
        self.assertEqual(stat_mode(updates.token_path(self.root)),0o600)
        updates.atomic_json(self.root/'update-job.json',dict(id=job,target=target,stage='verifying',updated_at=time.time()))
        lock=self.root/'update.lock';lock.write_text(str(os.getpid()))
        with patch.object(app,'STATE_DIR',self.root),patch.object(app,'UPDATE_LOCK',lock),patch.object(updates,'SHA',target),patch.object(app,'auth_enabled',return_value=True),patch.object(app,'resolve_actor',return_value=None):
            client=app.app.test_client()
            base=f'/api/update/status?runtime=1&internal=1&job_id={job}&updater_pid={os.getpid()}'
            self.assertEqual(client.get(base).status_code,401)
            self.assertEqual(client.get(base,headers={'X-AgentControl-Update-Token':'wrong'}).status_code,401)
            response=client.get(base,headers={'X-AgentControl-Update-Token':token})
            self.assertEqual(response.status_code,200)
            self.assertEqual(response.json['runtime_sha'],target)
            self.assertEqual(response.json['lock_pid'],os.getpid())
            self.assertEqual(response.json['job']['stage'],'verifying')
            self.assertEqual(client.get(base.replace(job,'c'*32),headers={'X-AgentControl-Update-Token':token}).status_code,401)
            self.assertEqual(client.get(base.replace(f'updater_pid={os.getpid()}',f'updater_pid={os.getpid()+1}'),headers={'X-AgentControl-Update-Token':token}).status_code,401)
            self.assertEqual(client.get('/api/update/status?runtime=1').status_code,401)
        payload=json.dumps(dict(isolated=True,runtime_sha=target,lock_pid=os.getpid(),job=dict(id=job,target=target,stage='verifying'))).encode()
        class Response(io.BytesIO):
            status=200
            headers={'Content-Type':'application/json'}
            def __enter__(self):return self
            def __exit__(self,*args):return False
        seen={}
        def fake_urlopen(request,timeout=2):
            seen['url']=request.full_url;seen['auth']=request.headers.get('X-agentcontrol-update-token') or request.headers.get('X-AgentControl-Update-Token')
            return Response(payload)
        with patch.object(verify_panel_update.urllib.request,'urlopen',side_effect=fake_urlopen):
            self.assertTrue(verify_panel_update.verify(30328,target,job,os.getpid(),str(updates.token_path(self.root))))
            self.assertEqual(seen['auth'],token)
            self.assertIn('internal=1',seen['url'])
            self.assertFalse(verify_panel_update.verify(30328,'d'*40,job,os.getpid(),str(updates.token_path(self.root))))
        updates.clear_runtime_token(self.root,token)
        self.assertEqual(updates.read_runtime_token(self.root),'')

    def test_disabled_opencode_blocks_all_start_paths_before_mutation(self):
        from unittest.mock import patch as mpatch
        with mpatch.object(app,'integration_flags',return_value={'cursor_enabled':True,'opencode_enabled':False}), mpatch.object(app,'auth_enabled',return_value=True), mpatch.object(app,'resolve_actor',return_value={'role':'admin','name':'test','source':'session'}), mpatch.object(opencode_panel,'save_secrets') as save, mpatch.object(opencode_panel,'start_serve_process',return_value={'ok':True}) as start:
            client=app.app.test_client()
            for url,body in [
                ('/api/opencode/ensure',None),('/api/opencode/restart',None),('/api/opencode/open/demo',None),
                ('/api/settings/opencode',{'opencode_secrets':{'anthropic_api_key':'fixture'},'restart_serve':True}),
                ('/api/settings/sync',{'model_store':{'fixture':True},'restart_serve':True}),
                ('/api/settings/opencode/network',{'mode':'direct','restart_serve':True}),
                ('/api/settings/opencode/remote/refresh',None),
            ]:
                response=client.post(url,json=body) if body is not None else client.post(url)
                self.assertEqual(response.status_code,409,url)
                self.assertEqual(response.json.get('code'),'integration_disabled',url)
            save.assert_not_called();start.assert_not_called()

    def test_fleet_folder_summary_preserves_activity_timestamps(self):
        folders=[{
            'name':'demo','path':'/demo','running':False,'ready':False,
            'mtime':1234.5,'touched_at':2345.5,
            'mtime_relative':'20m ago','touched_relative':'just now',
            'agent_url':'https://cursor.com/agents#workerId=private',
        }]
        row=app.fleet_folders_summary(folders)[0]
        self.assertEqual(row['mtime'],1234.5)
        self.assertEqual(row['touched_at'],2345.5)
        self.assertEqual(row['mtime_relative'],'20m ago')
        self.assertEqual(row['touched_relative'],'just now')
        self.assertNotIn('agent_url',row)

    def test_list_folders_uses_one_snapshot_and_bounded_parallel_probes(self):
        names=[f'proj{i}' for i in range(12)]
        for name in names:(self.root/name).mkdir()
        state={name:dict(pid=2000+i,identity=f'id:{i}',worker_id=f'00000000-0000-0000-0000-{i:012d}',started_at='2026-01-01T00:00:00+00:00',log_file='x',mgmt_port=32000+i) for i,name in enumerate(names)}
        app.samples.invalidate_prefix('ready:')
        def probe(port):
            time.sleep(.2);return {'http_status':200,'connected':True}
        with patch.object(app,'load_state',side_effect=lambda:dict(state)) as loads, patch.object(app.processes,'identity',side_effect=lambda pid:f'id:{int(pid)-2000}') as identities, patch.object(app,'is_running',return_value=True), patch.object(app,'probe_worker_readyz',side_effect=probe), patch.object(app,'folder_git_status',return_value={'is_repo':False,'has_remote':False}), patch.object(app,'_opencode_healthy',return_value=False), patch.object(app.processes,'enabled',return_value=False), patch.dict(app.CFG,{'scan_root':str(self.root),'cursor_enabled':True,'opencode_enabled':False}):
            started=time.monotonic();folders=app.list_folders();elapsed=time.monotonic()-started
        self.assertEqual(len(folders),12)
        self.assertTrue(all(item['ready'] for item in folders))
        self.assertEqual(loads.call_count,1)
        self.assertLessEqual(identities.call_count,3*len(names)+5)
        self.assertLess(elapsed,1.6)

    def test_worker_ready_cache_is_generation_scoped(self):
        app.samples.invalidate_prefix('ready:')
        old=dict(pid=os.getpid(),identity='generation-a',worker_id='worker-a',started_at='t1',log_file='x',mgmt_port=1)
        new=dict(old,identity='generation-b',worker_id='worker-b',started_at='t2')
        with patch.object(app,'integration_flags',return_value={'cursor_enabled':True,'opencode_enabled':False}), patch.object(app,'is_running',return_value=True), patch.object(app,'_worker_ready',side_effect=lambda name,info:{'called':True,'name':name,'generation':info['identity']}) as probe:
            self.assertTrue(app.worker_ready('demo',old))
            self.assertTrue(app.worker_ready('demo',old))
            self.assertEqual(probe.call_count,1)
            self.assertTrue(app.worker_ready('demo',new))
            self.assertEqual(probe.call_count,2)
        app.invalidate_worker_ready('demo')

    def test_credential_replacement_keeps_old_key_on_write_failure(self):
        old={'id':'cred_old','integrationID':'openrouter','label':'OpenRouter','active':True,'value':{'type':'key','key':'old-key'}}
        incoming=[{'id':'cred_old','integrationID':'openrouter','label':'OpenRouter','active':True,'value':{'type':'key','key':'new-key'}}]
        calls=[]
        def create_fail(cfg,pw,payload):
            calls.append(('create',dict(payload)));raise RuntimeError('create failed')
        with patch.object(opencode_panel,'list_credentials',return_value=[old]), patch.object(opencode_panel,'_create_credential',side_effect=create_fail), patch.object(opencode_panel,'_serve_json_request') as request:
            result=opencode_panel.apply_credentials({},None,incoming)
        self.assertTrue(result['errors']);request.assert_not_called();self.assertFalse(any(c[0]=='delete' for c in calls))
        # Activation failure also leaves the old key in place.
        calls=[]
        def api(cfg,pw,method,path,payload=None,timeout=20):
            calls.append((method,path,payload))
            if method=='POST' and path=='/api/credential':
                return 200,{'data':{'id':'cred_new','integrationID':'openrouter','label':'OpenRouter','active':False,'value':{'type':'key','key':'new-key'}}},b''
            if method=='POST' and path.endswith('/activate'):
                return 503,{'error':{'message':'activate failed'}},b''
            return 500,{},b''
        with patch.object(opencode_panel,'list_credentials',return_value=[old]), patch.object(opencode_panel,'_serve_json_request',side_effect=api):
            result=opencode_panel.apply_credentials({},None,incoming)
        self.assertTrue(result['errors'])
        self.assertFalse(any(method=='DELETE' for method,_,_ in calls))
        self.assertEqual(calls[0][0],'POST')
        self.assertEqual(calls[1][0],'POST')
        # Successful replacement creates a new ID, activates it, then removes the old key.
        calls=[]
        def ok_api(cfg,pw,method,path,payload=None,timeout=20):
            calls.append((method,path,payload))
            if method=='POST' and path=='/api/credential':
                return 200,{'data':{'id':'cred_new','integrationID':'openrouter','label':'OpenRouter','active':False,'value':{'type':'key','key':'new-key'}}},b''
            if method=='POST' and path.endswith('/activate'):return 204,None,b''
            if method=='DELETE':return 204,None,b''
            return 500,{},b''
        with patch.object(opencode_panel,'list_credentials',return_value=[old]), patch.object(opencode_panel,'_serve_json_request',side_effect=ok_api):
            result=opencode_panel.apply_credentials({},None,incoming)
        self.assertEqual(result['errors'],[])
        self.assertEqual([(m,p) for m,p,_ in calls],[('POST','/api/credential'),('POST','/api/credential/cred_new/activate'),('DELETE','/api/credential/cred_old')])
        self.assertNotIn('id',calls[0][2])
        # Retry after a cleanup failure finds the already-created key and removes the old one without creating a duplicate.
        new={'id':'cred_new','integrationID':'openrouter','label':'OpenRouter','active':True,'value':{'type':'key','key':'new-key'}}
        calls=[]
        def retry_api(cfg,pw,method,path,payload=None,timeout=20):
            calls.append((method,path,payload))
            if method=='POST' and path.endswith('/activate'):return 204,None,b''
            if method=='DELETE':return 204,None,b''
            return 500,{},b''
        with patch.object(opencode_panel,'list_credentials',return_value=[old,new]), patch.object(opencode_panel,'_serve_json_request',side_effect=retry_api):
            result=opencode_panel.apply_credentials({},None,incoming)
        self.assertEqual(result['errors'],[]);self.assertEqual(result['created'],0)
        self.assertEqual([(m,p) for m,p,_ in calls],[('POST','/api/credential/cred_new/activate'),('DELETE','/api/credential/cred_old')])

    def test_apply_failure_after_switch_rolls_back_previous_pair(self):
        state=self.root/'state';state.mkdir();releases_root=state/'oc-releases';releases_root.mkdir()
        previous=releases_root/'old-release';previous.mkdir();data=self.root/'data';data.mkdir()
        sqlite3.connect(data/'opencode.db').close()
        job=dict(id='job-1',version='2.0.0',from_version='1.0.0',stage='prepared')
        (releases_root/'job-1').mkdir()
        releases.point(releases_root,previous)
        meta={'version':'2.0.0'}
        with patch.object(releases,'candidate',return_value=meta), patch.object(releases,'validate'), patch.object(releases,'smoke'), patch.object(releases,'idle',return_value=True), patch.object(releases,'data_root',return_value=data), patch.object(releases,'runtime',return_value='1.0.0'), patch.object(releases,'restart',side_effect=[ValueError('restart_failed'),None]) as restart, patch.object(releases.workers,'enabled',return_value=True), patch.object(releases.workers,'main_pid',return_value=123), patch.object(opencode_panel,'web_build_version',return_value='1.0.0'), patch.object(opencode_panel,'kill_serve_process'):
            with self.assertRaises(ValueError):
                releases.execute({'opencode_enabled':True},state,'',job)
        self.assertEqual((releases_root/'current').resolve(),previous)
        self.assertEqual(releases.status(state)['stage'],'rolled_back')
        self.assertEqual(restart.call_args_list[1].args[3],'1.0.0')

    def test_execute_records_and_accepts_additive_migration_schema(self):
        state=self.root/'state';state.mkdir();releases_root=state/'oc-releases';releases_root.mkdir()
        previous=releases_root/'old-release';previous.mkdir();dst=releases_root/'job-1';dst.mkdir()
        data=self.root/'data';data.mkdir();sqlite3.connect(data/'opencode.db').close()
        releases.point(releases_root,previous)
        job=dict(id='job-1',version='2.0.0',from_version='1.0.0',stage='prepared',force=True)
        meta={'version':'2.0.0'}
        schemas=iter(['schema-old','schema-old','schema-new'])
        with patch.object(releases,'candidate',return_value=meta),patch.object(releases,'validate'), \
             patch.object(releases,'schema',side_effect=lambda _:next(schemas)), \
             patch.object(releases,'smoke',return_value={'schema':'schema-new','migrated':True}), \
             patch.object(releases,'data_root',return_value=data),patch.object(releases,'runtime',return_value='1.0.0'), \
             patch.object(releases,'restart'),patch.object(releases.workers,'enabled',return_value=True), \
             patch.object(releases.workers,'main_pid',return_value=123),patch.object(releases,'idle',return_value=True), \
             patch.object(opencode_panel,'web_build_version',return_value='1.0.0'), \
             patch.object(opencode_panel,'kill_serve_process'),patch.object(opencode_panel,'find_opencode_bin',return_value='/old/opencode'):
            releases.execute({'opencode_enabled':True},state,'',job)
        saved=releases.status(state)
        self.assertEqual(saved['stage'],'succeeded')
        self.assertEqual(saved['target_schema'],'schema-new')
        self.assertEqual((releases_root/'current').resolve(),dst)
        self.assertEqual((releases_root/'previous').resolve(),previous)

    def test_start_panel_update_writes_private_token_and_cleans_on_launch_failure(self):
        state=self.root/'state';state.mkdir()
        scripts=self.root/'scripts';scripts.mkdir();(scripts/'panel-update.sh').write_text('#!/bin/bash\n')
        lock=state/'update.lock';target='a'*40;request_id='b'*32
        with patch.object(app,'STATE_DIR',state),patch.object(app,'INSTALL_DIR',self.root),patch.object(app,'UPDATE_LOCK',lock),patch.object(app.processes,'enabled',return_value=True),patch.object(app,'running_inside_docker',return_value=False),patch.object(app.shutil,'which',return_value='/usr/bin/systemd-run'),patch.object(app.subprocess,'Popen',return_value=Mock()) as popen:
            result,code=app.start_panel_update(target,request_id)
            self.assertEqual(code,202,result)
            token_path=updates.token_path(state)
            self.assertEqual(stat_mode(token_path),0o600)
            token=updates.read_runtime_token(state);self.assertTrue(token)
            self.assertIn(f'--setenv=AC_TARGET={target}',popen.call_args.args[0])
            self.assertNotIn(token,' '.join(popen.call_args.args[0]))
        with patch.object(app,'STATE_DIR',state),patch.object(app,'INSTALL_DIR',self.root),patch.object(app,'UPDATE_LOCK',lock),patch.object(app.processes,'enabled',return_value=True),patch.object(app,'running_inside_docker',return_value=False),patch.object(app.shutil,'which',return_value='/usr/bin/systemd-run'),patch.object(app.subprocess,'Popen',side_effect=OSError('launch failed')):
            result,code=app.start_panel_update(target,request_id)
            self.assertEqual(code,500)
            self.assertFalse(updates.token_path(state).exists())

    def test_untargeted_ui_update_can_bootstrap_non_isolated_legacy_panel(self):
        state=self.root/'state';state.mkdir()
        scripts=self.root/'scripts';scripts.mkdir();(scripts/'panel-update.sh').write_text('#!/bin/bash\n')
        lock=state/'update.lock'
        with patch.object(app,'STATE_DIR',state),patch.object(app,'INSTALL_DIR',self.root),patch.object(app,'UPDATE_LOCK',lock), \
             patch.object(app,'releases') as releases, \
             patch.object(app.processes,'enabled',return_value=False), \
             patch.object(app,'reconcile_state',return_value={'legacy':{'pid':123}}), \
             patch.object(app.opencode_panel,'load_serve_state',return_value={'pid':456}), \
             patch.object(app,'running_inside_docker',return_value=False), \
             patch.object(app.shutil,'which',return_value='/usr/bin/systemd-run'), \
             patch.object(app.subprocess,'Popen',return_value=Mock()) as popen:
            releases.status.return_value={}
            result,code=app.start_panel_update()
            self.assertEqual(code,202,result)
            cmd=popen.call_args.args[0]
            self.assertIn('--setenv=AC_TARGET=',cmd)
            self.assertIn('--setenv=AC_JOB_ID=',cmd)

    def test_generation(self):
        store=db.Store(self.root/'workers.db');store.initialize()
        old=dict(pid=1,identity='first',worker_id='w',log_file='x',started_at='1',mgmt_port=32000)
        name='A space تست';store.worker_put(name,old);store.worker_put(name,dict(old,identity='next'));store.worker_delete(name,old)
        self.assertEqual(store.workers()[name]['identity'],'next')
        self.assertNotEqual(workers.free_port(32000,32000,10,{32000}),32000)
    def test_singleflight(self):
        samples=Samples();self.addCleanup(samples.pool.shutdown);gate=threading.Event();fn=Mock(side_effect=lambda:gate.wait(1))
        with ThreadPoolExecutor(4) as pool:
            tasks=[pool.submit(samples.get,'docker',10,fn) for _ in range(4)]
            gate.set();self.assertTrue(all(t.result() for t in tasks));fn.assert_called_once()

def stat_mode(path):
    import stat as stat_mod
    return stat_mod.S_IMODE(path.stat().st_mode)
