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
        for kind,result in [('daily','ok'),('daily','failed'),('verify','ok'),('maintain','ok')]:
            backup.save_status(self.root,dict(kind=kind,status=result,last_run_ts=10))
        data=load_backup_status(self.root)
        self.assertEqual(data['daily']['last_success'],10)
        self.assertEqual(backup_check(data,enabled=True)['status'],'critical')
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
        run=self.root/'sample';run.mkdir();(run/'file').write_bytes(b'data');manifest(run,[])
        cfg={'restic':{'paths':[str(run)]},'_run':run}
        ok,msg=backup.restic_backup(cfg,env)
        self.assertTrue(backup.restic_verify(cfg,env)[0])
        self.assertTrue(ok,msg)
        subprocess.run(['restic','restore',msg.split()[-1],'--target',str(self.root/'restore')],env=env,check=True,stdout=subprocess.DEVNULL)
        self.assertEqual((self.root/'restore'/run.relative_to('/')/'file').read_bytes(),b'data')
