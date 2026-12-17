import {notifyFleet,type FleetNotifyConfig,type Outcomes} from './notify';
export function classify(status:number,body?:any):string{
  if(status===401)return 'auth_required';
  if(status===403)return 'permission_denied';
  if(status===429)return 'rate_limited';
  if(!status||status>=500)return 'offline';
  if(status!==200||!Array.isArray(body?.checks)||!['ok','warning','critical'].includes(body.status))return 'unknown';
  if(body.checks.some((c:any)=>!['ok','info','critical','warning'].includes(c?.status)))return 'unknown';
  if(body.status==='critical'||body.checks.some((c:any)=>c?.status==='critical'))return 'degraded';
  if(body.status==='warning'||body.checks.some((c:any)=>c?.status==='warning'))return 'warning';
  return body.checks.length?'healthy':'unknown';
}
interface State{status?:string;observed?:string;count?:number;lastSample?:number;notified?:boolean;delivery?:Outcomes;lastDelivery?:Outcomes;
  event?:{severity:'info'|'warning'|'critical';title:string;message:string;pending:Outcomes}}
function levelEnabled(config:FleetNotifyConfig,severity:string){return config.enabled&&['info','warning','critical'].indexOf(severity)>=['info','warning','critical'].indexOf(config.min_severity)}
export async function transition(kv:KVNamespace,key:string,historyKey:string,config:FleetNotifyConfig,name:string,observed:string,health:any){
  const state:State=JSON.parse(await kv.get(key)||'{}');
  const now=Date.now(),limit=Math.max(1,config.fail_threshold||2);
  const count=observed==='healthy'?0:Math.min(limit,state.observed===observed?(state.count||0)+1:1);
  const status=observed==='healthy'||count===limit?observed:state.status;
  const changed=status!==state.status;
  const sample=!state.lastSample||now-state.lastSample>=3600000;
  const pending=state.event;
  const channelFailed=(channel:'webhook'|'telegram')=>channel==='webhook'?config.channels.webhook.enabled&&Boolean(config.channels.webhook.url):config.channels.telegram.enabled&&Boolean(config.channels.telegram.bot_token&&config.channels.telegram.chat_id);
  const retry=pending&&levelEnabled(config,pending.severity)&&(['webhook','telegram'] as const).some(c=>channelFailed(c)&&pending.pending[c]&&!pending.pending[c].ok);
  const observedChanged=state.count!==count||state.observed!==observed;
  if(!changed&&!sample&&!retry&&!observedChanged)return;
  let wrote=false;
  const attempt=async(event:NonNullable<State['event']>,prior:Outcomes)=>{
    const result=await notifyFleet(config,event.severity,event.title,event.message,prior);
    state.lastDelivery=result;
    if(Object.keys(result).length){state.event={...event,pending:result};wrote=true;}
    if(Object.keys(result).length&&Object.values(result).every(r=>r.ok))delete state.event;
    return result;
  };
  if(changed){
    delete state.event;
    const recovered=status==='healthy';
    const severity=recovered?'info':status==='warning'?'warning':'critical';
    const title=`${name}: ${status}`,message=`Fleet check: ${status}`;
    if(recovered){
      if(state.notified&&config.events.recovered&&levelEnabled(config,severity)){
        const prior:Outcomes={};
        for(const channel of ['webhook','telegram'] as const){
          if(state.delivery?.[channel]?.ok)prior[channel]={ok:false,at:now,reason:'pending'};
        }
        if(Object.keys(prior).length)await attempt({severity,title,message,pending:{}},prior);
      }
      state.delivery=undefined;
      state.notified=false;
    }else if(config.events.down&&levelEnabled(config,severity)){
      const result=await attempt({severity,title,message,pending:{}},{});
      state.delivery=result;
      state.notified=Object.values(result).some(r=>r.ok);
    }
  }else if(retry&&pending){
    // Only channels not yet delivered are passed as failed prior; successful
    // channels are skipped by notifyFleet and never receive a duplicate.
    const result=await attempt(pending,{...pending.pending});
    if(status&&status!=='healthy'){state.delivery=result;state.notified=Object.values(result).some(r=>r.ok);}
  }
  if(sample||changed){
    const history=JSON.parse(await kv.get(historyKey)||'[]');
    history.push({t:now,status:observed,availability:['offline','auth_required','permission_denied','rate_limited','credential_error','registry_error'].includes(observed)?'unavailable':observed==='unknown'?'unknown':'reachable',uptime_seconds:health?.uptime_seconds??null,workers_running:health?.workers_running??null,disk:health?.disk?.percent??null,cert_days:health?.certificate?.days_left??null});
    await kv.put(historyKey,JSON.stringify(history.slice(-168)));
    state.lastSample=now;wrote=true;
  }
  if(changed||retry||sample||wrote||observedChanged)await kv.put(key,JSON.stringify({...state,observed,status,count,lastCheck:now}));
}
