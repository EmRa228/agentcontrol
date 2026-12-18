import type {Env,StoredServer} from './index';
import {database,readServers} from './registry';
import {json} from './http';
import {classify} from './health';
import {batch} from './batch';

type Proxy=(s:StoredServer,path:string,method:string,body:unknown,env:Env)=>Promise<Response>;
const runtime='/api/update/status?runtime=1';
const uid=()=>crypto.randomUUID().replaceAll('-','');
export function verified(s:any,d:any,target:string){
  return s.protocol===2 && s.job?.id===d.id && s.job.target===target && s.job.stage==='succeeded' && !s.in_progress && s.runtime_sha===target && !!s.instance_id && s.instance_id!==d.before;
}
export async function enqueue(env:Env,body:any){
  const db=database(env);if(!db)return json({error:'D1 migration required for verified rollouts'},409);
  if(!body||env.REGISTRY!=='d1'||typeof body.request_id!=='string'||!/^\w{32}$/.test(body.request_id))return json({error:'Request ID required'},400);
  const previous=await db.prepare('SELECT id FROM jobs WHERE request_key=?').bind(body.request_id).first();if(previous)return json(previous);
  const response=await fetch('https://api.github.com/repos/EmRa228/agentcontrol/commits/main',{headers:{'User-Agent':'AgentControl-Fleet'},signal:AbortSignal.timeout(10000)});
  const target=(await response.json<{sha:string}>()).sha;
  if(!response.ok||!target||!/^([a-f0-9]{40})$/.test(target))return json({error:'Release unavailable'},503);
  if(body.target!==undefined&&body.target!==target)return json({error:'Release changed'},409);
  const versionResponse=await fetch(`https://raw.githubusercontent.com/EmRa228/agentcontrol/${target}/version.json`,{signal:AbortSignal.timeout(10000)});
  const version=(await versionResponse.json<{version:string}>()).version;
  if(!versionResponse.ok||!/^\d+\.\d+\.\d+$/.test(version))return json({error:'Release metadata unavailable'},503);
  let servers=(await readServers(env.KV,env)).filter(s=>!s.paused);
  if(body.retry){
    const previous=await db.prepare(`SELECT server_id FROM job_targets t JOIN jobs j ON j.id=t.job_id WHERE j.id=? AND j.target=? AND j.kind='rollout' AND t.stage IN ('failed','rolled_back')`).bind(body.retry,target).all<{server_id:string}>();
    servers=servers.filter(s=>previous.results.some(t=>t.server_id===s.id));
  }
  if(body.canary&&!servers.some(s=>s.id===body.canary))return json({error:'Invalid canary'},400);
  if(!servers.length)return json({error:'No active servers'},400);
  if(body.canary)servers.sort((a,b)=>Number(b.id===body.canary)-Number(a.id===body.canary));
  const id=uid(),now=Date.now();
  await db.batch([db.prepare(`INSERT INTO jobs(id,kind,request_key,created_at,updated_at,stage,target,options) VALUES(?,'rollout',?,?,?,'queued',?,?)`).bind(id,body.request_id,now,now,target,JSON.stringify({version})),
    ...servers.map((s,i)=>db.prepare(`INSERT INTO job_targets VALUES(?,?,?,'queued','{}')`).bind(id,s.id,i))]);
  return json({id,stage:'queued'},202);
}
export async function jobStatus(env:Env,id:string,cancel=false){
  const db=database(env);if(!db)return json({error:'No job storage'},409);
  const job=await db.prepare('SELECT id,kind,target,created_at,updated_at,stage FROM jobs WHERE id=?').bind(id).first();
  if(!job)return json({error:'Unknown job'},404);
  if(cancel)await db.prepare(`UPDATE job_targets SET stage='cancelled' WHERE job_id=? AND stage='queued'`).bind(id).run();
  const {results}=await db.prepare('SELECT server_id,stage,ordinal FROM job_targets WHERE job_id=? ORDER BY ordinal').bind(id).all();
  return json({...job,results});
}
export async function advance(env:Env,proxy:Proxy,copy?:CopyTask){
  const db=database(env);if(!db)return;
  const now=Date.now();
  const job=await db.prepare(`UPDATE jobs SET lease=?,stage='running',updated_at=? WHERE id=(SELECT id FROM jobs WHERE stage IN ('queued','running') ORDER BY created_at LIMIT 1) AND lease<? RETURNING id,target,kind,options`).bind(now+240000,now,now).first<{id:string,target:string,kind:string,options:string}>();
  if(!job)return;
  if(job.kind==='copy'){if(copy)await advanceCopy(db,job,copy);return;}
  const {version}=JSON.parse(job.options);
  const servers=await readServers(env.KV,env);
  const rows=async()=> (await db.prepare('SELECT * FROM job_targets WHERE job_id=? ORDER BY ordinal').bind(job.id).all<any>()).results;
  const targets=await rows();
  const failed=(t:any)=>['failed','unknown','rolled_back'].includes(t.stage);
  const active=(t:any)=>['requested','verifying'].includes(t.stage);
  const inFlight=targets.filter(active);
  const next=inFlight.length?inFlight:targets.some(failed)?[]:targets.filter(t=>t.stage==='queued').slice(0,targets.some(t=>t.stage==='verified')?3:1);
  await batch(next,async t=>{
    const server=servers.find(s=>s.id===t.server_id&&!s.paused);
    const d=JSON.parse(t.detail);
    const set=async(stage:string)=>{
      const result=await db.prepare('UPDATE job_targets SET stage=?,detail=? WHERE job_id=? AND server_id=? AND stage=?').bind(stage,JSON.stringify(d),job.id,t.server_id,t.stage).run();
      if(result.meta.changes)t.stage=stage;
      return !!result.meta.changes;
    };
    if(!server){await set('failed');return;}
    const get=async(path:string)=>{const r=await proxy(server,path,'GET',undefined,env);if(!r.ok)throw Error();return r.json<any>();};
    try{
      if(d.started && now-d.started>1200000){await set('unknown');return;}
      const status=await get(runtime);
      if(t.stage==='queued'){
        if(status.protocol!==2||!status.isolated||!status.runtime_sha||!status.instance_id||status.in_progress){await set('failed');return;}
        if(status.runtime_sha===job.target){await set('already_current');return;}
        if(classify(200,await get('/api/health'))!=='healthy'){await set('failed');return;}
        Object.assign(d,{before:status.instance_id,started:now,id:uid()});
        if(!await set('requested'))return;
        const r=await proxy(server,'/api/update/apply','POST',{target:job.target,request_id:d.id},env);
        if(!r.ok)await set('failed');
        return;
      }
      if(status.job?.id!==d.id){await set('unknown');return;}
      if(['failed','rolled_back'].includes(status.job.stage)){await set(status.job.stage);return;}
      if(['running','queued'].includes(status.job.stage)||status.in_progress)return;
      if(!verified(status,d,job.target)){await set('failed');return;}
      const health=await get('/api/health');
      if(classify(200,health)!=='healthy'||status.runtime_version!==version||health.version!==version){await set('failed');return;}
      if(d.instance!==status.instance_id){d.instance=status.instance_id;d.samples=0;d.first=now;}
      d.samples++;
      await set(d.samples>=3&&now-d.first>=30000?'verified':'verifying');
    }catch{if(t.stage==='queued')await set('failed');else if(t.stage==='verifying'){d.samples=0;d.first=now;await set('verifying');}}
  });
  const after=await rows();
  if(after.some(failed))await db.prepare(`UPDATE job_targets SET stage='skipped' WHERE job_id=? AND stage='queued'`).bind(job.id).run();
  const stage=after.some(active)?'running':after.some(failed)?'failed':after.some(t=>t.stage==='queued')?'running':after.some(t=>t.stage==='cancelled')?'cancelled':'succeeded';
  await db.prepare('UPDATE jobs SET stage=?,lease=0,updated_at=? WHERE id=?').bind(stage,Date.now(),job.id).run();
}

