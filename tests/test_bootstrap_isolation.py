import importlib.util, json, os, shutil, sqlite3, subprocess, tempfile, unittest
from pathlib import Path
from unittest.mock import patch

SPEC = importlib.util.spec_from_file_location('bootstrap_isolation', Path(__file__).resolve().parents[1] / 'scripts/bootstrap_isolation.py')
mod = importlib.util.module_from_spec(SPEC); SPEC.loader.exec_module(mod)

class BootstrapIsolationTests(unittest.TestCase):
    def fixture(self, tmp):
        root=Path(tmp); install=root/'install'; install.mkdir(); state=root/'state'; state.mkdir(); config=root/'config'; config.mkdir()
        units=root/'units'; units.mkdir()
        for name in mod.UNITS: (install/name).write_text(f'[Unit]\nDescription={name}\n')
        (config/'env').write_text('KEEP_ME=1\nAGENTCONTROL_UNITS=0\nOTHER=two\n'); (config/'env').chmod(0o600)
        db=state/'panel.db'; con=sqlite3.connect(db); con.execute('create table t(x)'); con.execute('insert into t values (1)'); con.commit(); con.close()
        return root,install,state,config,units

    def test_requires_explicit_rollout_and_is_idempotent(self):
        with tempfile.TemporaryDirectory() as tmp:
            root,install,state,config,units=self.fixture(tmp)
            with patch.multiple(mod, INSTALL=install, STATE=state, CONFIG=config, ENV_FILE=config/'env', UNIT_DIR=units, LOG=state/'log', TARGET='', JOB=''):
                self.assertEqual(mod.main(),0)
            (config/'env').write_text('KEEP_ME=1\nAGENTCONTROL_UNITS=1\n')
            with patch.multiple(mod, INSTALL=install, STATE=state, CONFIG=config, ENV_FILE=config/'env', UNIT_DIR=units, LOG=state/'log', TARGET='a'*40, JOB='b'*32), \
                 patch.object(mod,'stop_legacy_processes',side_effect=AssertionError('must not stop processes')):
                self.assertEqual(mod.main(),0)
                self.assertIn('KEEP_ME=1',(config/'env').read_text())
                self.assertIn('AGENTCONTROL_UNITS=1',(config/'env').read_text())

    def test_already_isolated_does_not_touch_processes(self):
        with tempfile.TemporaryDirectory() as tmp:
            root,install,state,config,units=self.fixture(tmp)
            (config/'env').write_text('AGENTCONTROL_UNITS=1\nKEEP=ok\n')
            with patch.multiple(mod, INSTALL=install, STATE=state, CONFIG=config, ENV_FILE=config/'env', UNIT_DIR=units, LOG=state/'log', TARGET='a'*40, JOB='b'*32), \
                 patch.object(mod,'stop_legacy_processes',side_effect=AssertionError('must not stop processes')):
                self.assertEqual(mod.main(),0)
            self.assertIn('KEEP=ok',(config/'env').read_text())

    def test_migrates_with_backup_preserves_env_and_data(self):
        with tempfile.TemporaryDirectory() as tmp:
            root,install,state,config,units=self.fixture(tmp)
            calls=[]
            with patch.multiple(mod, INSTALL=install, STATE=state, CONFIG=config, ENV_FILE=config/'env', UNIT_DIR=units, LOG=state/'log', TARGET='a'*40, JOB='b'*32), \
                 patch.object(mod.subprocess,'run',side_effect=lambda *a,**k:calls.append(a[0])), \
                 patch.object(mod.subprocess,'check_output',return_value=b''), \
                 patch.object(mod,'stop_legacy_processes',return_value=[123,456]) as stop:
                self.assertEqual(mod.main(),0)
                stop.assert_called_once()
            env=(config/'env').read_text();self.assertIn('KEEP_ME=1',env);self.assertIn('OTHER=two',env);self.assertIn('AGENTCONTROL_UNITS=1',env);self.assertNotIn('AGENTCONTROL_UNITS=0',env)
            self.assertEqual((config/'env').stat().st_mode & 0o777,0o600)
            backup=next(state.glob('isolation-backup-*'));self.assertIn('KEEP_ME=1',(backup/'env').read_text())
            self.assertEqual(sqlite3.connect(backup/'panel.db').execute('select x from t').fetchone()[0],1)
            self.assertEqual((units/'agentcontrol-opencode.service').exists(),True)
            self.assertTrue(any('daemon-reload' in c for c in calls))

    def test_legacy_updater_hook_resolves_target_and_job(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp); install=root/'install'; install.mkdir(); scripts=install/'scripts'; scripts.mkdir()
            subprocess.run(['git','init','-q','-b','main',str(install)],check=True)
            subprocess.run(['git','-C',str(install),'config','user.email','t@example.com'],check=True)
            subprocess.run(['git','-C',str(install),'config','user.name','t'],check=True)
            (install/'version.json').write_text('{"version":"1.0.0"}\n')
            subprocess.run(['git','-C',str(install),'add','.'],check=True)
            subprocess.run(['git','-C',str(install),'commit','-qm','fixture'],check=True)
            shutil.copy2(Path(__file__).resolve().parents[1]/'scripts'/'enable-caddy.sh', scripts/'enable-caddy.sh')
            calls=root/'calls.txt'
            (scripts/'bootstrap_isolation.py').write_text(
                "import json,os\n"
                f"with open({str(calls)!r},'a') as f: f.write(json.dumps({{'target':os.environ.get('AC_TARGET'),'job':os.environ.get('AC_JOB_ID')}})+'\\n')\n"
            )
            head=subprocess.check_output(['git','-C',str(install),'rev-parse','HEAD'],text=True).strip()
            env={**os.environ,'INSTALL_DIR':str(install),'STATE_DIR':str(root/'state'),'CONFIG_DIR':str(root/'config'),
                 'CONFIG_FILE':str(root/'missing.yaml'),'AC_ISOLATED':'1','AC_TARGET':'','AC_JOB_ID':''}
            subprocess.run(['bash',str(scripts/'enable-caddy.sh')],env=env,check=True,timeout=30)
            recorded=json.loads(calls.read_text().splitlines()[-1])
            self.assertEqual(recorded['target'],head)
            self.assertRegex(recorded['job'],r'^[0-9a-f]{32}$')

            # Direct Caddy refreshes without an updater marker must not bootstrap.
            env2={**os.environ,'INSTALL_DIR':str(install),'STATE_DIR':str(root/'state'),'CONFIG_DIR':str(root/'config'),
                  'CONFIG_FILE':str(root/'missing.yaml')}
            env2.pop('AC_ISOLATED',None);env2.pop('AC_TARGET',None);env2.pop('AC_JOB_ID',None)
            before=calls.read_text()
            subprocess.run(['bash',str(scripts/'enable-caddy.sh')],env=env2,check=True,timeout=30)
            self.assertEqual(calls.read_text(),before)

    def test_missing_unit_does_not_enable_flag(self):
        with tempfile.TemporaryDirectory() as tmp:
            root,install,state,config,units=self.fixture(tmp)
            (install/'agentcontrol-opencode.service').unlink()
            with patch.multiple(mod, INSTALL=install, STATE=state, CONFIG=config, ENV_FILE=config/'env', UNIT_DIR=units, LOG=state/'log', TARGET='a'*40, JOB='b'*32), \
                 patch.object(mod.subprocess,'run',return_value=None):
                self.assertEqual(mod.main(),0)
            env=(config/'env').read_text();self.assertIn('AGENTCONTROL_UNITS=0',env);self.assertNotIn('AGENTCONTROL_UNITS=1',env)
