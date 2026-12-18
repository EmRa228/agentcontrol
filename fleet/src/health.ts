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
type Channel='webhook'|'telegram';
const CHANNELS:Channel[]=['webhook','telegram'];
interface Event{severity:'info'|'warning'|'critical';title:string;message:string;kind:'down'|'recovered';recipients:Channel[];incident:number;pending:Outcomes}
interface State{status?:string;observed?:string;count?:number;lastSample?:number;notified?:boolean;delivery?:Outcomes;lastDelivery?:Outcomes;event?:Event}
function levelEnabled(config:FleetNotifyConfig,severity:string){return config.enabled&&['info','warning','critical'].indexOf(severity)>=['info','warning','critical'].indexOf(config.min_severity)}
function channelConfigured(config:FleetNotifyConfig,channel:Channel){return channel==='webhook'?config.channels.webhook.enabled&&Boolean(config.channels.webhook.url):config.channels.telegram.enabled&&Boolean(config.channels.telegram.bot_token&&config.channels.telegram.chat_id)}
function configuredChannels(config:FleetNotifyConfig){return CHANNELS.filter(channel=>channelConfigured(config,channel))}
function pendingRemaining(config:FleetNotifyConfig,event:Event,outcomes:Outcomes){
  return event.recipients.some(channel=>{
    if(!channelConfigured(config,channel))return false;
    const delivery=outcomes[channel];
    return !delivery||(!delivery.ok&&delivery.retryable!==false);
  });
}
function dueChannels(config:FleetNotifyConfig,event:Event,now:number){
  return event.recipients.filter(channel=>{
    if(!channelConfigured(config,channel))return false;
    const delivery=event.pending[channel];
    return Boolean(delivery&&!delivery.ok&&delivery.retryable!==false&&(delivery.nextAttemptAt||0)<=now);
  });
}
export async function transition(kv:KVNamespace,key:string,historyKey:string,config:FleetNotifyConfig,name:string,observed:string,health:any){
  const state:State=JSON.parse(await kv.get(key)||'{}');
  const now=Date.now(),limit=Math.max(1,config.fail_threshold||2);
  if(state.event&&(!Array.isArray((state.event as Partial<Event>).recipients)||!(state.event as Partial<Event>).kind)){
    const legacy=state.event as Event&{pending?:Outcomes};
    const pending=legacy.pending&&typeof legacy.pending==='object'?legacy.pending:{};
    const recipients=CHANNELS.filter(channel=>channelConfigured(config,channel)&&pending[channel]!==undefined);
    if(recipients.length){
      state.event={severity:legacy.severity||'critical',title:legacy.title||name,message:legacy.message||`Fleet check: ${observed}`,kind:'down',recipients,incident:Number(legacy.incident)||now,pending};
    }else{
      delete state.event;
    }
  }
  const count=observed==='healthy'?0:Math.min(limit,state.observed===observed?(state.count||0)+1:1);
  const status=observed==='healthy'||count===limit?observed:state.status;
  const changed=status!==state.status;
  const sample=!state.lastSample||now-state.lastSample>=3600000;
  const observedChanged=state.count!==count||state.observed!==observed;
  const pending=state.event;
  const due=!changed&&pending&&levelEnabled(config,pending.severity)?dueChannels(config,pending,now):[];
  if(!changed&&!sample&&!observedChanged&&!due.length)return;
  let wrote=false;
  const attempt=async(event:Event,prior:Outcomes,recipients:Channel[])=>{
    const result=await notifyFleet(config,event.severity,event.title,event.message,prior,recipients);
    state.lastDelivery=result;
    if(Object.keys(result).length&&pendingRemaining(config,event,result))state.event={...event,pending:result};
    else delete state.event;
    wrote=true;
    return result;
  };
  if(changed){
    delete state.event;
    const recovered=status==='healthy';
    const severity=recovered?'info':status==='warning'?'warning':'critical';
    const title=`${name}: ${status}`,message=`Fleet check: ${status}`;
    if(recovered){
      const delivered=state.delivery||{};
      const recipients=CHANNELS.filter(channel=>delivered[channel]?.ok&&channelConfigured(config,channel));
      if(state.notified&&config.events.recovered&&levelEnabled(config,severity)&&recipients.length){
        const event:Event={severity,title,message,kind:'recovered',recipients,incident:now,pending:{}};
        const result=await attempt(event,{},recipients);
        if(!state.event)state.lastDelivery=result;
      }else if(Object.keys(delivered).length){
        state.lastDelivery=delivered;
      }
      state.delivery=undefined;
      state.notified=false;
    }else if(config.events.down&&levelEnabled(config,severity)){
      const recipients=configuredChannels(config);
      if(recipients.length){
        const event:Event={severity,title,message,kind:'down',recipients,incident:now,pending:{}};
        const result=await attempt(event,{},recipients);
        state.delivery=result;
        state.notified=Object.values(result).some(delivery=>delivery.ok);
      }else{
        state.lastDelivery={};
        state.delivery={};
        state.notified=false;
      }
    }else{
      state.delivery=undefined;
      state.notified=false;
    }
  }else if(due.length&&pending){
    const result=await attempt(pending,pending.pending,due);
    if(pending.kind==='down'&&status&&status!=='healthy'){
      state.delivery=result;
      state.notified=Object.values(result).some(delivery=>delivery.ok);
    }
  }
  if(sample||changed){
    const history=JSON.parse(await kv.get(historyKey)||'[]');
    history.push({t:now,status:observed,availability:['offline','auth_required','permission_denied','rate_limited','credential_error','registry_error'].includes(observed)?'unavailable':observed==='unknown'?'unknown':'reachable',uptime_seconds:health?.uptime_seconds??null,workers_running:health?.workers_running??null,disk:health?.disk?.percent??null,cert_days:health?.certificate?.days_left??null});
    await kv.put(historyKey,JSON.stringify(history.slice(-168)));
    state.lastSample=now;wrote=true;
  }
  if(changed||due.length||sample||wrote||observedChanged)await kv.put(key,JSON.stringify({...state,observed,status,count,lastCheck:now}));
}