export async function history(env:Env){
 const db=database(env);if(!db)return json({results:[]});
 const {results}=await db.prepare('SELECT id,kind,target,created_at,stage FROM jobs ORDER BY created_at DESC LIMIT 30').all();
 return json({results});
}
export async function fingerprint(env:Env,payload:unknown){
 if(!env.FLEET_ENC_KEY)throw Error('key_required');
 const enc=new TextEncoder();
 const key=await crypto.subtle.importKey('raw',enc.encode(env.FLEET_ENC_KEY),{name:'HMAC',hash:'SHA-256'},false,['sign']);
 const sig=await crypto.subtle.sign('HMAC',key,enc.encode(JSON.stringify(payload)));
 return [...new Uint8Array(sig)].map(b=>b.toString(16).padStart(2,'0')).join('');
}
export async function enqueueCopy(env:Env,ids:string[],ref:CopyRef,requestId:unknown){
 const db=database(env);
 if(!db||env.REGISTRY!=='d1'||typeof requestId!=='string'||!/^([a-f0-9]{32})$/.test(requestId))return json({error:'Use D1 and a request ID for large copies, or select up to three servers.'},409);
 const prev=await db.prepare('SELECT id FROM jobs WHERE request_key=?').bind(requestId).first();if(prev)return json(prev,202);
 const id=uid(),now=Date.now();
 await db.batch([db.prepare(`INSERT INTO jobs(id,kind,request_key,created_at,updated_at,stage,target,options) VALUES(?,'copy',?,?,?,'queued',?,?)`).bind(id,requestId,now,now,ref.server,JSON.stringify(ref)),...ids.map((s,i)=>db.prepare(`INSERT INTO job_targets VALUES(?,?,?,'queued','{}')`).bind(id,s,i))]);
 return json({id,stage:'queued'},202);
}
export type CopyRef={server:string;components:string[];credential_ids:string[];restart:boolean;fingerprint:string;request_id?:string};
type CopyTask=(ref:CopyRef)=>Promise<((id:string)=>Promise<string>)|null>;
async function advanceCopy(db:D1Database,job:{id:string;options:string},copy:CopyTask){
 const q=(sql:string,...args:any[])=>db.prepare(sql).bind(...args);
 // Lost acknowledgement after a write: stop instead of repeating the write.
 await q("UPDATE job_targets SET stage='unknown' WHERE job_id=? AND stage='requested'",job.id).run();
 const rows=async()=> (await q('SELECT server_id,stage FROM job_targets WHERE job_id=? ORDER BY ordinal',job.id).all<{server_id:string;stage:string}>()).results;
 const targets=await rows();
 const next=targets.filter(t=>t.stage==='queued').slice(0,3);
 if(next.length){
  const task=targets.some(t=>t.stage==='unknown')?null:await copy(JSON.parse(job.options));
  if(!task)await q("UPDATE job_targets SET stage='review_required' WHERE job_id=? AND stage='queued'",job.id).run();
  else await batch(next,async t=>{
    const result=await q("UPDATE job_targets SET stage='requested' WHERE job_id=? AND server_id=? AND stage='queued'",job.id,t.server_id).run();
    if(!result.meta.changes)return;
    const stage=await task(t.server_id).catch(()=>'unknown');
    await q('UPDATE job_targets SET stage=? WHERE job_id=? AND server_id=?',stage,job.id,t.server_id).run();
  });
 }
 const states=(await rows()).map(t=>t.stage);
 const hardFailure=states.some(s=>!['applied','partial','cancelled'].includes(s));
 const stage=states.includes('queued')?'running':states.includes('unknown')?'unknown':states.every(s=>s==='applied')?'succeeded':states.every(s=>s==='cancelled')?'cancelled':!hardFailure&&states.some(s=>s==='applied'||s==='partial')?'partial':'failed';
 await q('UPDATE jobs SET stage=?,lease=0,updated_at=? WHERE id=?',stage,Date.now(),job.id).run();
}
