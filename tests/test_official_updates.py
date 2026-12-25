import json, sqlite3, tempfile, unittest, time, hashlib
from pathlib import Path
from unittest.mock import patch
import opencode_panel
from panel import releases

class OfficialReleaseTests(unittest.TestCase):
    def test_dynamic_upstream_needs_no_catalog_or_patch(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp)
            entry=dict(version='2.6.7',release_kind='official',source='anomalyco/opencode',
                       revision='a'*40,arch=releases.platform.machine(),archive_sha256='b'*64,
                       data_compatibility='same-schema',approved=True,suspended=False)
            releases.atomic_json(root/'opencode-upstream.json',entry)
            releases.atomic_json(root/'version.json',{'version':'1.0.0'})
            with patch.object(releases,'ROOT',root):
                self.assertFalse((root/'scripts/opencode-verified.json').exists())
                self.assertEqual(releases.candidate('2.4.6',root)['version'],'2.6.7')
                self.assertEqual(releases.candidate('2.4.1',root)['version'],'2.6.7')
                self.assertIsNone(releases.candidate('2.6.7',root))
                for bad in [dict(release_kind='legacy'),dict(suspended=True),dict(revision='main'),dict(archive_sha256='bad'),dict(arch='other')]:
                    releases.atomic_json(root/'opencode-upstream.json',dict(entry,**bad))
                    self.assertIsNone(releases.candidate('2.4.6',root),bad)
    def test_official_validate_requires_immutable_marker(self):
        with tempfile.TemporaryDirectory() as tmp:
            p=Path(tmp);(p/'opencode').write_bytes(b'official-fixture');(p/'revision').write_text('c'*40);(p/'release-kind').write_text('official')
            meta={'release_kind':'official','binary':hashlib.sha256(b'official-fixture').hexdigest(),'revision':'c'*40}
            releases.validate(p,meta)
            (p/'revision').write_text('d'*40)
            with self.assertRaises(ValueError): releases.validate(p,meta)
            with self.assertRaises(ValueError): releases.validate(p,dict(meta,binary='0'*64))
    def test_schedule_is_durable_and_waits_for_idle(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp); triggered=[]
            due=int(time.time())+100
            releases.write_schedule(root,dict(version='2.6.6',due_at=due,stage='scheduled'))
            self.assertIsNone(releases.scheduled_tick({},root,'',lambda:triggered.append(1)))
            self.assertEqual(triggered,[])
            data=releases.read_schedule(root);data['due_at']=time.time()-1;releases.write_schedule(root,data)
            meta={'version':'2.6.6'}
            with patch.object(releases,'runtime',return_value='2.4.6'),patch.object(releases,'candidate',return_value=meta),patch.object(releases,'idle',return_value=False),patch.object(releases,'integration_enabled',return_value=True),patch.object(releases,'status',return_value={}):
                releases.scheduled_tick({},root,'',lambda:triggered.append(1))
            self.assertEqual(triggered,[]);self.assertEqual(releases.read_schedule(root)['stage'],'scheduled')
            with patch.object(releases,'runtime',return_value='2.4.6'),patch.object(releases,'candidate',return_value=meta),patch.object(releases,'idle',return_value=True),patch.object(releases,'integration_enabled',return_value=True),patch.object(releases,'status',return_value={}):
                releases.scheduled_tick({},root,'',lambda:triggered.append(1))
            self.assertEqual(triggered,[1]);state=releases.status(root);self.assertEqual(state['version'],'2.6.6');self.assertEqual(state['stage'],'queued')
    def test_official_web_uses_binary_version_and_does_not_require_local_tree(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);active=root/'current';active.mkdir();(active/'release-kind').write_text('official');(active/'opencode').write_bytes(b'x')
            with patch.object(opencode_panel,'RELEASE_ROOT',root),patch.object(opencode_panel,'find_opencode_bin',return_value=str(active/'opencode')),patch.object(opencode_panel,'binary_version',return_value='2.6.6'):
                self.assertTrue(opencode_panel.official_web_enabled())
                self.assertEqual(opencode_panel.web_build_version(),'2.6.6')
                self.assertFalse(opencode_panel.web_install_required({'state_dir':tmp}))


