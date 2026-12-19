// Multi-user browser acceptance fixture (O/A/B/X, shared S1/P, revocation).
// BROWSER_DEPS=/tmp/opencode/ac-browser node tests/multiuser.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {createRequire} from 'node:module';
const require=createRequire(process.env.BROWSER_DEPS+'/package.json');
const {chromium}=require('playwright');
const binary=(await import(require.resolve('@sparticuz/chromium'))).default;
const browser=await chromium.launch({args:binary.args,executablePath:await binary.executablePath()});
const fleetHtml=fs.readFileSync('fleet/public/index.html','utf8');
const ORIGIN='https://panel.invalid';
const now=Date.now();
const actors={
  O:{id:'usr_o',role:'owner',login:'owner@example.com',displayName:'Owner',password:'Password1!',totp:'123456',capabilities:['manage_people','manage_servers','view_servers','personal']},
  A:{id:'usr_a',role:'member',login:'a@example.com',displayName:'Alice',password:'Password1!',totp:'123456',capabilities:['view_servers','open_opencode','personal','inbox_personal']},
  B:{id:'usr_b',role:'member',login:'b@example.com',displayName:'Bob',password:'Password1!',totp:'123456',capabilities:['view_servers','open_opencode','personal','inbox_personal']},
  X:{id:'usr_x',role:'member',login:'x@example.com',displayName:'Disabled X',password:'Password1!',totp:'123456',disabled:true,capabilities:[]},
};
function taskFor(actor,id,title,session,project='p_1',extra={}) {
  return {id,serverId:'s1',serverName:'Server S1',provider:'opencode',sessionId:session,projectRef:project,locationRef:'loc_'+session,title,state:'ready',revision:1,attentionRev:1,seenRev:0,doneRev:0,pinned:false,muted:false,snoozed:false,startedAt:now-5000,changedAt:now-1000,lastProgressAt:now-1000,updatedAt:now-1000,reasonCode:'ready',reason:'',unread:true,open:true,done:false,snoozable:true,canOpen:true,...extra};
}
const taskState={
  usr_a:[taskFor(actors.A,'task-a','Alice private task','ses_a')],
  usr_b:[taskFor(actors.B,'task-b','Bob private task','ses_b')],
  usr_o:[taskFor(actors.O,'task-o','Owner private task','ses_o')],
};
function snapshotFor(actor) {
  return {
    at:Date.now(), cached:true,
    servers:[{id:'s1',name:'Server S1',url:ORIGIN,addedAt:1,online:true,paused:false,features:{cursor_enabled:false,opencode_enabled:true},folders:[{name:'p1',path:'/projects/p1',touched_at:Math.floor(now/1000),opencode_path:'/oc/'}],health:{status:'healthy',severity:'ok',reasons:[],stale:false},summary:{cpu:10,ram:20,disk:30,disk_used:'30 GB',disk_total:'100 GB'}}],
    recentProjects:[{serverId:'s1',serverName:'Server S1',serverUrl:ORIGIN,project:'p1',touchedAt:Math.floor(now/1000)}],
    recentProjectsAll:[{serverId:'s1',serverName:'Server S1',serverUrl:ORIGIN,project:'p1',touchedAt:Math.floor(now/1000)}],
    overview:{ok:true,online:1,offline:0,paused:0,workers:0,proxyIssues:0,healthy:1,active:1,allHealthy:true,counts:{healthy:1,warning:0,critical:0,unknown:0,paused:0},reasons:[],alerts:[],serverStates:[],sampleAt:Date.now()},
  };
}
async function makeFleetContext(initialActor=null) {
  const ctx=await browser.newContext({viewport:{width:1280,height:900}});
  const state={actor:initialActor,revoked:false,pending:null,posts:[]};
  const counts=()=>{const tasks=state.actor&&!state.revoked?(taskState[state.actor.id]||[]):[];return {open:tasks.filter(t=>t.open).length,unread:tasks.filter(t=>t.unread).length,running:0,snoozed:0,done:0};};
  await ctx.addInitScript(()=>{window.__capturedNavigations=[];const orig=window.open;window.open=function(url){window.__capturedNavigations.push(String(url));return {closed:false,focus(){}};};});
  await ctx.route('**/*',async route=>{
    const req=route.request();const u=new URL(req.url());const host=u.hostname;const p=u.pathname;
    if(host!=='fleet.test') return route.fulfill({status:404,body:'bad host'});
    if(p==='/'||p==='/index.html') return route.fulfill({contentType:'text/html',body:fleetHtml});
    if(p==='/api/version')return route.fulfill({json:{component:'fleet',version:'1.18.0',updated:'2026-12-19'}});
    if(p==='/api/setup/status')return route.fulfill({json:{needs_password:false,multiuser:true}});
    if(p==='/api/login'&&req.method()==='POST'){const b=req.postDataJSON();const f=Object.values(actors).find(a=>a.login===String(b.username||'').trim().toLowerCase()&&a.password===b.password);if(!f||f.disabled)return route.fulfill({status:401,json:{error:'Invalid credentials'}});state.pending=f;return route.fulfill({json:{ok:true,totp_required:true,login_token:'challenge-'+f.id}});}
    if(p==='/api/login/totp'&&req.method()==='POST'){const b=req.postDataJSON();if(!state.pending||b.login_token!=='challenge-'+state.pending.id||b.totp!==state.pending.totp||state.pending.disabled)return route.fulfill({status:401,json:{error:'Invalid authenticator code',totp_required:true}});state.actor=state.pending;state.pending=null;state.revoked=false;return route.fulfill({json:{ok:true,user:{id:state.actor.id,role:state.actor.role,login:state.actor.login,displayName:state.actor.displayName},role:state.actor.role}});}
    if(p==='/api/logout'){state.actor=null;return route.fulfill({json:{ok:true}});}
    const active=state.actor&&!state.revoked&&!state.actor.disabled;
    const guard=()=>active?null:route.fulfill({status:401,json:{error:'unauthorized'}});
    if(p==='/api/me'){if(guard())return;return route.fulfill({json:{actor:{userId:state.actor.id,role:state.actor.role,sessionId:'ses_'+state.actor.id,authEpoch:1,scopeVersion:1},userId:state.actor.id,id:state.actor.id,role:state.actor.role,login:state.actor.login,displayName:state.actor.displayName,scopeVersion:1,capabilities:state.actor.capabilities,user:{id:state.actor.id,role:state.actor.role,login:state.actor.login,displayName:state.actor.displayName,grants:[{serverId:'s1',allProjects:true}]},grants:[{serverId:'s1',allProjects:true}]}});}
    if(p==='/api/fleet/config'){if(guard())return;return route.fulfill({json:{config:{cursorEnabled:false}}});}
    if(p==='/api/servers'){if(guard())return;return route.fulfill({json:{servers:[{id:'s1',name:'Server S1',url:ORIGIN,addedAt:1,lastAccessedAt:Date.now(),paused:false}]}});}
    if(p==='/api/fleet/cache'||p==='/api/fleet/snapshot'){if(guard())return;return route.fulfill({json:snapshotFor(state.actor)});}
    if(p.startsWith('/api/fleet/server/')){if(guard())return;return route.fulfill({json:{snapshot:snapshotFor(state.actor),server:snapshotFor(state.actor).servers[0]}});}
    if(p==='/api/fleet/inbox/capabilities'){if(guard())return;return route.fulfill({json:{contract:1,minUi:1,realtime:false,push:false,vapid:{configured:false},sources:[],serverTime:Date.now()}});}
    if(p==='/api/fleet/inbox/changes'){if(guard())return;return route.fulfill({json:{reset:false,cursor:1,changed:[],counts:counts(),serverTime:Date.now()}});}
    if(p==='/api/fleet/inbox/presence'){if(guard())return;return route.fulfill({json:{ok:true}});}
    if(p==='/api/fleet/inbox/tasks'){if(guard())return;let list=[...(taskState[state.actor.id]||[])];if(u.searchParams.get('server'))list=list.filter(t=>t.serverId===u.searchParams.get('server'));if(u.searchParams.get('project'))list=list.filter(t=>t.projectRef===u.searchParams.get('project'));if(u.searchParams.get('state'))list=list.filter(t=>t.state===u.searchParams.get('state'));if(u.searchParams.get('q'))list=list.filter(t=>t.title.toLowerCase().includes(u.searchParams.get('q').toLowerCase()));const compact=u.searchParams.get('compact')==='1';const page=compact?list.slice(0,2):list.slice(0,50);return route.fulfill({json:{items:page,counts:counts(),nextCursor:null,changeCursor:1,compact,projects:['p_1'],serverTime:Date.now()}});}
    const tm=p.match(/^\/api\/fleet\/inbox\/tasks\/([^/]+)(?:\/(action|open))?$/);if(tm){if(guard())return;const task=(taskState[state.actor.id]||[]).find(t=>t.id===decodeURIComponent(tm[1]));if(!task)return route.fulfill({status:404,json:{error:'not found'}});if(tm[2]==='open')return route.fulfill({json:{ok:true,url:ORIGIN+'/oc/session/'+task.sessionId}});if(tm[2]==='action')return route.fulfill({json:{ok:true,task,counts:counts(),serverTime:Date.now()}});return route.fulfill({json:{task,runs:[],events:[],serverTime:Date.now()}});}
    const om=p.match(/^\/api\/fleet\/([^/]+)\/opencode\/([^/]+)$/);if(om&&req.method()==='POST'){if(guard())return;if(decodeURIComponent(om[2])!=='p1')return route.fulfill({status:404,json:{error:'not found'}});return route.fulfill({json:{ok:true,scoped:true,status:'ready',opencode_path:'/api/fleet/scoped-launch/redeem?token=launch-'+state.actor.id,fleet_opencode_url:ORIGIN+'/api/fleet/scoped-launch/redeem?token=launch-'+state.actor.id}});}
    if(p==='/api/fleet/roles'){if(guard())return;return route.fulfill({json:{roles:[{id:'owner',label:'Owner'},{id:'member',label:'Member'}],rows:[]}});}
    if(p==='/api/fleet/audit'){if(guard())return;if(state.actor.role!=='owner')return route.fulfill({status:403,json:{error:'forbidden'}});return route.fulfill({json:{events:[{id:'aud1',ts:Date.now(),actor_id:'usr_a',action:'auth.login',result:'ok'}],nextCursor:null}});}
    if(p==='/api/fleet/users'){if(guard())return;if(state.actor.role!=='owner')return route.fulfill({status:403,json:{error:'forbidden'}});return route.fulfill({json:{users:[]}});}
    if(p==='/api/fleet/inbox/preferences'){if(guard())return;return route.fulfill({json:{preferences:[]}});}
    if(p==='/api/fleet/inbox/devices'){if(guard())return;return route.fulfill({json:{devices:[],vapid:{configured:false}}});}
    if(p==='/api/fleet/inbox/channels'){if(guard())return;return route.fulfill({json:{channels:{push:{configured:false},telegram:{enabled:false},ntfy:{enabled:false}}}});}
    if(p==='/api/fleet/inbox/sources'){if(guard())return;return route.fulfill({json:{sources:[]}});}
    if(p==='/api/fleet/inbox/diagnostics'){if(guard())return;return route.fulfill({json:{recent:[],summary:[],channels:{},serverTime:Date.now()}});}
    return route.fulfill({status:404,json:{error:'not found '+p}});
  });
  return {ctx,state};
}
async function openAndLogin(ctx,loginName,password='Password1!',totp='123456') {
  const page=await ctx.newPage();
  const errors=[];page.on('pageerror',e=>errors.push(String(e)));
  await page.goto('http://fleet.test');
  await page.waitForSelector('#login-username:not(.hidden)',{timeout:5000});
  await page.fill('#login-username',loginName);
  await page.fill('#login-pw',password);
  await page.click('#login-btn');
  await page.waitForSelector('#login-totp-row:not(.hidden)',{timeout:5000});
  await page.fill('#login-totp',totp);
  await page.click('#login-btn');
  await page.waitForSelector('#app:not(.hidden)',{timeout:5000});
  await page.waitForSelector('.server-row',{timeout:5000});
  assert.deepEqual(errors,[]);
  return page;
}
try {
  const a=await makeFleetContext();
  const pageA=await openAndLogin(a.ctx,'a@example.com');
  await pageA.waitForFunction(()=>document.querySelector('#inbox-list').textContent.includes('Alice private task'));
  assert.equal(await pageA.locator('#inbox-nav-count').textContent(),'1');
  assert(!(await pageA.locator('body').innerText()).includes('Bob private task'));
  const b=await makeFleetContext();
  const pageB=await openAndLogin(b.ctx,'b@example.com');
  await pageB.waitForFunction(()=>document.querySelector('#inbox-list').textContent.includes('Bob private task'));
  assert(!(await pageB.locator('body').innerText()).includes('Alice private task'));
  const o=await makeFleetContext();
  const pageO=await openAndLogin(o.ctx,'owner@example.com');
  await pageO.waitForFunction(()=>document.querySelector('#inbox-list').textContent.includes('Owner private task'));
  assert(!(await pageO.locator('body').innerText()).includes('Alice private task'));
  // Owner audit via UI.
  await pageO.click('#fleet-settings summary');await pageO.click('#audit-settings-btn');
  await pageO.waitForFunction(()=>document.querySelector('#audit-body').textContent.includes('auth.login'));
  await pageO.locator('#audit-modal .modal-close-x').click();
  // B cannot inspect A via REST, copied link, or cache.
  const bInspect=await pageB.evaluate(async()=>{const r=await fetch('/api/fleet/inbox/tasks/task-a');const txt=await r.text();const open=await fetch('/api/fleet/inbox/tasks/task-a/open',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});const o=await open.text();return {status:r.status,txt,openStatus:open.status,open:o,storage:JSON.stringify(localStorage)};});
  assert.equal(bInspect.status,404);assert(!bInspect.txt.includes('Alice private task'));
  assert.equal(bInspect.openStatus,404);assert(!bInspect.open.includes('Alice private task'));
  assert(!bInspect.storage.includes('Alice private task'));
  // Exact own open link uses own session; B path is denied by backend fixture.
  const ownOpen=await pageB.evaluate(async()=>{const r=await fetch('/api/fleet/inbox/tasks/task-b/open',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({expectedAttentionRev:1})});return r.json();});
  assert(ownOpen.url.includes('/oc/session/ses_b'));
  // A scoped launch returns its own grant, never raw admin URL.
  const launchA=await pageA.evaluate(async()=>{const r=await fetch('/api/fleet/s1/opencode/p1',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});return r.json();});
  assert(launchA.scoped);assert(launchA.fleet_opencode_url.includes('launch-usr_a'));
  // Revoke A while active: current session is denied and UI returns to login; B is unaffected.
  a.state.revoked=true;
  await pageA.reload();
  await pageA.waitForSelector('#login:not(.hidden)',{timeout:5000});
  const aMe=await pageA.evaluate(async()=>{const r=await fetch('/api/me');return r.status;});
  assert.equal(aMe,401);
  assert(await pageB.locator('#app').isVisible());
  assert((await pageB.locator('#inbox-list').textContent()).includes('Bob private task'));
  // Disabled X cannot log in.
  const x=await makeFleetContext();
  const pageX=await x.ctx.newPage();await pageX.goto('http://fleet.test');
  await pageX.waitForSelector('#login-username:not(.hidden)');
  await pageX.fill('#login-username','x@example.com');await pageX.fill('#login-pw','Password1!');await pageX.click('#login-btn');
  await pageX.waitForFunction(()=>document.querySelector('#login-err').textContent.length>0);
  assert.equal(await pageX.locator('#app').isVisible(),false);
  // Mobile width and draft preservation across account switch in a context.
  await pageB.setViewportSize({width:390,height:844});
  assert(await pageB.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  await pageB.evaluate(()=>localStorage.setItem('draft-example','keep-me'));
  await pageB.click('#fleet-settings summary');await pageB.locator('button[onclick="logout()"]').click().catch(()=>{});
  await pageB.waitForSelector('#login:not(.hidden)');
  assert.equal(await pageB.evaluate(()=>localStorage.getItem('draft-example')),'keep-me');
  console.log('PASS multi-user O/A/B/X browser isolation, audit, scoped launch, revocation and mobile overflow');
} finally { await browser.close(); }
