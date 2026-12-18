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
test('Worker transfer enforces origin, exact selection, paused and invalid upstream replies',async()=>{
 const env=fixture();env.REGISTRY='kv';env.FLEET_PASSWORD='fixture';
 env.KV.set('servers',JSON.stringify({servers:[server('a'),server('b'),{...server('c'),paused:true}]}));
 const headers={'X-Fleet-Password':'fixture','Content-Type':'application/json'};
 const req=(body,origin='https://fleet.invalid')=>ac.worker.fetch(new Request('https://fleet.invalid/api/fleet/settings/transfer',{method:'POST',body:JSON.stringify(body),headers:{...headers,origin}}),env);
 const body={server:'a',servers:['b','b','c'],items:{components:['model_store']}};
 const posts=[];
 global.fetch=async(url,init)=>{
   if(init.method==='POST'){posts.push(JSON.parse(init.body));return new Response('<html>OK</html>');}
   return Response.json({version:2,model_store:{fixture:true},opencode_json:{secret:'never-send'}});
 };
 assert.equal((await req(body,'https://foreign.invalid')).status,403);
 assert.equal((await req({...body,items:{}})).status,409);
 const res=await req(body);assert.equal(res.status,200);const result=await res.json();assert.equal(result.ok,false);assert.equal(result.results.length,2);
 assert.deepEqual(posts.map(p=>({...p,request_id:undefined})),[{version:2,model_store:{fixture:true},restart_serve:false,request_id:undefined}]);assert(/^[a-f0-9]{32}$/.test(posts[0].request_id));assert(!JSON.stringify(result).includes('never-send'));
});
