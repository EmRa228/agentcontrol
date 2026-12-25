import type {Env,StoredServer} from './index';
import {database,readServers} from './registry';
import {json} from './http';
import {classify, rolloutEligibility, rolloutRegression} from './health';
import {batch} from './batch';
import {versionIsAtLeast} from './version';

type Proxy=(s:StoredServer,path:string,method:string,body:unknown,env:Env)=>Promise<Response>;
const runtime='/api/update/status?runtime=1';
const uid=()=>crypto.randomUUID().replaceAll('-','');
const REQUEST_ID=/^[a-f0-9]{32}$/;
const SAFE_CODE=/^[a-z0-9_]{1,40}$/;
const ACTIVE_STAGES=new Set(['queued','running','requested','verifying']);
const SUCCESS_STAGES=new Set(['verified','applied','already_current']);
const FAILED_STAGES=new Set(['failed','rolled_back','unknown','skipped','partial','review_required']);

function safeCode(value: unknown, fallback = 'failed') {
  return typeof value === 'string' && SAFE_CODE.test(value) ? value : fallback;
}
function parseDetail(raw: unknown): Record<string, any> {
  try {
    const value = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch { return {}; }
}
export function verified(s:any,d:any,target:string){
  return s.protocol===2 && s.job?.id===d.id && s.job.target===target && s.job.stage==='succeeded' && !s.in_progress && s.runtime_sha===target && !!s.instance_id && s.instance_id!==d.before;
}

async function resolveRelease(targetHint?: unknown): Promise<{ ok: true; sha: string; version: string } | { ok: false; status: number; error: string; code: string }> {
  let sha = '';
  // GitHub's REST API is rate-limited per shared Cloudflare egress IP. The
  // unauthenticated smart-HTTP ref advertisement is not subject to the same
  // 60/hour bucket and still gives the immutable commit for main.
  try {
    const response = await fetch('https://api.github.com/repos/EmRa228/agentcontrol/commits/main', {
      headers: {'User-Agent':'AgentControl-Fleet'}, signal: AbortSignal.timeout(8000),
    });
    const body = await response.json().catch(() => ({})) as { sha?: unknown };
    sha = typeof body?.sha === 'string' ? body.sha : '';
  } catch { sha = ''; }
  if (!/^[a-f0-9]{40}$/.test(sha)) {
    try {
      const refs = await fetch('https://github.com/EmRa228/agentcontrol.git/info/refs?service=git-upload-pack', {
        headers: {'User-Agent':'git/2.43.0', Accept:'*/*'}, signal: AbortSignal.timeout(10000),
      });
      const text = await refs.text();
      const match = text.match(/\b([a-f0-9]{40}) refs\/heads\/main(?:\0|\r?\n|$)/);
      if (refs.ok && match) sha = match[1];
    } catch { sha = ''; }
  }
  if (!/^[a-f0-9]{40}$/.test(sha)) return {ok:false, status:503, error:'Release unavailable', code:'release_unavailable'};
  if (targetHint !== undefined && (typeof targetHint !== 'string' || !/^[a-f0-9]{40}$/.test(targetHint) || targetHint !== sha)) {
    return {ok:false, status:409, error:'Release changed', code:'release_changed'};
  }
  const candidates = [
    `https://raw.githubusercontent.com/EmRa228/agentcontrol/${sha}/version.json`,
    `https://cdn.jsdelivr.net/gh/EmRa228/agentcontrol@${sha}/version.json`,
  ];
  for (const url of candidates) {
    try {
      const versionResponse = await fetch(url, {headers:{'User-Agent':'AgentControl-Fleet'}, signal: AbortSignal.timeout(8000)});
      const versionBody = await versionResponse.json().catch(() => ({})) as { version?: unknown };
      const version = typeof versionBody?.version === 'string' ? versionBody.version : '';
      if (versionResponse.ok && /^\d+\.\d+\.\d+$/.test(version)) return {ok:true, sha, version};
    } catch { /* try next immutable metadata source */ }
  }
  return {ok:false, status:503, error:'Release metadata unavailable', code:'release_unavailable'};
}

export async function enqueueOpencode(env:Env,body:any){
  const db=database(env);
  if(!db||env.REGISTRY!=='d1'||!env.DB)return json({error:'D1 registry required for orchestrated OpenCode updates',code:'d1_missing'},409);
  if(!body||typeof body!=='object'||Array.isArray(body))return json({error:'Invalid request'},400);
  if(typeof body.request_id!=='string'||!REQUEST_ID.test(body.request_id))return json({error:'Request ID required'},400);
  if(typeof body.version!=='string'||!/^[0-9]+\.[0-9]+\.[0-9]+$/.test(body.version))return json({error:'Verified version required'},400);
  if(!Array.isArray(body.servers)||!body.servers.length||body.servers.length>200||body.servers.some((x:unknown)=>typeof x!=='string'||!x)||new Set(body.servers).size!==body.servers.length)return json({error:'Unique explicit targets required'},400);
  if(typeof body.canary!=='string'||!body.servers.includes(body.canary))return json({error:'Canary must be one of the selected targets'},400);
  const due=Number(body.due_at ?? Math.floor(Date.now()/1000));
  if(!Number.isFinite(due)||due<Math.floor(Date.now()/1000)-30||due>Math.floor(Date.now()/1000)+35*86400)return json({error:'Invalid schedule time'},400);
  const prev=await db.prepare('SELECT id,stage,target FROM jobs WHERE request_key=?').bind(body.request_id).first<any>();
  if(prev)return json(prev);
  const active=await db.prepare("SELECT id FROM jobs WHERE kind='opencode' AND stage IN ('queued','running') LIMIT 1").first<any>();
  if(active)return json({error:'An OpenCode update plan is already active',code:'plan_active'},409);
  const all=await readServers(env.KV,env);
  if(body.servers.some((id:string)=>!all.some(s=>s.id===id&&!s.paused)))return json({error:'Unknown or paused target'},400);
  const ordered=[body.canary,...body.servers.filter((id:string)=>id!==body.canary)];
  const force=body.force===true;
  const id=uid(),now=Date.now();
  await db.batch([
    db.prepare(`INSERT INTO jobs(id,kind,request_key,created_at,updated_at,stage,target,options) VALUES(?,'opencode',?,?,?,'queued',?,?)`).bind(id,body.request_id,now,now,body.version,JSON.stringify({version:body.version,due_at:due,deadline:due+3*3600,canary:body.canary,...(force?{force:true}:{})})),
    ...ordered.map((serverId:string,i:number)=>db.prepare(`INSERT INTO job_targets(job_id,server_id,ordinal,stage,detail) VALUES(?,?,?,'queued','{}')`).bind(id,serverId,i)),
  ]);
  return json({id,stage:'queued',version:body.version,due_at:due,canary:body.canary,force},202);
}

export async function opencodePlans(env:Env){
  const db=database(env);
  if(!db||env.REGISTRY!=='d1')return json({plans:[],d1:false});
  const {results}=await db.prepare("SELECT id,stage,target,created_at,updated_at,options FROM jobs WHERE kind='opencode' ORDER BY created_at DESC LIMIT 10").all<any>();
  const plans=[];
  for(const job of results||[]){const o=parseDetail(job.options);plans.push({id:job.id,stage:job.stage,version:job.target,due_at:o.due_at,deadline:o.deadline,canary:o.canary,created_at:job.created_at,updated_at:job.updated_at});}
  return json({plans,d1:true});
}

export async function enqueue(env:Env,body:any){
  const db=database(env);
  if(!db||env.REGISTRY!=='d1'||!env.DB)return json({error:'D1 migration required for verified rollouts',code:'d1_missing'},409);
  if(!body||typeof body!=='object'||Array.isArray(body))return json({error:'Invalid request'},400);
  if(typeof body.request_id!=='string'||!REQUEST_ID.test(body.request_id))return json({error:'Request ID required',code:'request_id_required'},400);
  if(body.retry!==undefined && (typeof body.retry!=='string'||!REQUEST_ID.test(body.retry)))return json({error:'Invalid retry job'},400);
  if(body.servers!==undefined){
    if(!Array.isArray(body.servers)||!body.servers.length||body.servers.length>200||body.servers.some((id:unknown)=>typeof id!=='string'||!id))return json({error:'Explicit target selection required'},400);
    if(new Set(body.servers).size!==body.servers.length)return json({error:'Duplicate targets'},400);
  }
  if(body.canary!==undefined&&typeof body.canary!=='string')return json({error:'Invalid canary'},400);
  if(body.target!==undefined&&(typeof body.target!=='string'||!/^[a-f0-9]{40}$/.test(body.target)))return json({error:'Invalid release target'},400);
  const previous=await db.prepare('SELECT id,stage,target FROM jobs WHERE request_key=?').bind(body.request_id).first<any>();
  if(previous)return json(previous);
  const active=await db.prepare("SELECT id FROM jobs WHERE kind='rollout' AND stage IN ('queued','running') LIMIT 1").first<any>();
  if(active)return json({error:'A rollout is already running',code:'rollout_active'},409);
  const release=await resolveRelease(body.target);
  if(!release.ok)return json({error:release.error,code:release.code},release.status);
  let allServers=await readServers(env.KV,env);
  let servers=allServers.filter(s=>!s.paused);
  const retryId=typeof body.retry==='string'?body.retry:'';
  let retryable: string[] = [];
  if(retryId){
    const previousJob=await db.prepare("SELECT id,target,kind FROM jobs WHERE id=?").bind(retryId).first<any>();
    if(!previousJob||previousJob.kind!=='rollout'||previousJob.target!==release.sha)return json({error:'Retry job is unavailable for this release',code:'retry_invalid'},400);
    const failedRows=await db.prepare("SELECT server_id FROM job_targets WHERE job_id=? AND stage IN ('failed','rolled_back')").bind(retryId).all<{server_id:string}>();
    retryable=[...new Set((failedRows.results||[]).map(row=>row.server_id))];
    if(!retryable.length)return json({error:'No confirmed failed or rolled-back targets to retry',code:'retry_empty'},400);
    if(body.servers!==undefined){
      const requested=body.servers as string[];
      if(requested.some(id=>!retryable.includes(id)))return json({error:'Only confirmed failed or rolled-back targets can be retried',code:'retry_not_allowed'},400);
      servers=servers.filter(s=>requested.includes(s.id));
    }else{
      servers=servers.filter(s=>retryable.includes(s.id));
    }
  } else if(body.servers!==undefined){
    const selected=new Set(body.servers as string[]);
    const unknown=[...selected].filter(id=>!allServers.some(s=>s.id===id));
    if(unknown.length)return json({error:'Unknown target selected'},400);
    servers=servers.filter(s=>selected.has(s.id));
    if(!servers.length)return json({error:'No eligible servers selected',code:'no_eligible_servers'},400);
    if(body.servers.some((id:string)=>!servers.some(s=>s.id===id)))return json({error:'Selected target is paused or ineligible',code:'target_ineligible'},400);
  }
  if(body.canary!==undefined&&!servers.some(s=>s.id===body.canary))return json({error:'Invalid canary'},400);
  if(!servers.length)return json({error:'No active servers'},400);
  if(body.canary)servers.sort((a,b)=>Number(b.id===body.canary)-Number(a.id===body.canary));
  const id=uid(),now=Date.now();
  try{
    await db.batch([
      db.prepare(`INSERT INTO jobs(id,kind,request_key,created_at,updated_at,stage,target,options) VALUES(?,'rollout',?,?,?,'queued',?,?)`).bind(id,body.request_id,now,now,release.sha,JSON.stringify({version:release.version,retry:retryId||undefined})),
      ...servers.map((s,i)=>db.prepare(`INSERT INTO job_targets(job_id,server_id,ordinal,stage,detail) VALUES(?,?,?,'queued','{}')`).bind(id,s.id,i)),
    ]);
  }catch(error){
    const message=String(error);
    if(/unique|constraint/i.test(message)){
      const replay=await db.prepare('SELECT id,stage,target FROM jobs WHERE request_key=?').bind(body.request_id).first<any>();
      if(replay)return json(replay);
      return json({error:'A rollout is already running',code:'rollout_active'},409);
    }
    throw error;
  }
  return json({id,stage:'queued',target:release.sha,version:release.version},202);
}

export async function rolloutReadiness(env:Env,proxy:Proxy){
  const blockers:string[]=[];
  const advisories:string[]=[];
  let migrations='missing';
  if(env.REGISTRY!=='d1')blockers.push('registry_not_d1');
  if(!env.DB)blockers.push('d1_missing');
  else{
    try{
      const {results}=await env.DB.prepare("SELECT name FROM sqlite_master WHERE type='table'").all<{name:string}>();
      const names=new Set((results||[]).map(r=>r.name));
      const required=['servers','server_credentials','activity','registry_state','jobs','job_targets'];
      migrations=required.every(name=>names.has(name))?'ready':'missing';
      if(!names.has('jobs')||!names.has('job_targets'))blockers.push('migrations_missing');
      else if(!names.has('registry_state'))blockers.push('registry_not_initialized');
    }catch{blockers.push('migrations_missing');}
  }
  const releaseResult=await resolveRelease(undefined);
  const release=releaseResult.ok?{sha:releaseResult.sha,version:releaseResult.version}:null;
  if(!release)blockers.push('release_unavailable');
  let servers:StoredServer[]=[];
  try{servers=await readServers(env.KV,env);}catch{blockers.push('registry_error');}
  const out=[];
  for(const server of servers){
    const reasons:string[]=[];
    if(server.paused){reasons.push('paused');}
    let statusOk=false,runtimeSha='',runtimeVersion='',protocol:number|null=null,isolated=false,inProgress=false;
    if(!server.paused){
      try{
        const statusRes=await proxy(server,runtime,'GET',undefined,env);
        if(!statusRes.ok)reasons.push(statusRes.status===401?'auth_required':'unreachable');
        else{
          const status=await statusRes.json().catch(()=>null) as any;
          if(!status||typeof status!=='object')reasons.push('invalid_response');
          else{
            statusOk=true;protocol=typeof status.protocol==='number'?status.protocol:null;isolated=status.isolated===true;
            runtimeSha=typeof status.runtime_sha==='string'?status.runtime_sha:'';
            runtimeVersion=typeof status.runtime_version==='string'?status.runtime_version:'';
            inProgress=status.in_progress===true||['queued','running'].includes(String(status.job?.stage||''));
            const supportsBootstrap=protocol===2&&!!runtimeVersion&&versionIsAtLeast(runtimeVersion,'1.19.3');
            if(protocol!==2)reasons.push('protocol_unsupported');
            // Explicit owner-approved panel rollouts may bootstrap isolated units once.
            if(!isolated&&!supportsBootstrap)reasons.push('isolation_unavailable');
            if(!runtimeSha)reasons.push('runtime_sha_missing');
            if(!status.instance_id)reasons.push('instance_missing');
            if(inProgress)reasons.push('busy');
            if(release&&runtimeSha===release.sha)reasons.push('already_current');
          }
        }
      }catch{reasons.push('unreachable');}
      if(statusOk&&release){
        try{
          const healthRes=await proxy(server,'/api/health','GET',undefined,env);
          const health=await healthRes.json().catch(()=>null);
          if(!healthRes.ok||!health)reasons.push('health_unavailable');
          else{
            const eligibility=rolloutEligibility({online:true,condition:classify(healthRes.status,health),health,checked_at:Date.now()});
            reasons.push(...eligibility.blockers.map(code=>`health_${code}`));
            advisories.push(...eligibility.advisories.map(code=>`${server.id}:${code}`));
          }
        }catch{reasons.push('health_unavailable');}
        if(runtimeVersion&&release.version&&runtimeVersion!==release.version&&runtimeSha===release.sha)reasons.push('version_mismatch');
      }
    }
    const unique=[...new Set(reasons)];
    out.push({
      id:server.id,name:server.name,paused:Boolean(server.paused),
      protocol,isolated,busy:inProgress,runtimeSha,runtimeVersion,
      eligible:!server.paused&&unique.length===0,
      reasons:unique,
    });
  }
  const eligible=out.filter(s=>s.eligible).map(s=>s.id);
  return {
    ok:blockers.length===0&&!!release&&eligible.length>0,
    blockers:[...new Set(blockers)],
    advisories:[...new Set(advisories)],
    storage:{registry:env.REGISTRY||'kv',d1:Boolean(env.DB),migrations},
    cron:{schedule:'* * * * *',configured:true},
    release,
    eligible,
    servers:out,
  };
}

export async function jobStatus(env:Env,id:string,cancel=false){
  const db=database(env);if(!db)return json({error:'No job storage'},409);
  const job=await db.prepare('SELECT id,kind,target,created_at,updated_at,stage FROM jobs WHERE id=?').bind(id).first<any>();
  if(!job)return json({error:'Unknown job'},404);
  if(cancel)await db.prepare(`UPDATE job_targets SET stage='cancelled' WHERE job_id=? AND stage='queued'`).bind(id).run();
  const {results}=await db.prepare('SELECT server_id,stage,ordinal,detail FROM job_targets WHERE job_id=? ORDER BY ordinal').bind(id).all<any>();
  const safe=(results||[]).map((row:any)=>{
    const detail=parseDetail(row.detail);
    return {
      server_id:row.server_id,stage:row.stage,ordinal:row.ordinal,
      ...(detail.reason?{reason:safeCode(detail.reason,'unknown')}:{}),
      ...(detail.step?{step:safeCode(detail.step,'check')}:{}),
    };
  });
  const counts={total:safe.length,terminal:safe.filter(t=>!ACTIVE_STAGES.has(t.stage)).length,successes:safe.filter(t=>SUCCESS_STAGES.has(t.stage)).length,failed:safe.filter(t=>FAILED_STAGES.has(t.stage)).length};
  return json({...job,stage:cancel&&job.stage==='queued'?job.stage:job.stage,results:safe,counts});
}

export async function advance(env:Env,proxy:Proxy,copy?:CopyTask){
  const db=database(env);if(!db)return;
  const now=Date.now();
  const job=await db.prepare(`UPDATE jobs SET lease=?,stage='running',updated_at=? WHERE id=(SELECT id FROM jobs WHERE stage IN ('queued','running') ORDER BY created_at LIMIT 1) AND lease<? RETURNING id,target,kind,options`).bind(now+240000,now,now).first<{id:string;target:string;kind:string;options:string}>();
  if(!job)return;
  if(job.kind==='copy'){if(copy)await advanceCopy(db,job,copy);return;}
  if(job.kind==='opencode'){await advanceOpencode(env,db,job,proxy);return;}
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
    const d=parseDetail(t.detail);
    const set=async(stage:string,reason?:string,step?:string)=>{
      if(reason)d.reason=safeCode(reason);else if(stage==='failed'||stage==='unknown'||stage==='rolled_back'||stage==='skipped')d.reason=safeCode(d.reason||'failed');
      if(step)d.step=safeCode(step,'check');
      if(failed({stage})===false&&['verifying','verified'].includes(stage)&&!reason)delete d.reason;
      const result=await db.prepare('UPDATE job_targets SET stage=?,detail=? WHERE job_id=? AND server_id=? AND stage=?').bind(stage,JSON.stringify(d),job.id,t.server_id,t.stage).run();
      if(result.meta.changes)t.stage=stage;
      return !!result.meta.changes;
    };
    if(!server){await set('failed','server_missing','registry');return;}
    const get=async(path:string)=>{const r=await proxy(server,path,'GET',undefined,env);if(!r.ok)throw Error('http_'+r.status);return r.json<any>();};
    try{
      if(d.started && now-d.started>1200000){await set('unknown','timeout','verify');return;}
      const status=await get(runtime);
      if(t.stage==='queued'){
        if(status.protocol!==2){await set('failed','protocol_unsupported','preflight');return;}
        // Allow one-time isolation bootstrap from an explicit owner update; the
        // updater backs up config/DB and enables isolated units before restart.
        if(!status.isolated&&status.protocol!==2){await set('failed','isolation_unavailable','preflight');return;}
        if(!status.runtime_sha||!status.instance_id){await set('failed','runtime_missing','preflight');return;}
        if(status.in_progress){await set('failed','busy','preflight');return;}
        if(status.runtime_sha===job.target){await set('already_current','already_current','preflight');return;}
        const health=await get('/api/health');
        const pre=rolloutEligibility({online:true,condition:classify(200,health),health,checked_at:Date.now()});
        if(!pre.allowed){await set('failed',pre.blockers[0]||'health_blocked','health');return;}
        Object.assign(d,{before:status.instance_id,started:now,id:uid(),pre});
        if(!await set('requested'))return;
        const r=await proxy(server,'/api/update/apply','POST',{target:job.target,request_id:d.id},env);
        if(!r.ok)await set('failed','apply_rejected','apply');
        return;
      }
      if(status.job?.id!==d.id){await set('unknown','ambiguous_apply','verify');return;}
      if(['failed','rolled_back'].includes(status.job.stage)){await set(status.job.stage,status.job.stage,status.job.stage);return;}
      if(['running','queued'].includes(status.job.stage)||status.in_progress)return;
      if(!verified(status,d,job.target)){await set('failed','verification_failed','verify');return;}
      const health=await get('/api/health');
      const post=rolloutEligibility({online:true,condition:classify(200,health),health,checked_at:Date.now()});
      if(!post.allowed){await set('failed',post.blockers[0]||'post_health_blocked','health');return;}
      if(status.runtime_version!==version||health.version!==version){await set('failed','version_mismatch','verify');return;}
      const pre=d.pre||{allowed:true,blockers:[],advisories:[]};
      const regression=rolloutRegression(pre,post);
      if(regression.length){await set('failed',regression[0]||'health_regression','health');return;}
      if(d.instance!==status.instance_id){d.instance=status.instance_id;d.samples=0;d.first=now;}
      d.samples++;
      await set(d.samples>=3&&now-d.first>=30000?'verified':'verifying','','verify');
    }catch{
      if(t.stage==='queued')await set('failed','apply_unknown','apply');
      else if(t.stage==='verifying'){d.samples=0;d.first=now;await set('verifying','health_retry','verify');}
    }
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


async function advanceOpencode(env:Env,db:D1Database,job:{id:string;target:string;options:string},proxy:Proxy){
  const now=Date.now(),opts=parseDetail(job.options),version=String(opts.version||job.target);
  const force=opts.force===true;
  const release=async(stage:string)=>{await db.prepare('UPDATE jobs SET stage=?,lease=0,updated_at=? WHERE id=?').bind(stage,Date.now(),job.id).run();};
  if(now < Number(opts.due_at||0)*1000){await release('queued');return;}
  const {results}=await db.prepare('SELECT server_id,ordinal,stage,detail FROM job_targets WHERE job_id=? ORDER BY ordinal').bind(job.id).all<any>();
  const rows=results||[];
  const set=async(row:any,stage:string,detail:Record<string,unknown>)=>{const next=JSON.stringify({...parseDetail(row.detail),...detail});await db.prepare('UPDATE job_targets SET stage=?,detail=? WHERE job_id=? AND server_id=?').bind(stage,next,job.id,row.server_id).run();row.stage=stage;row.detail=next;};
  const failedStates=new Set(['failed','rolled_back','manual_recovery_required','unknown','deferred','already_current']);
  if(rows.some(r=>r.stage==='failed'||r.stage==='rolled_back'||r.stage==='manual_recovery_required'||r.stage==='unknown')){
    await db.prepare("UPDATE job_targets SET stage='skipped' WHERE job_id=? AND stage='queued'").bind(job.id).run();
    await release('failed');return;
  }
  let active=rows.find(r=>['requested','applying'].includes(r.stage));
  if(!active){
    active=rows.find(r=>r.stage==='queued');
    if(!active){await release(rows.length&&rows.every(r=>['verified','already_current'].includes(r.stage))?'succeeded':rows.some(r=>r.stage==='deferred')?'failed':'running');return;}
  }
  const server=(await readServers(env.KV,env)).find(s=>s.id===active.server_id&&!s.paused);
  if(!server){await set(active,'failed',{reason:'server_missing'});await release('failed');return;}
  const getVersions=async()=>{const r=await proxy(server,'/api/opencode/versions?refresh=1','GET',undefined,env);if(!r.ok)throw Error('versions_http');return r.json<any>();};
  try{
    const d=parseDetail(active.detail);const data=await getVersions();const pj=data.job||{};
    if(active.stage==='queued'){
      if(data.installed===version&&data.running===version){await set(active,'already_current',{reason:'current'});await release('running');return;}
      if(data.eligible!==true){await set(active,'failed',{reason:typeof data.reason_code==='string'?data.reason_code:'not_eligible'});await release('failed');return;}
      const res=await proxy(server,'/api/opencode/update','POST',{version,...(force?{force:true}:{})},env);const body=await res.json<any>().catch(()=>({}));
      if(!res.ok||!body||typeof body.id!=='string'){await set(active,'failed',{reason:'prepare_rejected'});await release('failed');return;}
      await set(active,'requested',{panel_job:body.id});
      await release('running');return;
    }
    if(pj.id&&d.panel_job&&pj.id!==d.panel_job){/* wait for the panel job we created or report ambiguity */}
    const pstage=String(pj.stage||'');
    if(['failed','rolled_back','manual_recovery_required'].includes(pstage)){
      if(now>Number(opts.deadline||0)*1000&&['waiting_for_idle','prepared'].includes(pstage)){await set(active,'deferred',{reason:'busy_window_expired'});await db.prepare("UPDATE job_targets SET stage='skipped' WHERE job_id=? AND stage='queued'").bind(job.id).run();await release('failed');return;}
      await set(active,'failed',{reason:typeof pj.error_code==='string'?pj.error_code:pstage});await release('failed');return;
    }
    if(['prepared','waiting_for_idle'].includes(pstage)){
      if(now>Number(opts.deadline||0)*1000){await set(active,'deferred',{reason:'busy_window_expired'});await db.prepare("UPDATE job_targets SET stage='skipped' WHERE job_id=? AND stage='queued'").bind(job.id).run();await release('failed');return;}
      const id=String(pj.id||d.panel_job||'');
      const res=await proxy(server,'/api/opencode/update','POST',{version,id,apply:true,...(force?{force:true}:{})},env);
      if(res.ok)await set(active,'applying',{panel_job:id});
      await release('running');return;
    }
    if(pstage==='succeeded'){
      if(data.running!==version||data.installed!==version){await set(active,'failed',{reason:'version_mismatch'});await release('failed');return;}
      await set(active,'verified',{verified_at:Date.now()});await release('running');return;
    }
    if(now>Number(opts.deadline||0)*1000){await set(active,'deferred',{reason:'busy_window_expired'});await db.prepare("UPDATE job_targets SET stage='skipped' WHERE job_id=? AND stage='queued'").bind(job.id).run();await release('failed');return;}
    await release('running');
  }catch{
    if(active.stage==='queued'){await set(active,'failed',{reason:'unreachable'});await release('failed');}
    else await release('running');
  }
}
