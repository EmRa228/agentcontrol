export const KV_NOTIFY = "fleet_notifications";

export interface FleetNotifyConfig {
  enabled: boolean;
  min_severity: "info" | "warning" | "critical";
  fail_threshold: number;
  events: { down: boolean; recovered: boolean };
  channels: {
    webhook: { enabled: boolean; url: string; secret?: string };
    telegram: { enabled: boolean; bot_token: string; chat_id: string };
  };
}

export function defaultNotifyConfig(): FleetNotifyConfig {
  return {
    enabled: true,
    min_severity: "warning",
    fail_threshold: 2,
    events: { down: true, recovered: true },
    channels: {
      webhook: { enabled: false, url: "" },
      telegram: { enabled: false, bot_token: "", chat_id: "" },
    },
  };
}

export async function readNotifyConfig(kv: KVNamespace): Promise<FleetNotifyConfig> {
  const raw = await kv.get(KV_NOTIFY);
  if (!raw) return defaultNotifyConfig();
  try {
    const parsed = JSON.parse(raw) as Partial<FleetNotifyConfig>;
    const base = defaultNotifyConfig();
    return {
      ...base,
      ...parsed,
      events: { ...base.events, ...(parsed.events || {}) },
      channels: {
        webhook: { ...base.channels.webhook, ...(parsed.channels?.webhook || {}) },
        telegram: { ...base.channels.telegram, ...(parsed.channels?.telegram || {}) },
      },
    };
  } catch {
    return defaultNotifyConfig();
  }
}

export function publicNotifyConfig(config: FleetNotifyConfig): Record<string, unknown> {
  const webhook = config.channels.webhook;
  const telegram = config.channels.telegram;
  return {
    enabled: config.enabled,
    min_severity: config.min_severity,
    fail_threshold: config.fail_threshold,
    events: config.events,
    channels: {
      webhook: { enabled: webhook.enabled, url: webhook.url, secret_set: Boolean(webhook.secret) },
      telegram: { enabled: telegram.enabled, chat_id: telegram.chat_id, bot_token_set: Boolean(telegram.bot_token) },
    },
  };
}

export type Delivery={ok:boolean;reason:string;at:number;retryable?:boolean;attempts?:number;nextAttemptAt?:number};
export type Outcomes=Record<string,Delivery>;
type RawDelivery=Delivery & {retryAfterMs?:number};
function retryAfter(value:string|null,now=Date.now()):number{
  if(!value)return 0;
  const raw=value.trim();
  if(/^\d+$/.test(raw))return Math.max(0,Number(raw)*1000);
  const at=Date.parse(raw);
  return Number.isFinite(at)?Math.max(0,at-now):0;
}
async function deliver(url:string,body:string,headers:Record<string,string>,telegram=false):Promise<RawDelivery>{
  let reason='network',retryable=false,retryAfterMs=0;
  for(let i=0;i<3;i++){
    let delay=Math.min(1000,250*2**i)+Math.random()*200;
    try{
      const r=await fetch(url,{method:'POST',body,headers,redirect:'manual',signal:AbortSignal.timeout(6000)});
      if(r.ok){
        if(!telegram)return {ok:true,at:Date.now(),reason:'delivered',retryable:false};
        try{
          const payload=await r.json<{ok?:boolean}>();
          return payload.ok===true
            ?{ok:true,at:Date.now(),reason:'delivered',retryable:false}
            :{ok:false,at:Date.now(),reason:'telegram_rejected',retryable:false};
        }catch{
          return {ok:false,at:Date.now(),reason:'telegram_invalid_response',retryable:false};
        }
      }
      reason='HTTP '+r.status;
      const header=retryAfter(r.headers.get('retry-after'));
      if(r.status===429||r.status>=500){
        retryable=true;
        if(header){retryAfterMs=Math.max(retryAfterMs,header);delay=Math.max(delay,header);}
        if(delay>5000)break;
      }else{
        return {ok:false,at:Date.now(),reason,retryable:false};
      }
    }catch{
      reason='network';retryable=true;
    }
    if(i<2)await new Promise(r=>setTimeout(r,Math.min(delay,5000)));
  }
  return {ok:false,at:Date.now(),reason,retryable,...(retryAfterMs?{retryAfterMs}:{})};
}
export async function notifyFleet(config:FleetNotifyConfig,severity:'info'|'warning'|'critical',title:string,message:string,prior:Outcomes={},only?:string[]):Promise<Outcomes>{
  const levels=['info','warning','critical'];
  if(!config.enabled||levels.indexOf(severity)<levels.indexOf(config.min_severity))return {};
  const {webhook,telegram}=config.channels;
  const results={...prior};
  const wanted=(channel:'webhook'|'telegram')=>!only||only.includes(channel);
  const record=async(channel:'webhook'|'telegram',run:()=>Promise<RawDelivery>)=>{
    if(!wanted(channel))return;
    const existing=prior[channel];
    if(existing?.ok||(existing&&existing.ok===false&&existing.retryable===false))return;
    const raw=await run();
    if(raw.ok){results[channel]={ok:true,reason:raw.reason,at:raw.at,retryable:false};return;}
    const attempts=(existing?.attempts||0)+1;
    const retryable=raw.retryable!==false;
    const delivery:Delivery={ok:false,reason:raw.reason,at:raw.at,retryable,attempts};
    if(retryable){
      const base=Math.min(3600000,60000*2**Math.min(attempts-1,6));
      const jitter=Math.floor(Math.random()*Math.min(15000,Math.max(1,Math.floor(base*0.2))));
      delivery.nextAttemptAt=Date.now()+Math.max(base,raw.retryAfterMs||0)+jitter;
    }
    results[channel]=delivery;
  };
  const headers={'content-type':'application/json'};
  if(webhook.enabled&&webhook.url){
    await record('webhook',async()=>{
      const data=JSON.stringify({severity,title,message,source:'fleet',ts:Math.floor(Date.now()/1000)});
      const signed:Record<string,string>={...headers};
      if(webhook.secret){
        const enc=new TextEncoder();
        const key=await crypto.subtle.importKey('raw',enc.encode(webhook.secret),{name:'HMAC',hash:'SHA-256'},false,['sign']);
        const sig=await crypto.subtle.sign('HMAC',key,enc.encode(data));
        signed['X-Fleet-Signature']='sha256='+[...new Uint8Array(sig)].map(b=>b.toString(16).padStart(2,'0')).join('');
      }
      return deliver(webhook.url,data,signed);
    });
  }
  if(telegram.enabled&&telegram.bot_token&&telegram.chat_id){
    await record('telegram',()=>deliver(
      `https://api.telegram.org/bot${telegram.bot_token}/sendMessage`,
      JSON.stringify({chat_id:telegram.chat_id,text:`${title}\n${message}`}),headers,true,
    ));
  }
  return results;
}
