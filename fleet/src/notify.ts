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

export type Delivery={ok:boolean;reason:string;at:number};
export type Outcomes=Record<string,Delivery>;
async function deliver(url:string,body:string,headers:Record<string,string>,telegram=false):Promise<Delivery>{
  let reason='network';
  for(let i=0;i<3;i++){
    let delay=250*2**i+Math.random()*200;
    try{
      const r=await fetch(url,{method:'POST',body,headers,redirect:'error',signal:AbortSignal.timeout(6000)});
      if(r.ok){
        const ok=!telegram||(await r.json<{ok?:boolean}>()).ok===true;
        return {ok,at:Date.now(),reason:ok?'delivered':'telegram_rejected'};
      }
      reason='HTTP '+r.status;
      if(r.status!==429&&r.status<500)break;
      const retry=r.headers.get('retry-after');
      if(retry)delay=Math.max(delay,/^\d+$/.test(retry)?Number(retry)*1000:Date.parse(retry)-Date.now());
      if(delay>5000)break;
    }catch{reason='network';}
    if(i<2)await new Promise(r=>setTimeout(r,delay));
  }
  return {ok:false,at:Date.now(),reason};
}
export async function notifyFleet(config:FleetNotifyConfig,severity:'info'|'warning'|'critical',title:string,message:string,prior:Outcomes={}):Promise<Outcomes>{
  const levels=['info','warning','critical'];
  if(!config.enabled||levels.indexOf(severity)<levels.indexOf(config.min_severity))return {};
  const {webhook,telegram}=config.channels;
  const results={...prior};
  const headers={'content-type':'application/json'};
  if(webhook.enabled&&webhook.url&&!prior.webhook?.ok){
    const data=JSON.stringify({severity,title,message,source:'fleet',ts:Math.floor(Date.now()/1000)});
    const signed:Record<string,string>={...headers};
    if(webhook.secret){
      const enc=new TextEncoder();
      const key=await crypto.subtle.importKey('raw',enc.encode(webhook.secret),{name:'HMAC',hash:'SHA-256'},false,['sign']);
      const sig=await crypto.subtle.sign('HMAC',key,enc.encode(data));
      signed['X-Fleet-Signature']='sha256='+[...new Uint8Array(sig)].map(b=>b.toString(16).padStart(2,'0')).join('');
    }
    results.webhook=await deliver(webhook.url,data,signed);
  }
  if(telegram.enabled&&telegram.bot_token&&telegram.chat_id&&!prior.telegram?.ok){
    results.telegram=await deliver(`https://api.telegram.org/bot${telegram.bot_token}/sendMessage`,JSON.stringify({chat_id:telegram.chat_id,text:`${title}\n${message}`}),headers,true);
  }
  return results;
}