class SchemaCompatibilityTests(unittest.TestCase):
    def make_db(self,path,statements):
        conn=sqlite3.connect(path)
        for statement in statements:conn.execute(statement)
        conn.commit();conn.close();return path

    def test_additive_schema_migration_is_backward_compatible(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp)
            old=self.make_db(root/'old.db',[
                'CREATE TABLE item (id INTEGER PRIMARY KEY, name TEXT)',
                "CREATE INDEX item_name ON item(name)",
                'CREATE TABLE legacy (id INTEGER PRIMARY KEY)',
            ])
            new=self.make_db(root/'new.db',[
                'CREATE TABLE item (id INTEGER PRIMARY KEY, name TEXT, note TEXT, score INTEGER DEFAULT 0 NOT NULL)',
                'CREATE INDEX item_name ON item(name)',
                'CREATE INDEX item_score ON item(score)',
                'CREATE TABLE legacy (id INTEGER PRIMARY KEY)',
                'CREATE TABLE extra (id INTEGER PRIMARY KEY)',
            ])
            self.assertTrue(releases.schema_backward_compatible(old,new))
            self.assertFalse(releases.schema_backward_compatible(new,old))

    def test_non_additive_schema_changes_are_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp)
            base=self.make_db(root/'base.db',[
                'CREATE TABLE item (id INTEGER PRIMARY KEY, name TEXT)',
                'CREATE INDEX item_name ON item(name)',
                'CREATE TABLE old_only (id INTEGER PRIMARY KEY)',
            ])
            cases={
                'required':[
                    'CREATE TABLE item (id INTEGER PRIMARY KEY, name TEXT, required TEXT NOT NULL)',
                    'CREATE INDEX item_name ON item(name)',
                    'CREATE TABLE old_only (id INTEGER PRIMARY KEY)',
                ],
                'changed_column':[
                    'CREATE TABLE item (id INTEGER PRIMARY KEY, name INTEGER)',
                    'CREATE INDEX item_name ON item(name)',
                    'CREATE TABLE old_only (id INTEGER PRIMARY KEY)',
                ],
                'changed_index':[
                    'CREATE TABLE item (id INTEGER PRIMARY KEY, name TEXT)',
                    'CREATE INDEX item_name ON item(name DESC)',
                    'CREATE TABLE old_only (id INTEGER PRIMARY KEY)',
                ],
                'dropped_table':[
                    'CREATE TABLE item (id INTEGER PRIMARY KEY, name TEXT)',
                    'CREATE INDEX item_name ON item(name)',
                ],
                'dropped_index':[
                    'CREATE TABLE item (id INTEGER PRIMARY KEY, name TEXT)',
                    'CREATE TABLE old_only (id INTEGER PRIMARY KEY)',
                ],
            }
            for name,statements in cases.items():
                with self.subTest(name=name):
                    new=self.make_db(root/(name+'.db'),statements)
                    self.assertFalse(releases.schema_backward_compatible(base,new))

    def test_rollback_accepts_recorded_migration_target_schema(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);releases_root=root/'oc-releases';old=releases_root/'old';old.mkdir(parents=True)
            releases.point(releases_root,old)
            job={'previous':str(old),'from_version':'1.0.0','schema':'old-hash','target_schema':'new-hash'}
            with patch.object(releases,'data_root',return_value=root),patch.object(releases,'schema',return_value='new-hash'),patch.object(opencode_panel,'kill_serve_process'),patch.object(releases,'restart') as restart:
                releases.rollback({},root,'',job)
            self.assertEqual((releases_root/'current').resolve(),old)
            self.assertEqual(releases.status(root)['stage'],'rolled_back')
            self.assertEqual(restart.call_args.args[3],'1.0.0')
            with patch.object(releases,'data_root',return_value=root),patch.object(releases,'schema',return_value='other-hash'),patch.object(opencode_panel,'kill_serve_process'),patch.object(releases,'restart'):
                with self.assertRaises(ValueError):releases.rollback({},root,'',job)

class CurrentReleaseTests(unittest.TestCase):
    def test_current_release_recognized_without_upgrade_candidate(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp)
            entry=dict(version='2.6.7',release_kind='official',source='anomalyco/opencode',revision='a'*40,
                arch=releases.platform.machine(),archive_sha256='b'*64,approved=True,suspended=False)
            releases.atomic_json(root/'opencode-upstream.json',entry)
            with patch.object(releases,'ROOT',root):
                self.assertIsNone(releases.candidate('2.6.7',root))
                self.assertEqual(releases.current_release('2.6.7',root)['version'],'2.6.7')
                self.assertIsNone(releases.current_release('2.4.1',root))

