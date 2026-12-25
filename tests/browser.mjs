// npm install --prefix /tmp/ac-browser playwright @sparticuz/chromium
// BROWSER_DEPS=/tmp/ac-browser node tests/browser.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {createRequire} from 'node:module';
const require=createRequire(process.env.BROWSER_DEPS+'/package.json');
const {chromium}=require('playwright');
const binary=(await import(require.resolve('@sparticuz/chromium'))).default;
const b=await chromium.launch({args:binary.args,executablePath:await binary.executablePath()});
const ctx=await b.newContext();let flags={cursor_enabled:true,opencode_enabled:true};let reject=false,missing=false,copies=[];let preflightMode='ok',preflightDelay=0,preflightCalls=[],previewDelay=0,transferMode='default';let rolloutMode='ok',rolloutPosts=[],snapshotFail=false,rolloutJobSeq=0,fleetCursor=false;const rolloutJobs={};
const errors=[],calls=[];
const folders=[{name:'example',running:true,agent_url:'https://invalid.example',path:'/example',touched_at:500,mtime:500},{name:'second',path:'/second',touched_at:400,mtime:400},{name:'third',path:'/third',touched_at:300,mtime:300},{name:'fourth',path:'/fourth',touched_at:200,mtime:200},{name:'fifth',path:'/fifth',touched_at:100,mtime:100},{name:'hidden-hit',path:'/hidden',touched_at:50,mtime:50}];
const servers=['a','b','c','d'].map(id=>({id,name:'Server '+id,url:'https://invalid.example',paused:id==='d',online:id!=='d',features:{cursor_enabled:id==='b',opencode_enabled:true},folders,summary:{cpu:id==='a'?42.4:87.2,ram:id==='a'?null:61.5,disk:id==='a'?99.9:70,disk_used:'70 GB',disk_free:'30 GB',disk_total:'100 GB',disk_io:4,workers:2,projects:6},health:{status:'healthy',severity:'ok',reasons:[]}}));
await ctx.route('**/*',async r=>{
  const req=r.request(),u=new URL(req.url()),p=u.pathname;calls.push(p);
  if(p==='/')return r.fulfill({contentType:'text/html',body:fs.readFileSync(u.hostname==='fleet.test'?'fleet/public/index.html':'templates/index.html','utf8').replace(/{{.*?}}/g,'test')});
  if(p.startsWith('/static/'))return r.fulfill({path:'.'+p});
  if(p==='/api/settings/flags'){
    if(reject)return r.fulfill({status:500,json:{}});
    Object.assign(flags,req.postDataJSON());
  }
  if(p==='/api/fleet/settings/preview'){
    const source=u.searchParams.get('server');
    if(previewDelay&&source==='a')await new Promise(resolve=>setTimeout(resolve,previewDelay));
    const credentials=source==='b'
      ? [{id:'from-b',label:'From B',integrationID:'openai'}]
      : [{id:'one',label:'First',integrationID:'openai'},{id:'two',label:'Second',integrationID:'openai'}];
    return r.fulfill({json:{summary:{components:['opencode_secrets','opencode_json','model_store'],secrets_fields:['openai_api_key'],credentials}}});
  }
  if(p==='/api/fleet/settings/preflight'){
    const check=req.postDataJSON();preflightCalls.push(check);
    if(preflightDelay)await new Promise(resolve=>setTimeout(resolve,preflightDelay));
    if(preflightMode==='refuse')return r.fulfill({json:{ok:false,results:check.servers.map(id=>({id,ok:false,step:'capabilities',code:'auth_required',status:401,retryable:false}))}});
    return r.fulfill({json:{ok:true,results:check.servers.map(id=>({id,ok:true,step:'capabilities',code:'ok',status:200,retryable:false,version:2,enabled:true}))}});
  }
  if(p==='/api/fleet/config'){
    if(req.method()==='POST')fleetCursor=Boolean(req.postDataJSON().cursorEnabled);
    return r.fulfill({json:{ok:true,config:{cursorEnabled:fleetCursor}}});
  }
  if(p==='/api/fleet/inbox/capabilities'){
    return r.fulfill({json:{contract:1,minUi:1,realtime:false,push:false,vapid:{configured:false},sources:[],serverTime:Date.now()}});
  }
  if(p==='/api/fleet/inbox/changes'){
    return r.fulfill({json:{reset:false,cursor:1,changed:[],counts:{open:4,unread:2,running:1,snoozed:0,done:0},serverTime:Date.now()}});
  }
  if(p==='/api/fleet/inbox/presence'){
    return r.fulfill({json:{ok:true}});
  }
  if(p==='/api/fleet/inbox/tasks'){
    const qp=u.searchParams;
    let list=[
      {id:'t1',serverId:'a',provider:'opencode',sessionId:'ses1',projectRef:'p_1',title:'Pinned task',state:'ready',revision:1,attentionRev:3,seenRev:0,doneRev:0,pinned:true,muted:false,snoozed:false,changedAt:5000,updatedAt:5000,unread:true,open:true,done:false},
      {id:'t2',serverId:'a',provider:'opencode',sessionId:'ses2',projectRef:'p_1',title:'Permission task',state:'permission',revision:1,attentionRev:2,seenRev:0,doneRev:0,pinned:false,muted:false,snoozed:false,changedAt:4000,updatedAt:4000,unread:true,open:true,done:false},
      {id:'t3',serverId:'b',provider:'opencode',sessionId:'ses3',projectRef:'p_2',title:'Ready task',state:'ready',revision:1,attentionRev:1,seenRev:0,doneRev:0,pinned:false,muted:false,snoozed:false,changedAt:3000,updatedAt:3000,unread:true,open:true,done:false},
      {id:'t4',serverId:'b',provider:'opencode',sessionId:'ses4',projectRef:'p_2',title:'Running task',state:'running',revision:1,attentionRev:0,seenRev:0,doneRev:0,pinned:false,muted:false,snoozed:false,changedAt:2000,updatedAt:2000,unread:false,open:false,done:false},
    ];
    if(qp.get('server'))list=list.filter(x=>x.serverId===qp.get('server'));
    if(qp.get('project'))list=list.filter(x=>x.projectRef===qp.get('project'));
    if(qp.get('state'))list=list.filter(x=>x.state===qp.get('state'));
    if(qp.get('q'))list=list.filter(x=>x.title.toLowerCase().includes(qp.get('q').toLowerCase()));
    const rank=x=>x.pinned?0:['permission','question'].includes(x.state)?1:x.unread?2:x.state==='ready'?3:['running','retrying'].includes(x.state)?4:5;
    list.sort((a,b)=>rank(a)-rank(b)||b.changedAt-a.changedAt||b.id.localeCompare(a.id));
    const compact=qp.get('compact')==='1';
    const pageItems=compact?list.slice(0,2):list.slice(0,Number(qp.get('limit')||50));
    return r.fulfill({json:{items:pageItems,counts:{open:4,unread:3,running:1,snoozed:0,done:0},nextCursor:!compact&&list.length>pageItems.length?'cursor-more':null,changeCursor:1,compact,projects:['p_1','p_2'],serverTime:Date.now()}});
  }
  if(p.startsWith('/api/fleet/inbox/tasks/')&&p.endsWith('/open')){
    return r.fulfill({json:{ok:true,url:'https://panel.test/oc/server/example/session/ses1'}});
  }
  if(p.startsWith('/api/fleet/inbox/tasks/')){
    return r.fulfill({json:{task:{id:'t1',title:'Pinned task',serverId:'a',state:'ready',attentionRev:3},runs:[],events:[]}});
  }
  if(p==='/api/fleet/rollout/readiness'){
    if(rolloutMode==='missing')return r.fulfill({json:{ok:false,blockers:['d1_missing'],advisories:[],storage:{registry:'kv',d1:false,migrations:'missing'},release:null,servers:[]}});
    return r.fulfill({json:{ok:true,blockers:[],advisories:[],storage:{registry:'d1',d1:true,migrations:'ready'},release:{sha:'a'.repeat(40),version:'2.0.0'},eligible:['a','b'],servers:[
      {id:'a',name:'Server a',eligible:true,reasons:[],runtimeSha:'b'.repeat(40)},
      {id:'b',name:'Server b',eligible:true,reasons:[],runtimeSha:'b'.repeat(40)},
      {id:'c',name:'Server c',eligible:false,reasons:['paused'],runtimeSha:''},
      {id:'d',name:'Server d',eligible:false,reasons:['paused'],runtimeSha:''},
    ]}});
  }
  if(p==='/api/fleet/update-all'){
    const body=req.postDataJSON();rolloutPosts.push(body);
    const id='job'+(++rolloutJobSeq);
    const retried=Boolean(body.retry);
    const resultServers=body.servers||['a'];
    rolloutJobs[id]={id,kind:'rollout',stage:retried?'succeeded':'failed',target:body.target||'a'.repeat(40),created_at:Date.now(),updated_at:Date.now(),results:resultServers.map(sid=>({server_id:sid,stage:retried?'verified':(sid==='a'?'failed':'verified'),reason:!retried&&sid==='a'?'health_blocked':undefined,step:!retried&&sid==='a'?'health':'verify'})),counts:{total:resultServers.length,terminal:resultServers.length,successes:retried?resultServers.length:resultServers.filter(x=>x!=='a').length,failed:retried?0:1}};
    return r.fulfill({status:202,json:{id,stage:'queued',target:rolloutJobs[id].target}});
  }
  if(p.startsWith('/api/fleet/jobs/')){
    const id=decodeURIComponent(p.split('/').pop());
    if(rolloutJobs[id])return r.fulfill({json:rolloutJobs[id]});
    return r.fulfill({status:404,json:{error:'Unknown job'}});
  }
  if(p==='/api/fleet/jobs'){
    return r.fulfill({json:{results:Object.values(rolloutJobs).map(j=>({id:j.id,kind:j.kind,stage:j.stage,created_at:j.created_at,target:j.target}))}});
  }
  if(p==='/api/fleet/snapshot'){
    if(snapshotFail)return r.fulfill({status:502,json:{error:'temporary'}});
    return r.fulfill({json:{servers,overview:{ok:true,online:3,offline:0,workers:0,proxyIssues:0,healthy:3,active:3,allHealthy:true,sampleAt:Date.now(),reasons:[],alerts:[]},recentProjects:[],recentProjectsAll:[],at:Date.now()}});
  }
  if(p==='/api/fleet/settings/transfer'){
    const copy=req.postDataJSON();copies.push(copy);
    if(transferMode==='unknown')return r.fulfill({json:{ok:false,results:copy.servers.map(id=>({id,server:id,ok:false,step:'write',code:'unknown_outcome',status:500,retryable:false,error:'Unknown outcome — verify destination'}))}});
    if(transferMode==='ok')return r.fulfill({json:{ok:true,results:copy.servers.map(id=>({id,server:id,ok:true,step:'write',code:'applied',status:200,retryable:false,applied:copy.items.components}))}});
    return r.fulfill({json:{ok:copies.length>1,results:copy.servers.map(id=>({id,server:id,ok:id!=='c'||copies.length>1,error:'Retry'}))}});
  }
  return r.fulfill({json:p==='/api/system'?{features:flags,cpu:{},memory:{},disk_root:{},network:{},docker:{},panel:{},agent:{},disk_io:{},load:[]}:p==='/api/folders'?{folders}:p==='/api/setup/status'?{needs_api_key:missing&&flags.cursor_enabled}:{...flags,servers,ok:true,snapshot:{servers},api_key_set:!missing}});
});
const page=await ctx.newPage();page.setDefaultTimeout(4000);page.on('pageerror',e=>errors.push(String(e)));page.on('dialog',d=>d.accept());
const click=s=>page.locator(s).first().click();
const capture=async name=>{if(process.env.SHOTS)await page.screenshot({path:process.env.SHOTS+'/'+name+'.png'});};
try{
  await page.goto('http://panel.test');await page.waitForSelector('[data-action=start]');
  await click('[data-action=openSettingsModal]');
  await click('label[for=cursor-enabled-toggle]');
  await page.waitForFunction(()=>document.querySelector('#flags-error').textContent==='Saved');
  assert.equal(flags.cursor_enabled,false);
  await page.keyboard.press('Escape');await page.reload();await page.waitForSelector('[data-action=opencode]');
  await page.waitForTimeout(4200);assert.equal(await page.locator('[data-action=start]').count(),0);
  await click('[data-action=openSettingsModal]');reject=true;await click('#cursor-enabled-toggle');
  await page.waitForFunction(()=>document.querySelector('#flags-error').textContent.includes('retry'));
  assert(!await page.isChecked('#cursor-enabled-toggle'));reject=false;
  await page.focus('#opencode-enabled-toggle');await page.keyboard.press('Space');await page.waitForSelector('[data-action=opencode]',{state:'detached'});
  assert.equal(flags.opencode_enabled,false);
  for(const view of ['network','backup','notifications','security','maintenance','appearance','integrations']){
    await click(`[data-page=${view}]`);await page.waitForSelector('.modal-overlay:not(.hidden)');assert.equal(await page.locator('.modal-overlay:not(.hidden)').count(),1);
  }
  for(const withKey of [false,true])for(const cursor_enabled of [false,true])for(const opencode_enabled of [false,true]){
    flags={cursor_enabled,opencode_enabled};missing=!withKey;
    await page.goto('http://panel.test/?case='+Math.random());
    if(missing&&cursor_enabled){await click('[data-action=onlyOpencode]');assert.equal(flags.cursor_enabled,false);}
    await page.waitForSelector('.project-row');
    assert.equal(await page.locator('[data-action=start]').count(),flags.cursor_enabled?folders.length:0);
    assert.equal(await page.locator('[data-action=opencode]').count(),flags.opencode_enabled?folders.length:0);
  }
  assert(!calls.some(p=>p.startsWith('/api/ready/')||p.startsWith('/api/start/')));
  await click('[data-action=openSettingsModal]');await click('#opencode-modal summary');
  for(const width of [360,768,1440])for(const theme of ['light','dark']){
    await page.setViewportSize({width,height:850});await page.evaluate(t=>document.documentElement.dataset.theme=t,theme);
    assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));await capture(`panel-${theme}-${width}`);
  }
  await page.goto('http://fleet.test');await page.waitForSelector('.server-row');
  for(const width of [390,768,1280,1536])for(const theme of ['light','dark']){
    await page.setViewportSize({width,height:850});await page.evaluate(t=>setTheme(t),theme);
    assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));await capture(`fleet-${theme}-${width}`);
    const cols=await page.evaluate(()=>getComputedStyle(document.querySelector('.dashboard-grid')).gridTemplateColumns.split(' ').length);
    assert.equal(cols,width>=1200?2:1);
    assert.equal(await page.locator('#recent-section #project-search').count(),1);
    assert.equal(await page.locator('.servers-table thead th').filter({hasText:'Proxy'}).count(),0);
    assert(await page.locator('#servers-table .metric-ring').count()>=16);
    if(width<=760) assert(await page.locator('.fleet-bottom-nav').isVisible());
  }
  await page.selectOption('#status-filter','Paused');assert.equal(await page.locator('.server-row').count(),1);await page.selectOption('#status-filter','All');
  for(const id of ['a','b']){
    await click(`[data-open=${id}]`);
    assert.equal(await page.locator('#server-modal-projects').getByText('Start',{exact:true}).count(),0);
    assert.equal(await page.locator('#server-modal-projects').getByText('Stop',{exact:true}).count(),0);
    assert.equal(await page.locator('#server-modal-projects').getByText('Restart',{exact:true}).count(),0);
    assert.equal(await page.locator('#server-modal-projects').getByText('Cursor',{exact:true}).count(),0);
    assert.equal(await page.locator('#server-modal-projects').getByText('OpenCode',{exact:true}).count(),6);
    await page.keyboard.press('Escape');
  }
  // Recent projects: five rows, search hit outside ten, all projects toggle.
  assert.equal(await page.locator('#recent-projects .project-row').count(),5);
  await page.fill('#project-search','hidden-hit');
  await page.waitForFunction(()=>document.querySelector('#project-search-hint').textContent.includes('3 matches'));
  assert.equal(await page.locator('#recent-projects .project-row').count(),3); // hidden-hit on 3 non-paused servers
  await page.fill('#project-search','');
  await page.locator('#toggle-all-projects').click();
  assert((await page.locator('#recent-projects .project-row').count())>5);
  assert.equal(await page.locator('#toggle-all-projects').textContent(),'Show recent 5');
  await page.locator('#toggle-all-projects').click();
  // Inbox default is compact (2 cards), expands inline, filters and deep-link work.
  await page.waitForFunction(()=>document.querySelectorAll('#inbox-list .inbox-card').length===2);
  assert.equal(await page.locator('#inbox-expand-btn').textContent(),'Show all 4 tasks');
  assert.equal(await page.locator('#inbox-filter-panel').isHidden(),true);
  await click('#inbox-expand-btn');
  await page.waitForFunction(()=>document.querySelectorAll('#inbox-list .inbox-card').length===4);
  assert.equal(await page.locator('#inbox-expand-btn').textContent(),'Show less');
  assert.equal(await page.locator('#inbox-filter-panel').isVisible(),true);
  await page.selectOption('#inbox-server-filter','a');
  await page.waitForFunction(()=>document.querySelectorAll('#inbox-list .inbox-card').length===2);
  await click('#inbox-filter-toggle');
  await click('#inbox-filter-clear');
  await page.waitForFunction(()=>document.querySelectorAll('#inbox-list .inbox-card').length===4);
  await click('#inbox-expand-btn');
  await page.waitForFunction(()=>document.querySelectorAll('#inbox-list .inbox-card').length===2);
  // Toggle Fleet Cursor OFF -> ON across reload, no Start/Stop/Restart, no Workers column.
  await click('#fleet-settings summary');
  assert.equal(await page.locator('#fleet-cursor-enabled').isChecked(),false);
  await page.locator('#fleet-cursor-enabled').check();
  await page.waitForFunction(()=>document.querySelector('#msg').textContent===''&&document.querySelector('#fleet-cursor-enabled').checked);
  await click('#fleet-settings summary');
  await page.reload();await page.waitForSelector('.server-row');
  await click('#fleet-settings summary');
  assert.equal(await page.locator('#fleet-cursor-enabled').isChecked(),true);
  await page.keyboard.press('Escape');
  await click('#fleet-settings summary');
  await click('[data-open=b]');
  assert.equal(await page.locator('#server-modal-projects').getByText('Cursor',{exact:true}).count(),6);
  assert.equal(await page.locator('#server-modal-projects').getByText('Start',{exact:true}).count(),0);
  assert.equal(await page.locator('#server-modal-projects').getByText('Stop',{exact:true}).count(),0);
  assert.equal(await page.locator('#server-modal-projects').getByText('Restart',{exact:true}).count(),0);
  await page.keyboard.press('Escape');
  await click('#fleet-settings summary');
  await page.locator('#fleet-cursor-enabled').uncheck();
  await page.waitForFunction(()=>!document.querySelector('#fleet-cursor-enabled').checked);
  await click('#fleet-settings summary');
  await click('[onclick="openSharedModal()"]');await page.selectOption('#shared-source-server','a');
  await page.waitForSelector('[data-credential-id=two]');
  assert.equal(await page.locator('#shared-source-items input:checked').count(),5);
  assert.equal(await page.locator('#shared-source-count').textContent(),'5 of 5 selected');
  await page.locator('#shared-source-master').uncheck();
  assert.equal(await page.locator('#shared-source-count').textContent(),'0 of 5 selected');
  await page.locator('[data-credential-id=two]').check();
  await click('[onclick="selectTargets(true)"]');await page.waitForFunction(()=>!document.querySelector('#copy-go').disabled);await capture('fleet-copy');await click('#copy-go');
  await page.waitForSelector('#copy-results p');assert.deepEqual({...copies[0],request_id:undefined},{server:'a',servers:['b','c'],items:{components:['opencode_credentials'],credential_ids:['two']},restart_serve:false,request_id:undefined});assert(/^[a-f0-9]{32}$/.test(copies[0].request_id));
  await click('#copy-go');await page.waitForFunction(()=>document.querySelector('#copy-results').textContent.includes('c · Applied'));
  assert.deepEqual(copies[1].servers,['c']);assert.equal(copies[1].request_id,copies[0].request_id);assert(!calls.includes('/api/fleet/settings'));

  await click('#shared-modal .modal-close-x');
  copies.length=0;preflightCalls.length=0;preflightMode='refuse';preflightDelay=1200;
  await click('#fleet-settings summary');await click('[onclick="openSharedModal()"]');await page.selectOption('#shared-source-server','a');
  await page.waitForSelector('[data-credential-id=one]');
  assert.equal(await page.locator('#shared-source-items input:checked').count(),5);
  await page.locator('#shared-source-master').uncheck();
  await page.locator('[data-credential-id=one]').check();
  await page.locator('#shared-target-servers input[value=b]').check();
  assert.equal(await page.locator('#copy-go').isDisabled(),true);
  await page.waitForFunction(()=>document.querySelector('#shared-target-servers').textContent.includes('Checking'));
  await page.waitForFunction(()=>document.querySelector('#shared-target-servers').textContent.includes('Sign in required'));
  assert.equal(await page.locator('#copy-go').isDisabled(),true);
  assert.equal(copies.length,0);
  assert.deepEqual(preflightCalls[0],{source:'a',servers:['b']});
  preflightMode='ok';preflightDelay=0;
  await click('[data-shared-action="check"]');
  await page.waitForFunction(()=>!document.querySelector('#copy-go').disabled);
  await click('#copy-go');
  await page.waitForFunction(()=>document.querySelector('#copy-results').textContent.includes('b · Applied'));
  assert.equal(copies.length,1);assert.deepEqual(copies[0].servers,['b']);

  transferMode='unknown';copies.length=0;
  await page.locator('#shared-target-servers input[value=b]').check();
  await page.waitForFunction(()=>!document.querySelector('#copy-go').disabled);
  await click('#copy-go');
  await page.waitForFunction(()=>document.querySelector('#shared-target-servers').textContent.includes('Unknown'));
  assert.equal(await page.locator('#shared-target-servers input[value=b]').isChecked(),false);
  assert.equal(await page.locator('#copy-go').isDisabled(),true);
  const unknownId=copies[0].request_id;
  transferMode='ok';
  await click('[data-shared-action="check"]');
  await page.waitForFunction(()=>document.querySelector('#shared-target-servers').textContent.includes('Ready'));
  await page.locator('#shared-target-servers input[value=b]').check();
  await page.waitForFunction(()=>!document.querySelector('#copy-go').disabled);
  await click('#copy-go');
  await page.waitForFunction(()=>document.querySelector('#copy-results').textContent.includes('b · Applied'));
  assert.equal(copies[1].request_id,unknownId);

  preflightMode='ok';previewDelay=300;
  const preflightBefore=preflightCalls.length;
  await page.selectOption('#shared-source-server','a');
  await page.selectOption('#shared-source-server','b');
  await page.waitForSelector('[data-credential-id=from-b]');
  await page.waitForTimeout(450);
  assert.equal(await page.locator('[data-credential-id=two]').count(),0);
  assert.equal(await page.locator('#shared-target-servers input:checked').count(),0);
  assert.equal((await page.locator('#copy-results').textContent()).trim(),'');
  assert.equal(preflightCalls.length,preflightBefore);
  previewDelay=0;
  // Rollout modal: explicit target subset, canary, failed retry subset, and no unselected target.
  await page.locator('#shared-modal .modal-close-x').click();
  await click('#update-all-panels-btn');
  await page.waitForSelector('#rollout-modal:not(.hidden)');
  await page.waitForFunction(()=>document.querySelectorAll('#rollout-targets input[data-rollout-target]').length>=2);
  assert.equal(await page.locator('#rollout-targets input[value=c]').isDisabled(),true);
  await page.locator('#rollout-targets input[value=b]').uncheck();
  await page.selectOption('#rollout-canary','a');
  await click('#rollout-start-btn');
  await page.waitForFunction(()=>document.querySelector('#panel-update-results').textContent.includes('rollout · failed'));
  assert.equal(rolloutPosts.length,1);
  assert.deepEqual(rolloutPosts[0].servers,['a']);
  assert.equal(rolloutPosts[0].canary,'a');
  assert.equal(rolloutPosts[0].target,'a'.repeat(40));
  assert.equal(rolloutPosts[0].retry,undefined);
  const retryBtn=page.getByRole('button',{name:'Retry confirmed failures'}).first();
  await retryBtn.click();
  await page.waitForFunction(()=>document.querySelector('#panel-update-results').textContent.includes('rollout · succeeded'));
  assert.equal(rolloutPosts.length,2);
  assert.equal(rolloutPosts[1].retry,'job1');
  assert.deepEqual(rolloutPosts[1].servers,['a']);
  assert.equal(rolloutPosts[1].canary,'a');
  await page.locator('#rollout-modal .modal-close-x').click().catch(()=>{});
  // Refresh failure keeps the last good snapshot rendered and the button usable.
  snapshotFail=true;
  await click('#refresh-btn');
  await page.waitForFunction(()=>document.querySelector('#msg').textContent.includes('Refresh failed'));
  assert(await page.locator('.server-row').count()>0);
  assert.equal(await page.locator('#refresh-btn').isDisabled(),false);
  snapshotFail=false;
  rolloutMode='missing';
  await click('#update-all-panels-btn');
  await page.waitForFunction(()=>document.querySelector('#rollout-prereqs').textContent.includes('d1 missing'));
  assert.equal(await page.locator('#rollout-start-btn').isDisabled(),true);
  await page.locator('#rollout-modal .modal-close-x').click();
  assert.deepEqual(errors,[]);
  console.log('PASS panel flags, reload, keyboard, error recovery, settings navigation, themes and Fleet preflight/transfer/retry');
} catch(e){console.error(errors,await page.locator('#msg').allTextContents(),await page.evaluate(()=>[...document.querySelectorAll('*')].filter(e=>e.getBoundingClientRect().right>innerWidth).slice(0,5).map(e=>e.className)));throw e;}finally{await b.close();}
