import type {Env, StoredServer} from './index';
import {protectSecret,revealSecret} from './auth';

export class RegistryError extends Error {}
export function database(env?:Env) {
  if (env?.REGISTRY !== 'd1' && env?.REGISTRY !== 'rotate') return;
  if (!env.DB) throw new RegistryError('registry_error');
  return env.DB;
}
export async function readServers(kv:KVNamespace,env?:Env):Promise<StoredServer[]> {
  try {
    const db=database(env);
    if (db) {
      if (!await db.prepare('SELECT id FROM registry_state').first()) throw Error();
      const {results}=await db.prepare(`SELECT s.id,metadata,revision,ciphertext,last_accessed_at FROM servers s
        LEFT JOIN activity a ON a.server_id=s.id LEFT JOIN server_credentials c ON c.server_id=s.id ORDER BY s.rowid`).all<any>();
      return results.map(r=>({...JSON.parse(r.metadata),id:r.id,revision:r.revision,...JSON.parse(r.ciphertext),lastAccessedAt:r.last_accessed_at}));
    }
    const raw=await kv.get('servers');
    if(raw===null){if(env?.REGISTRY==='freeze')throw Error();return [];}
    const {servers}=JSON.parse(raw);
    if(!Array.isArray(servers)||servers.some(s=>!s.id||typeof s.password!=='string'||!s.url))throw Error();
    return servers;
  } catch {throw new RegistryError('registry_error');}
}
export async function unlock(server:StoredServer,env?:Env) {
  const open=async (v:string)=>{
    if(!v.startsWith('enc:'))return v;
    if(!env?.FLEET_ENC_KEY)throw new RegistryError('credential_error');
    try{return await revealSecret(v,env);} catch {
      if(env.PREVIOUS_ENC_KEY)try{return await revealSecret(v,{...env,FLEET_ENC_KEY:env.PREVIOUS_ENC_KEY});}catch{}
      throw new RegistryError('credential_error');
    }
  };
  return {...server,password:await open(server.password),credential:await open(server.credential||'')};
}
async function seal(s:StoredServer,env:Env) {
  if(!env.FLEET_ENC_KEY)throw new RegistryError('encryption_key_required');
  try{return {password:s.password?await protectSecret(s.password,env):'',credential:s.credential?await protectSecret(s.credential,env):''};}
  catch{throw new RegistryError('credential_error');}
}
function metadata(s:StoredServer){
  const {password,credential,revision,lastAccessedAt,...rest}=s;
  return JSON.stringify(rest);
}
export async function saveServer(env:Env,servers:StoredServer[],id:string,kind:'create'|'auth'|'metadata'|'delete'|'touch'){
  if(env.REGISTRY==='rotate'||env.REGISTRY==='freeze')throw new RegistryError('registry_frozen');
  const db=database(env),s=servers.find(x=>x.id===id);
  if(!s)throw new RegistryError('unknown_server');
  const secrets=kind==='create'||kind==='auth'?await seal(s,env):null;
  if(!db){
    if(secrets)Object.assign(s,secrets);
    await env.KV.put('servers',JSON.stringify({servers:servers.filter(x=>kind!=='delete'||x.id!==id)}));return;
  }
  const q=(sql:string,...args:any[])=>db.prepare(sql).bind(...args);
  const activity=q(`INSERT INTO activity VALUES(?,?) ON CONFLICT(server_id) DO UPDATE SET last_accessed_at=max(last_accessed_at,excluded.last_accessed_at)`,id,s.lastAccessedAt||s.addedAt);
  if(kind==='touch'){await activity.run();return;}
  const statements=[kind==='delete'?q('DELETE FROM servers WHERE id=? AND revision=?',id,s.revision):kind==='create'?
    q('INSERT INTO servers(id,metadata) VALUES(?,?)',id,metadata(s)):
    q('UPDATE servers SET metadata=?,revision=revision+1 WHERE id=? AND revision=?',metadata(s),id,s.revision)];
  if(secrets)statements.push(q(`INSERT OR REPLACE INTO server_credentials SELECT id,?,? FROM servers WHERE id=? AND changes()=1`,JSON.stringify(secrets),env.KEY_VERSION||'1',id));
  if(kind==='create')statements.push(activity);
  const [result]=await db.batch(statements);
  if(!result.meta.changes)throw new RegistryError('revision_conflict');
}
// Operator-only migration, called during a write freeze. No HTTP handler.
export async function migrateRegistry(env:Env,dryRun=true){
  if(!env.DB||env.REGISTRY!=='freeze')throw new RegistryError('freeze_required');
  const db=env.DB, servers=await readServers(env.KV,env);
  const queries=[];
  for(const s of servers){
    const plain=await unlock(s,env);
    const encrypted=await seal(plain,env);
    for(const field of ['credential','password'] as const){
      const value=s[field];
      if(value?.startsWith('enc:'))encrypted[field]=value;
    }
    const check=await unlock({...s,...encrypted},{...env,PREVIOUS_ENC_KEY:undefined});
    if(check.password!==plain.password||check.credential!==plain.credential)throw Error('verification_failed');
    queries.push(db.prepare('INSERT INTO servers(id,metadata) VALUES(?,?)').bind(s.id,metadata(s)),
      db.prepare('INSERT INTO server_credentials VALUES(?,?,?)').bind(s.id,JSON.stringify(encrypted),env.KEY_VERSION||'1'),
      db.prepare('INSERT INTO activity VALUES(?,?)').bind(s.id,s.lastAccessedAt||s.addedAt));
  }
  if(!dryRun){
    if(!await db.prepare('SELECT id FROM registry_state').first())await db.batch([...queries,db.prepare('INSERT INTO registry_state VALUES(1,?)').bind(Date.now())]);
    const rows=await readServers(env.KV,{...env,REGISTRY:'d1'});
    if(rows.length!==servers.length)throw Error('count_mismatch');
    for(const row of rows){
      const original=servers.find(s=>s.id===row.id);
      if(!original||metadata(original)!==metadata(row))throw Error('metadata_mismatch');
      const a=await unlock(original,env),b=await unlock(row,env);
      if(a.password!==b.password||a.credential!==b.credential)throw Error('credential_mismatch');
    }
  }
  return {count:servers.length,dryRun};
}

