import json, tempfile, unittest, time, hashlib
from pathlib import Path
from unittest.mock import patch
import opencode_panel
from panel import releases

class OfficialReleaseTests(unittest.TestCase):
    def test_official_catalog_needs_no_patch_or_web_hash(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp)
            (root/'scripts').mkdir(); (root/'version.json').write_text('{"version":"1.0.0"}')
            entry=dict(version='2.6.6',release_kind='official',source='anomalyco/opencode',
                       revision='a'*40,arch=releases.platform.machine(),panel='1.0.0',binary='b'*64,
                       data_compatibility='same-schema',rollback_from=['2.4.6'],approved=True)
            (root/'scripts/opencode-verified.json').write_text(json.dumps({'releases':[entry]}))
            with patch.object(releases,'ROOT',root):
                self.assertEqual(releases.candidate('2.4.6')['version'],'2.6.6')
                for bad in [dict(approved=False),dict(suspended=True),dict(revision='main'),dict(binary='bad'),dict(rollback_from=[]),dict(source='other')]:
                    (root/'scripts/opencode-verified.json').write_text(json.dumps({'releases':[dict(entry,**bad)]}))
                    self.assertIsNone(releases.candidate('2.4.6'),bad)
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

class CurrentReleaseTests(unittest.TestCase):
    def test_current_release_recognized_without_upgrade_candidate(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);(root/'scripts').mkdir();(root/'version.json').write_text('{"version":"1.0.0"}')
            entry=dict(version='2.6.6',release_kind='official',source='anomalyco/opencode',revision='a'*40,
                arch=releases.platform.machine(),panel='1.0.0',binary='b'*64,data_compatibility='same-schema',
                rollback_from=['2.4.6'],approved=True,suspended=False)
            (root/'scripts/opencode-verified.json').write_text(__import__('json').dumps({'releases':[entry]}))
            with patch.object(releases,'ROOT',root):
                self.assertIsNone(releases.candidate('2.6.6'))
                self.assertEqual(releases.current_release('2.6.6')['version'],'2.6.6')
                self.assertIsNone(releases.current_release('2.4.1'))
