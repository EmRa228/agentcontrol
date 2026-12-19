import {build} from 'esbuild';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
const bundle=await build({stdin:{resolveDir:process.cwd(),contents:['registry','settings','health','notify','jobs'].map(m=>`export * from './src/${m}'`).join(';')+"; export {default as worker} from './src/index'"},bundle:true,platform:'node',format:'esm',write:false});
const ac=await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].contents).toString('base64'));
function fixture(){
 const db=new DatabaseSync(':memory:');db.exec(readFileSync('migrations/0001_registry.sql','utf8'));
 const DB={prepare(sql){const q=db.prepare(sql);return {bind(...args){this.args=args;return this},first(){return q.get(...this.args||[])},all(){return {results:q.all(...this.args||[])}},run(){return {meta:q.run(...this.args||[])}}}},batch(stmts){db.exec('BEGIN');try{const result=stmts.map(q=>q.run());db.exec('COMMIT');return result;}catch(e){db.exec('ROLLBACK');throw e;}}};
 const KV=new Map();KV.put=KV.set;return {KV,DB,FLEET_ENC_KEY:Buffer.alloc(32,3).toString('base64'),REGISTRY:'freeze'};
}
const server=id=>({id,name:id,url:'https://'+id+'.invalid',addedAt:1,password:'',credential:'private-test',credentialType:'panel-session'});
test('wrong key, touch, pause, migration, optimistic locking',async()=>{
 const env=fixture();env.REGISTRY='kv';const records=[server('a')];await ac.saveServer(env,records,'a','create');
 const cipher=records[0].credential;assert(!env.KV.get('servers').includes('private-test'));
 const wrong={...env,FLEET_ENC_KEY:Buffer.alloc(32,2).toString('base64')};
 await assert.rejects(ac.unlock(records[0],wrong));records[0].paused=true;await ac.saveServer(wrong,records,'a','metadata');assert.equal(records[0].credential,cipher);
 env.REGISTRY='freeze';await ac.migrateRegistry(env,false);await ac.migrateRegistry(env,false);env.REGISTRY='d1';
 const read=()=>ac.readServers(env.KV,env);const a=await read(),b=await read();assert.equal((await ac.unlock(a[0],env)).credential,'private-test');
 a[0].lastAccessedAt=12;await ac.saveServer(env,a,'a','touch');b[0].paused=false;await ac.saveServer(env,b,'a','metadata');
 await assert.rejects(ac.saveServer(env,a,'a','delete'));assert.equal((await read())[0].lastAccessedAt,12);
 const c=await read();c[0].credential='updated';await ac.saveServer(env,c,'a','auth');assert.equal((await ac.unlock((await read())[0],env)).credential,'updated');
});
test('direct copy is explicit',()=>{
 const payload={opencode_json:{secret:'sentinel'},opencode_credentials:['one','two'].map(id=>({id,integrationID:'openai',value:{type:'oauth',secret:'sentinel'}}))};
 for(const raw of [null,{},[],{components:[]},{components:['opencode_credentials']},{components:['opencode_credentials'],credential_ids:['missing']}])assert.equal(ac.directSelection(raw,payload),null);
 assert(!JSON.stringify(ac.summarizePayload(payload)).includes('sentinel'));
 const out=ac.directSelection({components:['opencode_credentials'],credential_ids:['two']},payload);assert.equal(out.opencode_json,undefined);assert.deepEqual(out.opencode_credentials.map(c=>c.id),['two']);
});
test('health and channel delivery',async()=>{
 for(const [code,state] of [[401,'auth_required'],[403,'permission_denied'],[429,'rate_limited'],[503,'offline'],[200,'unknown']])assert.equal(ac.classify(code,'html'),state);
 assert.equal(ac.classify(200,{checks:[],status:'critical'}),'degraded');
 const config=ac.defaultNotifyConfig();config.channels.webhook={enabled:true,url:'https://example.invalid'};config.channels.telegram={enabled:true,bot_token:'t',chat_id:'id'};
 let webhookCalls=0,telegramCalls=0;
 global.fetch=async url=>{if(String(url)===config.channels.webhook.url){webhookCalls++;return new Response('',{status:webhookCalls===1?500:200});}telegramCalls++;return Response.json({ok:false});};
 const results=await ac.notifyFleet(config,'critical','title','body');assert(results.webhook.ok&&!results.telegram.ok);assert.equal(webhookCalls,2);assert.equal(telegramCalls,1);assert.equal(results.telegram.retryable,false);
 await ac.notifyFleet(config,'critical','title','body',results);assert.equal(webhookCalls,2);assert.equal(telegramCalls,1);
 const realNow=Date.now;let now=1_000_000_000;Date.now=()=>now;
 try{
   const calls=[];global.fetch=async url=>{const channel=String(url).includes('telegram')?'telegram':'webhook';calls.push(channel);return channel==='webhook'?Response.json({}, {status:400}):Response.json({ok:true});};
   const cfg=ac.defaultNotifyConfig();cfg.min_severity='info';cfg.fail_threshold=1;cfg.channels.webhook={enabled:true,url:config.channels.webhook.url};cfg.channels.telegram={enabled:true,bot_token:'t',chat_id:'id'};
   const kv=fixture().KV;
   await ac.transition(kv,'state','history',cfg,'x','healthy',{});
   await ac.transition(kv,'state','history',cfg,'x','offline',{});
   assert.deepEqual(calls,['webhook','telegram']);
   let state=JSON.parse(kv.get('state'));assert.equal(state.status,'offline');assert.equal(state.notified,true);assert.equal(state.event,undefined);assert.equal(state.lastDelivery.webhook.retryable,false);
   await ac.transition(kv,'state','history',cfg,'x','offline',{});now+=600000;await ac.transition(kv,'state','history',cfg,'x','offline',{});
   assert.deepEqual(calls,['webhook','telegram']);
   await ac.transition(kv,'state','history',cfg,'x','healthy',{});
   assert.deepEqual(calls,['webhook','telegram','telegram']);
   state=JSON.parse(kv.get('state'));assert.equal(state.notified,false);assert.equal(state.event,undefined);

   const retryCalls=[];let attempts=0;global.fetch=async url=>{const channel=String(url).includes('telegram')?'telegram':'webhook';retryCalls.push(channel);if(channel==='telegram')return Response.json({ok:true});attempts++;return attempts===1?new Response('',{status:429,headers:{'Retry-After':'120'}}):new Response('',{status:200});};
   const retry=ac.defaultNotifyConfig();retry.min_severity='info';retry.fail_threshold=1;retry.channels.webhook={enabled:true,url:'https://example.invalid/hook'};retry.channels.telegram={enabled:true,bot_token:'t',chat_id:'id'};
   const kvRetry=fixture().KV;now=2_000_000_000;
   await ac.transition(kvRetry,'state','history',retry,'y','offline',{});
   assert.deepEqual(retryCalls,['webhook','telegram']);
   let retryState=JSON.parse(kvRetry.get('state'));assert.equal(retryState.lastDelivery.webhook.retryable,true);assert(retryState.lastDelivery.webhook.nextAttemptAt>=now+120000);
   now+=30000;await ac.transition(kvRetry,'state','history',retry,'y','offline',{});
   assert.deepEqual(retryCalls,['webhook','telegram']);
   now+=200000;await ac.transition(kvRetry,'state','history',retry,'y','offline',{});
   assert.deepEqual(retryCalls,['webhook','telegram','webhook']);
   retryState=JSON.parse(kvRetry.get('state'));assert.equal(retryState.lastDelivery.webhook.ok,true);assert.equal(retryState.event,undefined);assert.equal(retryState.notified,true);

   const legacyKv=fixture().KV;legacyKv.set('state',JSON.stringify({status:'offline',observed:'offline',count:1,notified:true,delivery:{webhook:{ok:true,at:1,reason:'delivered'}},event:{severity:'critical',title:'legacy',message:'legacy',pending:{webhook:{ok:false,at:1,reason:'HTTP 503'}}}}));
   global.fetch=async()=>new Response('',{status:200});
   await ac.transition(legacyKv,'state','history',cfg,'legacy','offline',{});
   const legacyState=JSON.parse(legacyKv.get('state'));assert.equal(legacyState.event,undefined);assert.equal(legacyState.lastDelivery.webhook.ok,true);
 }finally{Date.now=realNow;}
 const off=ac.defaultNotifyConfig();off.channels.webhook.enabled=false;off.channels.telegram.enabled=false;
 global.fetch=async()=>{throw Error('disabled channel called');};
 const kv2=fixture().KV;for(const state of ['healthy','offline','offline']){await ac.transition(kv2,'state','history',off,'x',state,{});}
 const noDelivery=JSON.parse(kv2.get('state'));assert.equal(noDelivery.status,'offline');assert.equal(noDelivery.notified,false);assert.equal(noDelivery.event,undefined);
 const sent=[];global.fetch=async url=>{sent.push(String(url));return Response.json(url.includes('telegram')?{ok:true}:{});};
 const kv3=fixture().KV;const both=ac.defaultNotifyConfig();both.min_severity='info';both.channels.webhook={enabled:true,url:'https://example.invalid/hook'};both.channels.telegram={enabled:true,bot_token:'t',chat_id:'id'};
 for(const state of ['healthy','offline','offline','healthy'])await ac.transition(kv3,'state','history',both,'x',state,{});
 assert.equal(sent.length,4);assert.equal(JSON.parse(kv3.get('state')).notified,false);
});
for(const scenario of ['same-process','old-version','rollback','success'])test('rollout '+scenario,async()=>{
 const env=fixture();env.KV.set('servers',JSON.stringify({servers:['a','b','c'].map(server)}));await ac.migrateRegistry(env,false);env.REGISTRY='d1';
 const sha='b'.repeat(40),posts=[];global.fetch=async()=>Response.json({sha,version:'2.0.0'});const id=(await (await ac.enqueue(env,{request_id:'1'.repeat(32)})).json()).id;
 const proxy=async(s,path,method,body)=>{
  if(method==='POST'){posts.push({id:s.id,request:body});return Response.json({},{status:202});}
  if(path==='/api/health')return Response.json({status:'ok',checks:[{status:'ok'}],version:'2.0.0'});
  const req=posts.find(x=>x.id===s.id)?.request;
  return Response.json({protocol:2,isolated:true,instance_id:req&&scenario!=='same-process'?'new':'old',runtime_sha:req&&scenario!=='old-version'?sha:'a'.repeat(40),runtime_version:'2.0.0',job:{id:req?.request_id,target:sha,stage:scenario==='rollback'?'rolled_back':'succeeded'}});
 };
 const now=Date.now;let t=now();Date.now=()=>t;
 try{for(let i=0;i<10;i++){await ac.advance(env,proxy);t+=60000;}}finally{Date.now=now;}
 assert.equal(posts.length,scenario==='success'?3:1);const status=await (await ac.jobStatus(env,id)).json();assert.equal(status.stage,scenario==='success'?'succeeded':'failed');
});
test('copy leases, no stored secrets, cancellation only before write',async()=>{
 const env=fixture();env.KV.set('servers',JSON.stringify({servers:['a','b','c','d','e'].map(server)}));await ac.migrateRegistry(env,false);env.REGISTRY='d1';
 const ref={server:'a',components:['model_store'],credential_ids:[],restart:false,fingerprint:await ac.fingerprint(env,{value:'never-persist'})};
 const enqueue=async()=> (await (await ac.enqueueCopy(env,['b','c','d','e'],ref,'1'.repeat(32))).json()).id;
 const id=await enqueue();assert.equal(await enqueue(),id);
 assert(!env.DB.prepare('select options from jobs').first().options.includes('never-persist'));
 const seen=[];const task=async()=>async id=>{seen.push(id);return 'applied'};
 await ac.advance(env,null,task);await ac.jobStatus(env,id,true);await ac.advance(env,null,task);
 assert.deepEqual(seen,['b','c','d']);assert.equal((await (await ac.jobStatus(env,id)).json()).stage,'partial');
});
test('copy reports partial when every destination is partially applied',async()=>{
 const env=fixture();env.KV.set('servers',JSON.stringify({servers:['a','b','c'].map(server)}));await ac.migrateRegistry(env,false);env.REGISTRY='d1';
 const ref={server:'a',components:['model_store'],credential_ids:[],restart:false,fingerprint:await ac.fingerprint(env,{value:'fixture'})};
 const id=(await (await ac.enqueueCopy(env,['b','c'],ref,'2'.repeat(32))).json()).id;
 const task=async()=>async()=>'partial';
 await ac.advance(env,null,task);
 assert.equal((await (await ac.jobStatus(env,id)).json()).stage,'partial');
});
test('rotation preserves readable data; bad key cannot erase registry',async()=>{
 const env=fixture();env.KV.set('servers',JSON.stringify({servers:[server('x')]}));await ac.migrateRegistry(env,false);
 env.REGISTRY='rotate';env.PREVIOUS_ENC_KEY=env.FLEET_ENC_KEY;env.FLEET_ENC_KEY=Buffer.alloc(32,4).toString('base64');env.KEY_VERSION='2';
 await ac.rotateRegistry(env,false);delete env.PREVIOUS_ENC_KEY;env.REGISTRY='d1';
 const [s]=await ac.readServers(env.KV,env);assert.equal((await ac.unlock(s,env)).credential,'private-test');
 await assert.rejects(ac.readServers(env.KV,{...env,DB:undefined}));
 env.REGISTRY='freeze';
 await ac.exportRegistryToKv(env,false);env.REGISTRY='kv';
 const [back]=await ac.readServers(env.KV,env);assert.equal((await ac.unlock(back,env)).credential,'private-test');
});
test('explicit registry operation mapping and per-ID rollback export',async()=>{
 const env=fixture();env.KV.set('servers',JSON.stringify({servers:[server('a')]}));
 const runCron=async()=>{let pending;ac.worker.scheduled({cron:'* * * * *'},env,{waitUntil(promise){pending=promise;}});if(pending)await pending;};
 await assert.rejects(ac.executeRegistryOperation({...env,REGISTRY_OPERATION:'export-apply',REGISTRY_OPERATION_ID:undefined}),/operation_id_required/);
 await assert.rejects(ac.executeRegistryOperation({...env,REGISTRY_OPERATION:'bogus',REGISTRY_OPERATION_ID:'x'}),/invalid_operation/);
 env.REGISTRY='freeze';env.REGISTRY_OPERATION='apply';env.REGISTRY_OPERATION_ID='migration-1';
 await runCron();env.REGISTRY='d1';
 const rows=await ac.readServers(env.KV,env);assert.equal(rows.length,1);
 const next=[...rows,server('b')];await ac.saveServer(env,next,'b','create');
 let changed=await ac.readServers(env.KV,env);changed.find(s=>s.id==='b').paused=true;changed.find(s=>s.id==='b').credential='reauth-secret';await ac.saveServer(env,changed,'b','auth');
 changed=await ac.readServers(env.KV,env);await ac.saveServer(env,changed,'a','delete');
 env.REGISTRY='freeze';env.REGISTRY_OPERATION='export-verify';env.REGISTRY_OPERATION_ID='rollback-1';
 await runCron();
 const beforeExport=JSON.parse(env.KV.get('servers')).servers;assert.equal(beforeExport.length,1);assert.equal(beforeExport[0].id,'a');
 env.REGISTRY_OPERATION='export-apply';await runCron();
 const exported=JSON.parse(env.KV.get('servers')).servers;assert.equal(exported.length,1);assert.equal(exported[0].id,'b');assert.equal(exported[0].paused,true);
 assert.equal((await ac.unlock(exported[0],env)).credential,'reauth-secret');
 assert([...env.KV.keys()].some(key=>String(key).startsWith('registry_backup:')));
 env.REGISTRY='d1';const updated=await ac.readServers(env.KV,env);updated[0].paused=false;await ac.saveServer(env,updated,'b','metadata');
 env.REGISTRY='freeze';env.REGISTRY_OPERATION='export-apply';await runCron();
 assert.equal(JSON.parse(env.KV.get('servers')).servers[0].paused,true);
 assert.equal((await ac.executeRegistryOperation(env)).skipped,true);
 env.REGISTRY='kv';const restored=(await ac.readServers(env.KV,env))[0];assert.equal((await ac.unlock(restored,env)).credential,'reauth-secret');
});
test('successful copy requires applied restart_serve and exposes partial results',async()=>{
 const env=fixture();env.REGISTRY='kv';env.FLEET_PASSWORD='fixture';
 env.KV.set('servers',JSON.stringify({servers:[server('a'),server('b')]}));
 const headers={'X-Fleet-Password':'fixture','Content-Type':'application/json'};
 const posts=[];let destinationReply={status:207,body:{ok:false,applied:['opencode_json'],errors:['restart_serve: failed']}};
 global.fetch=async(url,init)=>{
   if(init.method==='GET'&&String(url).includes('capabilities=1'))return Response.json({version:2,enabled:true});
   if(init.method==='GET')return Response.json({version:2,opencode_json:{fixture:true}});
   posts.push(JSON.parse(init.body));return Response.json(destinationReply.body,{status:destinationReply.status});
 };
 const requestId='c'.repeat(32);
 const send=restart=>ac.worker.fetch(new Request('https://fleet.invalid/api/fleet/settings/transfer',{method:'POST',body:JSON.stringify({server:'a',servers:['b'],items:{components:['opencode_json']},restart_serve:restart,request_id:requestId}),headers}),env);
 const first=await (await send(true)).json();assert.equal(first.ok,false);assert.equal(first.results[0].error,'Partially applied');assert.deepEqual(first.results[0].applied,['opencode_json']);assert.equal(posts[0].request_id,requestId);assert.equal(posts[0].restart_serve,true);
 destinationReply={status:200,body:{ok:true,applied:['opencode_json']}};
 const missingRestart=await (await send(true)).json();assert.equal(missingRestart.ok,false);assert.equal(missingRestart.results[0].ok,false);
 destinationReply={status:200,body:{ok:true,applied:['opencode_json','restart_serve']}};
 const retried=await (await send(true)).json();assert.equal(retried.ok,true);assert.equal(posts[2].request_id,requestId);assert.equal(posts[2].restart_serve,true);
});
test('preflight validates registry selection and bounds capability concurrency',async()=>{
 const env=fixture();env.REGISTRY='kv';env.FLEET_PASSWORD='fixture';
 const ids=['s','t1','t2','t3','t4','t5','t6','t7','p'];
 env.KV.set('servers',JSON.stringify({servers:ids.map(id=>({...server(id),paused:id==='p'}))}));
 const headers={'X-Fleet-Password':'fixture','Content-Type':'application/json'};
 const request=body=>ac.worker.fetch(new Request('https://fleet.invalid/api/fleet/settings/preflight',{method:'POST',headers,body:JSON.stringify(body)}),env);
 let calls=0,active=0,max=0;
 global.fetch=async(url,init)=>{
   assert.equal(init.method,'GET');const u=new URL(url);
   assert.equal(u.pathname,'/api/settings/sync');assert.equal(u.searchParams.get('capabilities'),'1');
   calls++;active++;max=Math.max(max,active);
   await new Promise(resolve=>setTimeout(resolve,25));
   active--;
   return Response.json({version:2,enabled:true});
 };
 for(const body of [
   {source:'s'},
   {source:'s',servers:[]},
   {source:'s',servers:['t1','unknown']},
   {source:'s',servers:['t1','t1']},
   {source:'s',servers:['s']},
   {source:'unknown',servers:['t1']},
   {source:'s',servers:['t1'],url:'https://evil.invalid'},
   {source:'s',servers:Array.from({length:41},(_,i)=>'t'+(i+1))},
 ]){
   assert.equal((await request(body)).status,400,JSON.stringify(body));
 }
 assert.equal(calls,0);
 const response=await request({source:'s',servers:['t1','t2','t3','t4','t5','t6','t7']});
 assert.equal(response.status,200);const data=await response.json();
 assert.equal(data.ok,true);assert.equal(data.results.length,7);assert.deepEqual(data.results.map(r=>r.id),['t1','t2','t3','t4','t5','t6','t7']);
 assert.equal(max,3);assert.equal(calls,7);
 global.fetch=async()=>{throw Error('paused target must not be contacted');};
 const paused=await (await request({source:'s',servers:['p']})).json();
 assert.equal(paused.ok,false);assert.deepEqual({id:paused.results[0].id,ok:paused.results[0].ok,step:paused.results[0].step,code:paused.results[0].code,retryable:paused.results[0].retryable},{id:'p',ok:false,step:'registry',code:'paused',retryable:false});
});
test('preflight distinguishes capability failures and never forwards raw responses',async()=>{
 const cases=[
   ['auth_required',()=>new Response('{}',{status:401}),401,false],
   ['insufficient_role',()=>Response.json({code:'insufficient_role'},{status:403}),403,false],
   ['unsupported',()=>new Response('',{status:404}),404,false],
   ['disabled',()=>Response.json({code:'integration_disabled'},{status:409}),409,false],
   ['maintenance',()=>Response.json({code:'maintenance'},{status:503}),503,true],
   ['unavailable',()=>Response.json({error:'down'},{status:503}),503,true],
   ['throttled',()=>new Response('',{status:429}),429,true],
   ['timeout',()=>{const e=new Error('timed out');e.name='TimeoutError';throw e;},undefined,true],
   ['offline',()=>{throw new TypeError('fetch failed');},undefined,true],
   ['invalid_response',()=>new Response('<html>not json</html>',{status:200}),200,false],
   ['invalid_response',()=>Response.json({version:2}),200,false],
   ['unsupported_version',()=>Response.json({version:3,enabled:true}),200,false],
   ['integration_disabled',()=>Response.json({version:2,enabled:false}),200,false],
   ['ok',()=>Response.json({version:2,enabled:true,opencode_secrets:{secret:'must-not-leak'}}),200,false],
 ];
 for(const [code,reply,status,retryable] of cases){
   const env=fixture();env.REGISTRY='kv';env.FLEET_PASSWORD='fixture';
   env.KV.set('servers',JSON.stringify({servers:[server('s'),server('t')]}));
   const headers={'X-Fleet-Password':'fixture','Content-Type':'application/json'};
   global.fetch=async(url,init)=>{assert.equal(init.method,'GET');assert(String(url).includes('/api/settings/sync?capabilities=1'));return reply();};
   const response=await ac.worker.fetch(new Request('https://fleet.invalid/api/fleet/settings/preflight',{method:'POST',headers,body:JSON.stringify({source:'s',servers:['t']})}),env);
   assert.equal(response.status,200,code);
   const data=await response.json();const r=data.results[0];
   assert.equal(r.id,'t');assert.equal(r.ok,code==='ok');assert.equal(r.step,'capabilities');assert.equal(r.code,code);assert.equal(r.retryable,retryable);assert.equal(r.status,status);
   if(code==='integration_disabled')assert.equal(r.enabled,false);
   if(code==='ok'){assert.equal(r.enabled,true);assert.equal(r.version,2);assert(!JSON.stringify(data).includes('must-not-leak'));}
 }
});
test('transfer capability refusal performs zero POSTs and a valid copy writes once',async()=>{
 const env=fixture();env.REGISTRY='kv';env.FLEET_PASSWORD='fixture';
 env.KV.set('servers',JSON.stringify({servers:[server('a'),server('b')]}));
 const headers={'X-Fleet-Password':'fixture','Content-Type':'application/json'};
 const posts=[];let capability=()=>Response.json({code:'unauthorized'},{status:401});
 global.fetch=async(url,init)=>{
   const u=new URL(url);
   if(init.method==='GET'&&u.pathname==='/api/settings/sync'&&u.searchParams.get('capabilities')==='1')return capability();
   if(init.method==='GET'&&u.pathname==='/api/settings/sync')return Response.json({version:2,opencode_json:{fixture:true}});
   posts.push(JSON.parse(init.body));return Response.json({ok:true,applied:['opencode_json']});
 };
 const send=()=>ac.worker.fetch(new Request('https://fleet.invalid/api/fleet/settings/transfer',{method:'POST',headers,body:JSON.stringify({server:'a',servers:['b'],items:{components:['opencode_json']},request_id:'9'.repeat(32)})}),env);
 const refused=await (await send()).json();
 assert.equal(refused.ok,false);assert.equal(refused.results[0].ok,false);assert.equal(refused.results[0].code,'auth_required');assert.equal(refused.results[0].status,401);assert.equal(refused.results[0].step,'capabilities');assert.equal(posts.length,0);
 capability=()=>Response.json({version:2,enabled:true});
 const applied=await (await send()).json();
 assert.equal(applied.ok,true);assert.equal(applied.results[0].ok,true);assert.equal(applied.results[0].code,'applied');assert.equal(posts.length,1);assert.equal(posts[0].request_id,'9'.repeat(32));
});
test('large copy requires D1 and checks capability before each queued write',async()=>{
 const noD1=fixture();noD1.REGISTRY='kv';noD1.FLEET_PASSWORD='fixture';delete noD1.FLEET_ENC_KEY;
 noD1.KV.set('servers',JSON.stringify({servers:['a','b','c','d','e'].map(server)}));
 let targetPosts=0;
 global.fetch=async(url,init)=>{if(init.method==='POST')targetPosts++;return Response.json({version:2,model_store:{fixture:true}});};
 const headers={'X-Fleet-Password':'fixture','Content-Type':'application/json'};
 const body={server:'a',servers:['b','c','d','e'],items:{components:['model_store']},request_id:'8'.repeat(32)};
 const rejected=await ac.worker.fetch(new Request('https://fleet.invalid/api/fleet/settings/transfer',{method:'POST',headers,body:JSON.stringify(body)}),noD1);
 assert.equal(rejected.status,409);assert.equal(targetPosts,0);

 const env=fixture();env.REGISTRY='freeze';env.FLEET_PASSWORD='fixture';
 env.KV.set('servers',JSON.stringify({servers:['a','b','c','d','e'].map(server)}));
 await ac.migrateRegistry(env,false);env.REGISTRY='d1';
 const capabilities=[];const writes=[];
 global.fetch=async(url,init)=>{
   const u=new URL(url);
   if(init.method==='GET'&&u.pathname==='/api/settings/sync'&&u.searchParams.get('capabilities')==='1'){
     capabilities.push(u.hostname);return Response.json({version:2,enabled:true});
   }
   if(init.method==='GET'&&u.pathname==='/api/settings/sync')return Response.json({version:2,model_store:{fixture:true}});
   writes.push({host:u.hostname,body:JSON.parse(init.body)});return Response.json({ok:true,applied:['model_store']});
 };
 const queued=await ac.worker.fetch(new Request('https://fleet.invalid/api/fleet/settings/transfer',{method:'POST',headers,body:JSON.stringify(body)}),env);
 assert.equal(queued.status,202);const job=await queued.json();assert(job.id);
 const waitForScheduled=()=>{const pending=[];ac.worker.scheduled({cron:'* * * * *'},env,{waitUntil(promise){pending.push(promise);}});return Promise.all(pending);};
 await waitForScheduled();await waitForScheduled();
 const status=await (await ac.jobStatus(env,job.id)).json();
 assert.equal(status.stage,'succeeded');
 assert.deepEqual(status.results.map(r=>r.server_id),['b','c','d','e']);
 assert(status.results.every(r=>r.stage==='applied'));
 assert.deepEqual([...capabilities].sort(),['b.invalid','c.invalid','d.invalid','e.invalid']);
 assert.equal(writes.length,4);assert(writes.every(w=>w.body.request_id==='8'.repeat(32)));
});
test('mixed 200/207 results retry only failed targets and ambiguous POST is unknown',async()=>{
 const env=fixture();env.REGISTRY='kv';env.FLEET_PASSWORD='fixture';
 env.KV.set('servers',JSON.stringify({servers:[server('a'),server('b'),server('c')]}));
 const headers={'X-Fleet-Password':'fixture','Content-Type':'application/json'};
 const posts=[];let cAttempts=0;let timeoutPost=false;
 global.fetch=async(url,init)=>{
   const u=new URL(url);
   if(init.method==='GET'&&u.pathname==='/api/settings/sync'&&u.searchParams.get('capabilities')==='1')return Response.json({version:2,enabled:true});
   if(init.method==='GET'&&u.pathname==='/api/settings/sync')return Response.json({version:2,model_store:{fixture:true}});
   const host=u.hostname.split('.')[0];
   const payload=JSON.parse(init.body);posts.push({host,payload});
   if(timeoutPost){const e=new Error('timeout');e.name='TimeoutError';throw e;}
   if(host==='b')return Response.json({ok:true,applied:['model_store']});
   cAttempts++;
   return cAttempts===1
     ?Response.json({ok:false,applied:[],errors:['partial']},{status:207})
     :Response.json({ok:true,applied:['model_store']});
 };
 const send=servers=>ac.worker.fetch(new Request('https://fleet.invalid/api/fleet/settings/transfer',{method:'POST',headers,body:JSON.stringify({server:'a',servers,items:{components:['model_store']},request_id:'7'.repeat(32)})}),env);
 const first=await (await send(['b','c'])).json();
 assert.equal(first.ok,false);
 assert.deepEqual(first.results.map(r=>({id:r.id,ok:r.ok,code:r.code,status:r.status,server:r.server})),[
   {id:'b',ok:true,code:'applied',status:200,server:'b'},
   {id:'c',ok:false,code:'partial',status:207,server:'c'},
 ]);
 assert.equal(posts.filter(p=>p.host==='b').length,1);
 assert.equal(posts.filter(p=>p.host==='c').length,1);
 const retry=await (await send(['c'])).json();
 assert.equal(retry.ok,true);assert.equal(cAttempts,2);
 assert.equal(posts.filter(p=>p.host==='b').length,1);
 assert.equal(posts.filter(p=>p.host==='c').length,2);
 assert(posts.every(p=>p.payload.request_id==='7'.repeat(32)));
 timeoutPost=true;
 const before=posts.length;
 const timeout=await (await send(['c'])).json();
 assert.equal(timeout.ok,false);assert.equal(timeout.results[0].ok,false);assert.equal(timeout.results[0].code,'unknown_outcome');assert.equal(timeout.results[0].retryable,false);
 assert.equal(posts.length,before+1);assert(posts[posts.length-1].payload.request_id==='7'.repeat(32));
});
test('Worker transfer enforces origin, exact selection, paused and invalid upstream replies',async()=>{
 const env=fixture();env.REGISTRY='kv';env.FLEET_PASSWORD='fixture';
 env.KV.set('servers',JSON.stringify({servers:[server('a'),server('b'),{...server('c'),paused:true}]}));
 const headers={'X-Fleet-Password':'fixture','Content-Type':'application/json'};
 const req=(body,origin='https://fleet.invalid')=>ac.worker.fetch(new Request('https://fleet.invalid/api/fleet/settings/transfer',{method:'POST',body:JSON.stringify(body),headers:{...headers,origin}}),env);
 const body={server:'a',servers:['b','b','c'],items:{components:['model_store']}};
 const posts=[];
 global.fetch=async(url,init)=>{
   if(init.method==='POST'){posts.push(JSON.parse(init.body));return new Response('<html>OK</html>');}
   if(String(url).includes('capabilities=1'))return Response.json({version:2,enabled:true});
   return Response.json({version:2,model_store:{fixture:true},opencode_json:{secret:'never-send'}});
 };
 assert.equal((await req(body,'https://foreign.invalid')).status,403);
 assert.equal((await req({...body,items:{}})).status,409);
 const res=await req(body);assert.equal(res.status,200);const result=await res.json();assert.equal(result.ok,false);assert.equal(result.results.length,2);
 assert.deepEqual(posts.map(p=>({...p,request_id:undefined})),[{version:2,model_store:{fixture:true},restart_serve:false,request_id:undefined}]);assert(/^[a-f0-9]{32}$/.test(posts[0].request_id));assert(!JSON.stringify(result).includes('never-send'));
});
