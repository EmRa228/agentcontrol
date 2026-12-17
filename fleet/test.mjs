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
 let count=0;global.fetch=async url=>url===config.channels.webhook.url?new Response('',{status:++count===1?500:200}):Response.json({ok:false});
 const results=await ac.notifyFleet(config,'critical','title','body');assert(results.webhook.ok&&!results.telegram.ok);assert.equal(count,2);
 await ac.notifyFleet(config,'critical','title','body',results);assert.equal(count,2);
 const kv=fixture().KV;for(const state of ['healthy','offline','offline','offline'])await ac.transition(kv,'state','history',config,'test',state,{});
 assert.equal(count,3);assert.equal(JSON.parse(kv.get('state')).status,'offline');
 const recoverCalls=[];global.fetch=async url=>{recoverCalls.push(String(url));return url.includes('webhook')?Response.json({}, {status:500}):Response.json({ok:true});};
 const saved=ac.defaultNotifyConfig();saved.channels.webhook={enabled:true,url:config.channels.webhook.url};saved.channels.telegram={enabled:true,bot_token:'t',chat_id:'id'};
 await ac.transition(kv,'state','history',saved,'test','offline',{});
 assert.equal(recoverCalls.length,1);assert(recoverCalls[0].includes('telegram'));assert.equal(JSON.parse(kv.get('state')).event,undefined);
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
 assert.deepEqual(posts,[{version:2,model_store:{fixture:true},restart_serve:false}]);assert(!JSON.stringify(result).includes('never-send'));
});