// Run only from the operator-configured scheduled handler, with writes frozen.
export async function rotateRegistry(env:Env,dryRun=true){
 if(!env.DB||env.REGISTRY!=='rotate'||!env.KEY_VERSION||!env.PREVIOUS_ENC_KEY)throw new RegistryError('freeze_required');
 const servers=await readServers(env.KV,env);
 const statements=[];
 for(const row of servers){
   const plain=await unlock(row,env),cipher=await seal(plain,env);
   const check=await unlock({...row,...cipher},{...env,PREVIOUS_ENC_KEY:undefined});
   if(plain.password!==check.password||plain.credential!==check.credential)throw new RegistryError('verification_failed');
   statements.push(env.DB.prepare('UPDATE server_credentials SET ciphertext=?,key_version=? WHERE server_id=? AND key_version<>?').bind(JSON.stringify(cipher),env.KEY_VERSION,row.id,env.KEY_VERSION));
 }
 if(!dryRun&&statements.length){
   await env.DB.batch(statements);
   for(const row of await readServers(env.KV,env))await unlock(row,{...env,PREVIOUS_ENC_KEY:undefined});
 }
 return {count:servers.length,dryRun};
}

async function verifyExportedRegistry(env:Env,expected:StoredServer[]){
  const actual=await readServers(env.KV,env);
  if(actual.length!==expected.length)throw new RegistryError('verification_failed');
  const original=new Map(expected.map(s=>[s.id,s]));
  if(actual.some(s=>!original.has(s.id)))throw new RegistryError('verification_failed');
  for(const row of actual){
    const source=original.get(row.id)!;
    if(metadata(source)!==metadata(row)||(source.lastAccessedAt||0)!==(row.lastAccessedAt||0))throw new RegistryError('verification_failed');
    const a=await unlock(source,env),b=await unlock(row,env);
    if(a.password!==b.password||a.credential!==b.credential)throw new RegistryError('verification_failed');
  }
}

// Explicit operator rollback: copy current D1 records, including writes made
// after migration, back to KV while all writes are frozen.
export async function exportRegistryToKv(env:Env,dryRun=true){
 if(!env.DB||env.REGISTRY!=='freeze')throw new RegistryError('freeze_required');
 const servers=await readServers(env.KV,{...env,REGISTRY:'d1'});
 for(const row of servers)await unlock(row,env);
 const before=await env.KV.get('servers');
 if(before&&!env.FLEET_ENC_KEY)throw new RegistryError('encryption_key_required');
 if(dryRun)return {count:servers.length,dryRun:true};
 let backupKey='';
 if(before){
   const protectedBackup=await protectSecret(before,env);
   if(await revealSecret(protectedBackup,env)!==before)throw new RegistryError('backup_verification_failed');
   backupKey=`registry_backup:${Date.now()}`;
   await env.KV.put(backupKey,protectedBackup,{expirationTtl:30*86400});
 }
 try{
   await env.KV.put('servers',JSON.stringify({servers}));
   await verifyExportedRegistry(env,servers);
 }catch(error){
   try{
     if(before===null)await env.KV.delete('servers');
     else await env.KV.put('servers',before);
   }catch{throw new RegistryError('export_restore_failed');}
   throw error;
 }
 return {count:servers.length,dryRun:false,backup:backupKey};
}

export type RegistryOperationName='verify'|'apply'|'export-verify'|'export-apply';

export async function executeRegistryOperation(env:Env){
  const name=env.REGISTRY_OPERATION;
  let run:(dryRun:boolean)=>Promise<Record<string,unknown>>;
  if(env.REGISTRY==='freeze'&&(name==='verify'||name==='apply'))run=dry=>migrateRegistry(env,dry);
  else if(env.REGISTRY==='freeze'&&(name==='export-verify'||name==='export-apply'))run=dry=>exportRegistryToKv(env,dry);
  else if(env.REGISTRY==='rotate'&&(name==='verify'||name==='apply'))run=dry=>rotateRegistry(env,dry);
  else throw new RegistryError('invalid_operation');
  const dryRun=!name.endsWith('apply');
  const operationId=(env.REGISTRY_OPERATION_ID||'').trim();
  if(!dryRun&&!/^[A-Za-z0-9._:-]{1,128}$/.test(operationId))throw new RegistryError('operation_id_required');
  const marker=operationId?`registry_op:${name}:${operationId}`:'';
  if(marker){
    const previous=await env.KV.get(marker);
    if(previous)return {operation:name,skipped:true,previous:JSON.parse(previous)};
  }
  const result=await run(dryRun);
  if(marker)await env.KV.put(marker,JSON.stringify({at:Date.now(),result}),{expirationTtl:30*86400});
  return {operation:name,...result};
}
