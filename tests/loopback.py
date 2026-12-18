"""Disposable panel with a synthetic Basic-auth OpenCode peer for Chromium."""
import os,sys,tempfile,threading
from pathlib import Path
from flask import Flask,Response,request
import simple_websocket
from werkzeug.serving import make_server

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
temp=tempfile.TemporaryDirectory()
root=Path(temp.name)
os.environ.update(HOME=temp.name,STATE_DIR=temp.name,SCAN_ROOT=temp.name,PANEL_DISABLE_BACKGROUND='1',CONFIG_FILE=str(root/'config.yaml'),AUTH_PASSWORD_FILE=str(root/'pw'),API_KEY_FILE=str(root/'key'),OPENCODE_SERVE_PASSWORD_FILE=str(root/'basic'))
(root/'config.yaml').write_text('cursor_enabled: false\nopencode_enabled: true\n')
import app
app.panel_totp.totp_enabled=lambda:False
app.write_panel_password('fixture-passphrase')
app.CFG.update(opencode_serve_password_file=str(root/'basic'),opencode_hostname='127.0.0.1',cursor_enabled=False,opencode_bin='/usr/bin/true')
(root/'basic').write_text('internal')
(root/'example').mkdir()
web=root/'oc-releases/current/web'
(web/'assets').mkdir(parents=True)
(web/'index.html').write_text('<script src="/oc/assets/example.js"></script>')
(web/'assets/example.js').write_text('window.loaded=true;')
peer=Flask('peer')
@peer.before_request
def authenticate():
    if request.headers.get('Authorization')!=app.opencode_panel._basic_auth_header('internal') or request.headers.get('Cookie'):return '',401
@peer.get('/api/info')
def info():return {'version':'2.1.0'}
@peer.get('/api/event')
@peer.get('/global/event')
def events():return Response('data: connected\n\n',mimetype='text/event-stream')
@peer.route('/api/pty/pty_test/connect',websocket=True)
def ws():
    sock=simple_websocket.Server.accept(request.environ)
    sock.send(sock.receive(timeout=5));sock.close();return '',204
server=make_server('127.0.0.1',0,peer,threaded=True)
app.CFG['opencode_port']=server.server_port
threading.Thread(target=server.serve_forever,daemon=True).start()
panel=make_server('127.0.0.1',0,app.app,threaded=True)
print(f'http://127.0.0.1:{panel.server_port}',flush=True)
threading.Thread(target=panel.serve_forever,daemon=True).start()
sys.stdin.readline()
