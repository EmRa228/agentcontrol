"""Optional real OpenCode binary integration. Run with OFFICIAL_OPENCODE_BIN=/path/to/opencode."""
import base64,json,os,socket,subprocess,tempfile,threading,time,unittest,urllib.request
from pathlib import Path
from unittest.mock import patch
import app, opencode_panel
from panel import ownership, security

BIN=os.environ.get('OFFICIAL_OPENCODE_BIN','')

@unittest.skipUnless(BIN and Path(BIN).is_file(),'OFFICIAL_OPENCODE_BIN not provided')
class OfficialProxyIntegration(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp=tempfile.TemporaryDirectory();root=Path(cls.tmp.name)
        cls.a=root/'project-a';cls.b=root/'project-b';cls.a.mkdir();cls.b.mkdir()
        with socket.socket() as s:s.bind(('127.0.0.1',0));cls.port=s.getsockname()[1]
        cls.password='fixture-official-password'
        env=dict(HOME=str(root),PATH='/usr/bin:/bin',OPENCODE_PASSWORD=cls.password,XDG_DATA_HOME=str(root/'data'),XDG_CONFIG_HOME=str(root/'config'),XDG_CACHE_HOME=str(root/'cache'))
        cls.proc=subprocess.Popen([BIN,'serve','--hostname','127.0.0.1','--port',str(cls.port)],cwd=str(root),env=env,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
        auth='Basic '+base64.b64encode(('opencode:'+cls.password).encode()).decode()
        for _ in range(100):
            try:
                req=urllib.request.Request(f'http://127.0.0.1:{cls.port}/api/info',headers={'Authorization':auth})
                cls.info=json.load(urllib.request.urlopen(req,timeout=2));break
            except Exception:time.sleep(.2)
        else:raise RuntimeError('official server did not start')
        cls.auth=auth
        cls.sessions={}
        for name,path in [('a',cls.a),('b',cls.b)]:
            req=urllib.request.Request(f'http://127.0.0.1:{cls.port}/api/session',data=json.dumps({'title':'Session '+name,'location':{'directory':str(path)}}).encode(),headers={'Authorization':auth,'Content-Type':'application/json'},method='POST')
            data=json.load(urllib.request.urlopen(req,timeout=10));cls.sessions[name]=(data.get('data') or data)['id']
        cls.orig_totp=app.panel_totp.totp_enabled;app.panel_totp.totp_enabled=lambda:False
        cls.orig={k:app.CFG.get(k) for k in ['opencode_port','opencode_hostname','opencode_serve_password_file','opencode_bin','state_dir','auth_password_file','opencode_sso_with_totp','cursor_enabled','opencode_enabled']}
        cls.orig_state=app.STATE_DIR;cls.orig_release=opencode_panel.RELEASE_ROOT
        app.STATE_DIR=root;opencode_panel.RELEASE_ROOT=root/'oc-releases'
        active=opencode_panel.RELEASE_ROOT/'current';active.mkdir(parents=True)
        os.symlink(BIN,active/'opencode');(active/'release-kind').write_text('official');(active/'revision').write_text('local-test')
        pwfile=root/'auth-pw';security.write_password_file(pwfile,'fixture-password')
        app.CFG.update(opencode_port=cls.port,opencode_hostname='127.0.0.1',opencode_serve_password_file=str(root/'serve-pw'),opencode_bin=BIN,state_dir=str(root),auth_password_file=str(pwfile),opencode_sso_with_totp=False,cursor_enabled=False,opencode_enabled=True)
        (root/'serve-pw').write_text(cls.password)
        cls.db=root/'panel.db';ownership.ensure_schema(cls.db)
        ownership.record_session_owner(cls.db,provider='opencode',session_id=cls.sessions['a'],owner_user_id='user-a',project_id='p_a',directory=str(cls.a),parent_session_id='')
        ownership.record_session_owner(cls.db,provider='opencode',session_id=cls.sessions['b'],owner_user_id='user-b',project_id='p_b',directory=str(cls.b),parent_session_id='')

    @classmethod
    def tearDownClass(cls):
        app.STATE_DIR=cls.orig_state;opencode_panel.RELEASE_ROOT=cls.orig_release
        for k,v in cls.orig.items():
            if v is None:app.CFG.pop(k,None)
            else:app.CFG[k]=v
        app.panel_totp.totp_enabled=cls.orig_totp
        cls.proc.terminate()
        try:cls.proc.wait(5)
        except subprocess.TimeoutExpired:cls.proc.kill()
        cls.tmp.cleanup()

    def admin(self):
        c=app.app.test_client();token=app.SESSIONS.create(3600,ip='127.0.0.1',ua='test');c.set_cookie('agentcontrol_session',token);return c

    def test_official_frontend_assets_auth_and_two_scoped_sessions(self):
        admin=self.admin()
        self.assertFalse(opencode_panel.web_install_required(app.CFG))
        self.assertEqual(opencode_panel.binary_version(Path(BIN)),self.info.get('version'))
        # Panel proxy serves the official bundled HTML and referenced assets.
        html=admin.get('/oc/')
        self.assertEqual(html.status_code,200);text=html.get_data(as_text=True);self.assertIn('<html',text.lower())
        import re
        refs=re.findall(r'(?:src|href)="([^"?#]+)',text)
        assets=[u for u in refs if u.endswith('.js') or u.endswith('.wasm')]
        self.assertTrue(assets,'official HTML should reference JS/WASM assets')
        asset=admin.get('/oc/'+assets[0].lstrip('/'))
        self.assertEqual(asset.status_code,200)
        # Real upstream session has the requested project location.
        direct=json.load(urllib.request.urlopen(urllib.request.Request(f'http://127.0.0.1:{self.port}/api/session/{self.sessions["a"]}',headers={'Authorization':self.auth}),timeout=10))
        direct=direct.get('data') or direct
        self.assertEqual(direct['id'],self.sessions['a'])
        # Project launch uses directory query and official web receives it.
        project=admin.get('/oc/?directory='+str(self.a))
        self.assertEqual(project.status_code,200)
        # Scoped users are separate and only see their own owned session proxy route.
        cookies={}
        for user,project_id,path,session in [('user-a','p_a',self.a,self.sessions['a']),('user-b','p_b',self.b,self.sessions['b'])]:
            with patch('panel.routes.scoped.list_folders',return_value=[{'name':path.name,'path':str(path)}]),patch('panel.routes.scoped.folder_path',return_value=path),patch('panel.routes.scoped.auth_enabled',return_value=True),patch('panel.routes.scoped.panel_session_ok',return_value=True):
                res=admin.post('/api/fleet/scoped-launch/issue',headers={'X-AgentControl-Fleet':'1'},json={'grant_id':'lg_'+user,'user_id':user,'project_id':project_id,'project_name':path.name,'session_id':session,'expires_at':(time.time()+60)*1000})
            self.assertEqual(res.status_code,200,res.get_data(as_text=True));launch=res.get_json()['launch_path']
            client=app.app.test_client()
            with patch('panel.routes.scoped.auth_enabled',return_value=True),patch('panel.routes.scoped.panel_session_ok',return_value=True):
                redeemed=client.get(launch)
            self.assertEqual(redeemed.status_code,302, redeemed.get_data(as_text=True))
            cookies[user]=client
        # Cross-account session route is denied before upstream access.
        other_denied=cookies['user-a'].get('/oc/server/example/session/'+self.sessions['b']+'/message')
        self.assertEqual(other_denied.status_code,403)
        self.assertIn(b'not available',other_denied.data)
        # Revocation denies that user again.
        with patch('panel.routes.scoped.auth_enabled',return_value=True),patch('panel.routes.scoped.panel_session_ok',return_value=True):
            replaced=admin.post('/api/fleet/scoped-launch/revoke',headers={'X-AgentControl-Fleet':'1'},json={'user_id':'user-a'})
        self.assertEqual(replaced.status_code,200)
        self.assertGreaterEqual(replaced.get_json()['revoked'],1)

    def test_official_event_stream_reaches_inbox_outbox(self):
        from panel.agents.opencode_v2 import OpenCodeClient
        from panel.agents.store import AgentStore
        from panel.agents.tracker import Tracker
        store=AgentStore(Path(self.tmp.name)/'inbox-events.db');store.initialize();store.ensure_source('opencode')
        client=OpenCodeClient(f'http://127.0.0.1:{self.port}',self.password,timeout=5.0)
        tracker=Tracker(store,client)
        connected=threading.Event();seen=threading.Event();errors=[]
        def consume():
            try:
                for event in client.stream_events(connection_timeout=5.0):
                    tracker.handle_event(event)
                    payload=event.get('data') if isinstance(event,dict) else {}
                    if isinstance(payload,dict) and payload.get('type')=='server.connected':connected.set()
                    if isinstance(payload,dict) and payload.get('type')=='form.created':seen.set();break
            except Exception as exc:
                errors.append(repr(exc))
        thread=threading.Thread(target=consume,daemon=True);thread.start()
        self.assertTrue(connected.wait(5),errors)
        session_id=self.sessions['a']
        body=json.dumps({'title':'Inbox form','fields':[{'key':'choice','type':'string','title':'Choice'}]}).encode()
        request=urllib.request.Request(f'http://127.0.0.1:{self.port}/api/session/{session_id}/form',data=body,headers={'Authorization':self.auth,'Content-Type':'application/json'},method='POST')
        form=json.load(urllib.request.urlopen(request,timeout=10));form_id=(form.get('data') or form)['id']
        self.assertTrue(seen.wait(5),errors)
        thread.join(1)
        events=[json.loads(row['body']) for row in store.outbox_pending()]
        questions=[e for e in events if e.get('kind')=='question']
        self.assertEqual(len(questions),1)
        self.assertEqual(questions[0]['requestId'],form_id)
        self.assertEqual(questions[0]['sessionId'],session_id)
