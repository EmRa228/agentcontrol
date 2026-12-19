// npm install --prefix /tmp/ac-browser playwright @sparticuz/chromium
// BROWSER_DEPS=/tmp/ac-browser node tests/browser.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {createRequire} from 'node:module';
const require=createRequire(process.env.BROWSER_DEPS+'/package.json');
const {chromium}=require('playwright');
const binary=(await import(require.resolve('@sparticuz/chromium'))).default;
const b=await chromium.launch({args:binary.args,executablePath:await binary.executablePath()});
const ctx=await b.newContext();let flags={cursor_enabled:true,opencode_enabled:true};let reject=false,missing=false,copies=[];let preflightMode='ok',preflightDelay=0,preflightCalls=[],previewDelay=0,transferMode='default';
const errors=[],calls=[];
const folders=[{name:'example',running:true,agent_url:'https://invalid.example',path:'/example'},{name:'second',path:'/second'}];
const servers=['a','b','c','d'].map(id=>({id,name:'Server '+id,url:'https://invalid.example',paused:id==='d',online:id!=='d',features:{cursor_enabled:id==='b',opencode_enabled:true},folders}));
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
    return r.fulfill({json:{summary:{components:['model_store'],credentials}}});
  }
  if(p==='/api/fleet/settings/preflight'){
    const check=req.postDataJSON();preflightCalls.push(check);
    if(preflightDelay)await new Promise(resolve=>setTimeout(resolve,preflightDelay));
    if(preflightMode==='refuse')return r.fulfill({json:{ok:false,results:check.servers.map(id=>({id,ok:false,step:'capabilities',code:'auth_required',status:401,retryable:false}))}});
    return r.fulfill({json:{ok:true,results:check.servers.map(id=>({id,ok:true,step:'capabilities',code:'ok',status:200,retryable:false,version:2,enabled:true}))}});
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
    assert.equal(await page.locator('[data-action=start]').count(),flags.cursor_enabled?2:0);
    assert.equal(await page.locator('[data-action=opencode]').count(),flags.opencode_enabled?2:0);
  }
  assert(!calls.some(p=>p.startsWith('/api/ready/')||p.startsWith('/api/start/')));
  await click('[data-action=openSettingsModal]');await click('#opencode-modal summary');
  for(const width of [360,768,1440])for(const theme of ['light','dark']){
    await page.setViewportSize({width,height:850});await page.evaluate(t=>document.documentElement.dataset.theme=t,theme);
    assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));await capture(`panel-${theme}-${width}`);
  }
  await page.goto('http://fleet.test');await page.waitForSelector('.server-row');
  for(const width of [360,768,1440])for(const theme of ['light','dark']){
    await page.setViewportSize({width,height:850});await page.evaluate(t=>setTheme(t),theme);
    assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));await capture(`fleet-${theme}-${width}`);
  }
  await page.selectOption('#status-filter','Paused');assert.equal(await page.locator('.server-row').count(),1);await page.selectOption('#status-filter','All');
  for(const id of ['a','b']){
    await click(`[data-open=${id}]`);
    assert.equal(await page.locator('#server-modal-projects').getByText('Start',{exact:true}).count(),id==='b'?2:0);
    assert.equal(await page.locator('#server-modal-projects').getByText('OpenCode',{exact:true}).count(),2);
    await page.keyboard.press('Escape');
  }
  await click('[onclick="openSharedModal()"]');await page.selectOption('#shared-source-server','a');
  await page.waitForSelector('[data-credential-id=two]');assert.equal(await page.locator('#copy-form input:checked').count(),0);
  await click('[data-credential-id=two]');await click('[onclick="selectTargets(true)"]');await page.waitForFunction(()=>!document.querySelector('#copy-go').disabled);await capture('fleet-copy');await click('#copy-go');
  await page.waitForSelector('#copy-results p');assert.deepEqual({...copies[0],request_id:undefined},{server:'a',servers:['b','c'],items:{components:['opencode_credentials'],credential_ids:['two']},restart_serve:false,request_id:undefined});assert(/^[a-f0-9]{32}$/.test(copies[0].request_id));
  await click('#copy-go');await page.waitForFunction(()=>document.querySelector('#copy-results').textContent.includes('c · Applied'));
  assert.deepEqual(copies[1].servers,['c']);assert.equal(copies[1].request_id,copies[0].request_id);assert(!calls.includes('/api/fleet/settings'));

  await click('#shared-modal .modal-close-x');
  copies.length=0;preflightCalls.length=0;preflightMode='refuse';preflightDelay=250;
  await click('[onclick="openSharedModal()"]');await page.selectOption('#shared-source-server','a');
  await page.waitForSelector('[data-credential-id=one]');await click('[data-credential-id=one]');
  await page.locator('#shared-target-servers input[value=b]').check();
  assert.equal(await page.locator('#copy-go').isDisabled(),true);
  assert((await page.locator('#shared-target-servers').textContent()).includes('Checking'));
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
  assert.deepEqual(errors,[]);
  console.log('PASS panel flags, reload, keyboard, error recovery, settings navigation, themes and Fleet preflight/transfer/retry');
} catch(e){console.error(errors,await page.locator('#msg').allTextContents(),await page.evaluate(()=>[...document.querySelectorAll('*')].filter(e=>e.getBoundingClientRect().right>innerWidth).slice(0,5).map(e=>e.className)));throw e;}finally{await b.close();}
