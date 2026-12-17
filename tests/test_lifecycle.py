import tempfile,unittest,threading,sqlite3,json,hashlib,subprocess
from unittest.mock import patch,Mock
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor
import app,opencode_panel
from panel import releases,workers,updates,db
from panel.system_info import Samples

class Lifecycle(unittest.TestCase):
    def setUp(self):
        tmp=tempfile.TemporaryDirectory();self.addCleanup(tmp.cleanup);self.root=Path(tmp.name)
    def test_reviewed_catalog_requires_matching_artifact_and_rollback_path(self):
        catalog=self.root/'scripts';catalog.mkdir()
        patch=catalog/'opencode-web-2.2.0.patch';patch.write_text('fixture patch')
        digest=lambda p:hashlib.sha256(p.read_bytes()).hexdigest()
        entry=dict(version='2.2.0',revision='c'*40,arch=releases.platform.machine(),panel='1.0.0',binary='a'*64,
                   web='b'*64,patch=digest(patch),data_compatibility='same-schema',rollback_from=['2.1.0'],approved=True)
        original=releases.ROOT
        catalog_json=catalog/'opencode-verified.json'
        def candidate(**changes):
            catalog_json.write_text(json.dumps(dict(releases=[dict(entry,**changes)])))
            (catalog/'..').joinpath('version.json').write_text('{"version":"1.0.0"}')
            return releases.candidate('2.1.0')
        try:
            releases.ROOT=self.root
            (self.root/'version.json').write_text('{"version":"1.0.0"}')
            self.assertEqual(candidate()['version'],'2.2.0')
            for changes in [dict(panel='0.9.0'),dict(approved=False),dict(suspended=True),dict(binary='xyz'),
                            dict(patch='0'*64),dict(rollback_from=[]),dict(data_compatibility='migration'),
                            dict(version='2.0.0'),dict(revision='main')]:
                self.assertIsNone(candidate(**changes),changes)
            self.assertIsNone(releases.candidate('not-a-version'))
        finally:
            releases.ROOT=original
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
            self.assertFalse(client.get('/api/opencode/versions').json['eligible'])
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
        for response in [None,{},[1]]:
            with patch.object(releases,'api',return_value=response):self.assertFalse(releases.idle({},''))
    def test_idempotency(self):
        launch=Mock(return_value=({},202));target='a'*40;body=dict(target=target,request_id='b'*32)
        with patch.object(updates,'SHA','c'*40),patch.object(updates.subprocess,'check_output',return_value=target):
            self.assertEqual(updates.request_job(self.root,body,launch)[1],202)
            self.assertEqual(updates.request_job(self.root,body,launch)[1],200)
            self.assertEqual(updates.request_job(self.root,dict(body,target='d'*40),launch)[1],409)
            launch.assert_called_once()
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