class DynamicOfficialReleaseTests(unittest.TestCase):
    def test_upstream_resolution_is_catalog_free_and_supports_old_installs(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp)
            asset=releases.arch_asset()
            rows=[dict(tag_name='v2.6.7',prerelease=False,draft=False,assets=[dict(name=asset,digest='c'*64)]),
                  dict(tag_name='v2.7.0-rc.1',prerelease=True,draft=False,assets=[])]
            with patch.object(releases,'_fetch_json',return_value=rows),patch.object(releases,'_tag_revision',return_value='d'*40):
                entry=releases.refresh_upstream(root)
            self.assertEqual(entry['version'],'2.6.7')
            self.assertEqual(entry['archive_sha256'],'c'*64)
            self.assertEqual(releases.candidate('2.4.1',root)['version'],'2.6.7')
            self.assertEqual(releases.current_release('2.6.7',root)['version'],'2.6.7')
            self.assertIsNone(releases.current_release('2.4.1',root))
    def test_dynamic_validate_accepts_staged_binary_marker(self):
        import hashlib as _hashlib
        with tempfile.TemporaryDirectory() as tmp:
            p=Path(tmp);data=b'dynamic-official'
            (p/'opencode').write_bytes(data);(p/'revision').write_text('e'*40)
            (p/'release-kind').write_text('official')
            (p/'binary-sha256').write_text(_hashlib.sha256(data).hexdigest())
            meta={'release_kind':'official','revision':'e'*40,'archive_sha256':'f'*64,'version':'2.6.7'}
            releases.validate(p,meta)
            (p/'binary-sha256').write_text('0'*64)
            with self.assertRaises(ValueError): releases.validate(p,meta)
    def test_policy_and_auto_tick_queue_official_update(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);meta={'version':'2.6.7','release_kind':'official'}
            self.assertTrue(releases.read_policy(root)['enabled'])
            self.assertEqual(releases.write_policy(root,{'enabled':False,'interval':60,'allow_major':False}),{'enabled':False,'interval':900,'allow_major':False})
            releases.write_policy(root,{'enabled':True,'interval':3600,'allow_major':True})
            triggered=[]
            with patch.object(releases,'workers') as workers,patch.object(releases,'runtime',return_value='2.4.1'),patch.object(releases,'refresh_upstream',return_value=meta),patch.object(releases,'candidate',return_value=meta),patch.object(releases,'idle',return_value=True):
                workers.enabled.return_value=True
                releases.auto_tick({'opencode_enabled':True},root,'',lambda:triggered.append(1))
            self.assertEqual(triggered,[1])
            job=releases.status(root)
            self.assertEqual((job['version'],job['stage'],job['auto']),('2.6.7','queued',True))

    def test_auto_tick_retries_a_stuck_queued_job_and_keeps_safe_error_codes(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);triggered=[]
            releases.write_policy(root,{'enabled':True,'interval':3600,'allow_major':True})
            releases.write_auto(root,{'last_check_at':time.time(),'next_check_at':time.time()+3600})
            releases.save(root,dict(id='job',version='2.6.7',from_version='2.4.1',auto=True,created_at=time.time()-120),'queued')
            releases.atomic_json(root/'opencode-job.json',dict(releases.status(root),updated_at=time.time()-120))
            with patch.object(releases,'workers') as workers:
                workers.enabled.return_value=True
                releases.auto_tick({'opencode_enabled':True},root,'',lambda:triggered.append(1))
            self.assertEqual(triggered,[1])
            auto=releases.read_auto(root)
            self.assertEqual(auto.get('last_error'),'')
            self.assertIn('last_trigger_at',auto)
            self.assertEqual(releases._error_code(ValueError('migration_not_reversible')),'migration_not_reversible')
            self.assertEqual(releases._error_code(ValueError('plain failure')),'ValueError')

    def test_install_script_authorizes_automatic_isolation_migration(self):
        from pathlib import Path
        text=(Path(__file__).resolve().parents[1]/'install.sh').read_text(encoding='utf-8')
        self.assertIn('AC_TARGET="${BOOTSTRAP_TARGET}" AC_JOB_ID="${BOOTSTRAP_JOB}"',text)
        self.assertIn('bootstrap_isolation.py', (Path(__file__).resolve().parents[1]/'scripts/enable-caddy.sh').read_text(encoding='utf-8'))
