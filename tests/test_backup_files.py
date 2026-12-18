import os
import json
import shutil
import subprocess
import sys
import tempfile
import sqlite3
import tarfile
import unittest
from pathlib import Path
from scripts import backup
from panel.backup_files import stream,archive_state,manifest,prune,atomic_json
from panel.backup_config import backup_check,load_backup_status

class Files(unittest.TestCase):
    def setUp(self):
        d=tempfile.TemporaryDirectory(); self.addCleanup(d.cleanup);self.root=Path(d.name)
    def test_stream_and_failure(self):
        p=self.root/'dump'
        stream([sys.executable,'-c',"import sys;print('a'*8000);print('warning',file=sys.stderr)"],p,5)
        for script in ['exit(1)','import time;time.sleep(2)']:
            with self.assertRaises((ValueError,subprocess.TimeoutExpired)):
                stream([sys.executable,'-c',script],p,.2)
        self.assertEqual(p.read_bytes(),b'a'*8000+b'\n')
        with self.assertRaisesRegex(ValueError,r'password=\[redacted\]'):
            stream([sys.executable,'-c',"import sys;print('password=secret-token',file=sys.stderr);sys.exit(1)"],self.root/'bad',5)
    def test_independent_status(self):
        backup.save_status(self.root,dict(kind='daily',status='ok',last_run_ts=100))
        backup.save_status(self.root,dict(kind='daily',status='partial',last_run_ts=200,message='one dump failed'))
        data=load_backup_status(self.root)
        self.assertEqual(data['daily']['last_success'],100)
        self.assertEqual(backup_check(data,enabled=True,now=700)['status'],'warning')
        backup.save_status(self.root,dict(kind='verify',status='ok',last_run_ts=300))
        data=load_backup_status(self.root)
        self.assertEqual(data['verify']['status'],'ok')
        self.assertEqual(backup_check(data,enabled=True,now=700)['status'],'warning')
        backup.save_status(self.root,dict(kind='daily',status='failed',last_run_ts=400,message='dump failed'))
        backup.save_status(self.root,dict(kind='verify',status='ok',last_run_ts=500))
        data=load_backup_status(self.root)
        self.assertEqual(data['daily']['last_success'],100)
        self.assertEqual(backup_check(data,enabled=True,now=700)['status'],'critical')
        backup.save_status(self.root,dict(kind='daily',status='ok',last_run_ts=600))
        data=load_backup_status(self.root)
        self.assertEqual(data['daily']['last_success'],600)
        self.assertEqual(backup_check(data,enabled=True,now=700)['status'],'ok')

    def test_verify_sample_rotation_prefers_dump_files(self):
        files=[
            {'path':'manifest.json','sha256':'a'*64},
            {'path':'state.tar.gz','sha256':'b'*64},
            {'path':'postgres/000000.dump','sha256':'c'*64},
            {'path':'mongo/all.archive.gz','sha256':'d'*64},
        ]
        first=backup.pick_verify_sample(files,now=86400*10)
        second=backup.pick_verify_sample(files,now=86400*11)
        self.assertNotEqual(first['path'],second['path'])
        self.assertTrue(all(backup.pick_verify_sample(files,now=86400*i)['path'].startswith(('postgres/','mongo/')) for i in range(4)))
        state_only=[{'path':'manifest.json','sha256':'a'*64},{'path':'state.tar.gz','sha256':'b'*64}]
        self.assertEqual(backup.pick_verify_sample(state_only)['path'],'state.tar.gz')

    def test_partial_and_busy_run_history(self):
        from panel.db import Store
        store=Store(self.root/'panel.db');store.initialize()
        backup.record_run(store,'daily','partial',2.0,'one dump failed',{})
        backup.record_run(store,'daily','busy',0.0,'backup already running',{})
        backup.record_run(store,'daily','ok',3.0,'done',{})
        runs=store.backup_runs_list()
        self.assertEqual([r['status'] for r in runs],['ok','busy','partial'])
        self.assertEqual(store.backup_runs_last_success('daily'),runs[0]['ts'])
        from unittest.mock import patch
        with patch.object(backup,'take_lock',return_value=False), patch.dict(os.environ,{'STATE_DIR':str(self.root)}):
            old_argv=sys.argv;sys.argv=['backup.py','run']
            try:self.assertEqual(backup.main(),75)
            finally:sys.argv=old_argv
        runs=Store(self.root/'panel.db').backup_runs_list()
        self.assertEqual(runs[0]['status'],'busy')
    def test_wal(self):
        config=self.root/'config';config.mkdir()
        con=sqlite3.connect(self.root/'panel.db');self.addCleanup(con.close)
        con.executescript('pragma journal_mode=wal;create table t(v);insert into t values (42);')
        out=self.root/'state.tar.gz';archive_state(self.root,out,config)
        with tarfile.open(out) as f:f.extract('state/panel.db',self.root,filter='data')
        restored=sqlite3.connect(self.root/'state/panel.db');self.addCleanup(restored.close)
        self.assertEqual(restored.execute('select v from t').fetchone()[0],42)
    def test_retention(self):
        for i in range(3):
            run=self.root/f'20200101T00000000000{i}Z';run.mkdir()
            if i: atomic_json(run/'manifest.json',dict(created=1,format='agentcontrol-1',run=run.name))
        prune(self.root,run,1)
        self.assertEqual(len(list(self.root.iterdir())),2);self.assertTrue(run.exists())
    @unittest.skipUnless(shutil.which('restic'),'restic unavailable')
    def test_restore(self):
        env={**os.environ,'RESTIC_PASSWORD':'disposable','RESTIC_REPOSITORY':str(self.root/'repo'),'RESTIC_CACHE_DIR':str(self.root/'cache')}
        subprocess.run(['restic','init'],env=env,check=True,stdout=subprocess.DEVNULL)
        run=self.root/'sample';run.mkdir();(run/'file').write_bytes(b'data')
        nested=run/'nested';nested.mkdir();(nested/'deep.bin').write_bytes(b'nested-data')
        manifest(run,[])
        cfg={'restic':{'paths':[str(run)]},'_run':run}
        ok,msg=backup.restic_backup(cfg,env)
        self.assertTrue(backup.restic_verify(cfg,env)[0])
        self.assertTrue(ok,msg)
        subprocess.run(['restic','restore',msg.split()[-1],'--target',str(self.root/'restore')],env=env,check=True,stdout=subprocess.DEVNULL)
        self.assertEqual((self.root/'restore'/run.relative_to('/')/'file').read_bytes(),b'data')
        self.assertEqual((self.root/'restore'/run.relative_to('/')/'nested'/'deep.bin').read_bytes(),b'nested-data')

    def test_backup_lock_path_matches_panel_check(self):
        from unittest.mock import patch
        from panel import backup_config
        with tempfile.TemporaryDirectory() as tmp, \
             patch.object(backup, 'LOCK', Path(tmp) / 'backup.lock.flock'), \
             patch.object(backup, '_lock_fd', None):
            self.assertTrue(backup.take_lock())
            try:
                self.assertTrue(backup_config.backup_running(tmp))
            finally:
                backup._lock_fd.close()
                backup._lock_fd = None
            self.assertFalse(backup_config.backup_running(tmp))

    def test_restic_operations_remove_stale_locks_first(self):
        from unittest.mock import patch
        calls=[]
        def fake_run(cmd, env=None, timeout=0):
            calls.append(cmd[1])
            return (0, '')
        with patch.object(backup, 'run', side_effect=fake_run), \
             patch.object(backup.Path, 'is_file', return_value=True), \
             patch.object(backup.shutil, 'which', return_value='/usr/bin/restic'):
            self.assertTrue(backup.restic_maintain({'restic': {}}, {'RESTIC_REPOSITORY': 'local'})[0])
            self.assertEqual(calls[:2], ['unlock', 'forget'])
            with patch.object(backup, 'run', return_value=(1, 'lock failed')):
                self.assertEqual(backup.restic_unlock({'RESTIC_REPOSITORY': 'local'}),
                                 (False, 'restic unlock failed'))

    @unittest.skipUnless(shutil.which('restic'),'restic unavailable')
    def test_restic_retention_groups_variable_dump_paths(self):
        env={**os.environ,'RESTIC_PASSWORD':'disposable','RESTIC_REPOSITORY':str(self.root/'retention-repo'),'RESTIC_CACHE_DIR':str(self.root/'retention-cache')}
        subprocess.run(['restic','init'],env=env,check=True,stdout=subprocess.DEVNULL)
        files=self.root/'files';files.mkdir();(files/'keep').write_text('data')
        for i in range(3):
            run=self.root/f'runs/run{i}';run.mkdir(parents=True);(run/'state.tar.gz').write_text('state');manifest(run,[])
            cfg={'_run':run,'restic':{'paths':[str(files)]}}
            self.assertTrue(backup.restic_backup(cfg,env)[0])
        subprocess.run(['restic','backup','--tag','unrelated',str(files)],env=env,check=True,stdout=subprocess.DEVNULL)
        cfg={'restic':{'paths':[],'keep_last':1,'keep_daily':1,'keep_within_weekly':'0d','keep_within_monthly':'0d','maintain_check_mode':'none'}}
        ok,msg=backup.restic_maintain(cfg,env)
        self.assertTrue(ok,msg)
        snaps=json.loads(subprocess.check_output(['restic','snapshots','--json'],env=env,text=True))
        self.assertEqual(len(snaps),2)
        self.assertEqual(sum(1 for s in snaps if 'agentcontrol:backup' in (s.get('tags') or [])),1)
        self.assertEqual(sum(1 for s in snaps if 'unrelated' in (s.get('tags') or [])),1)
