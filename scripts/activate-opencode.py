#!/usr/bin/env python3
import os,sys
from pathlib import Path
os.environ['PANEL_DISABLE_BACKGROUND']='1'
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
import app
from panel import releases
root=app.STATE_DIR
job=releases.status(root)
if job.get('stage') in releases.SWITCHING or job.get('stage') in ('queued','applying'):
    releases.execute(app.CFG,root,app.serve_password_for_panel(),job)
elif job.get('stage')=='running':
    releases.save(root,job,'failed')
