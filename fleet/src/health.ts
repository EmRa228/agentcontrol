import {notifyFleet,type FleetNotifyConfig,type Outcomes} from './notify';

export type HealthSeverity = 'ok'|'info'|'warning'|'critical'|'unknown';
export interface HealthReason {
  code: string;
  severity: HealthSeverity;
  key?: string;
  value?: number | boolean | null;
}
export interface NormalizedHealth {
  status: 'healthy'|'warning'|'critical'|'unknown';
  severity: HealthSeverity;
  availability: 'available'|'unavailable'|'unknown'|'paused';
  reasons: HealthReason[];
  updateAvailable: boolean;
  checkedAt: number | null;
  stale: boolean;
  rawStatus?: string;
}
export interface RolloutEligibility {
  allowed: boolean;
  blockers: string[];
  advisories: string[];
}

const CHECK_REASONS: Record<string, string> = {
  disk: 'disk_usage',
  certificate: 'certificate',
  opencode: 'opencode_unhealthy',
  workers: 'workers_unavailable',
  update: 'update_available',
  backup: 'backup',
  proxy: 'proxy_unavailable',
};

const ALLOWLISTED_BACKUP_REASONS = new Set([
  'backup_disabled', 'backup_unconfigured', 'backup_no_run', 'backup_stale',
  'backup_failed', 'backup_stalled', 'backup_incomplete', 'backup_running',
]);

export function checkReasonCode(check: {key?: unknown; status?: unknown; reason?: unknown; enabled?: unknown; configured?: unknown; value?: unknown}): {code?: string; severity?: HealthSeverity; reason?: string} {
  const key = typeof check?.key === 'string' ? check.key.toLowerCase().replace(/[^a-z0-9_.-]/g, '').slice(0, 40) : '';
  const status = String(check?.status || '').toLowerCase();
  if (status === 'ok' || status === 'info' || status === 'disabled' || status === 'not_configured') return {};
  if (key === 'update') return {code: 'update_available', severity: 'info', reason: 'update_available'};
  if (key === 'disk') {
    const sev: HealthSeverity = status === 'critical' ? 'critical' : status === 'warning' ? 'warning' : 'unknown';
    return {code: sev === 'critical' ? 'disk_critical' : sev === 'warning' ? 'disk_warning' : 'disk_unknown', severity: sev, reason: 'disk'};
  }
  if (key === 'certificate') {
    const numeric = typeof check.value === 'number' && Number.isFinite(check.value);
    if (!numeric && status !== 'ok') return {code: 'certificate_unknown', severity: 'unknown', reason: 'certificate'};
    if (status === 'critical') return {code: 'certificate_critical', severity: 'critical', reason: 'certificate'};
    if (status === 'warning') return {code: 'certificate_expiring', severity: 'warning', reason: 'certificate'};
    return {code: 'certificate_unknown', severity: 'unknown', reason: 'certificate'};
  }
  if (key === 'backup') {
    if (check.enabled === false || check.configured === false) return {};
    const declared = typeof check.reason === 'string' && ALLOWLISTED_BACKUP_REASONS.has(check.reason) ? check.reason : '';
    if (declared === 'backup_disabled' || declared === 'backup_unconfigured' || declared === 'backup_running') return {};
    const code = declared || (status === 'critical' ? 'backup_failed' : 'backup_warning');
    const sev: HealthSeverity = status === 'critical' || code === 'backup_failed' || code === 'backup_stalled' ? 'critical'
      : status === 'warning' ? 'warning' : 'unknown';
    return {code, severity: sev, reason: 'backup'};
  }
  if (key === 'opencode') {
    return {code: 'opencode_unhealthy', severity: status === 'critical' ? 'critical' : 'warning', reason: 'opencode'};
  }
  if (key === 'workers') {
    return {code: 'workers_unavailable', severity: status === 'critical' ? 'critical' : 'warning', reason: 'workers'};
  }
  if (key === 'proxy') {
    return {code: 'proxy_unavailable', severity: status === 'critical' ? 'critical' : 'warning', reason: 'proxy'};
  }
  const sev: HealthSeverity = status === 'critical' ? 'critical' : status === 'warning' ? 'warning' : 'unknown';
  return {code: 'unclassified_warning', severity: sev, reason: key || 'unknown'};
}

function worstSeverity(a: HealthSeverity, b: HealthSeverity): HealthSeverity {
  const rank: Record<HealthSeverity, number> = {ok: 0, info: 1, unknown: 2, warning: 3, critical: 4};
  return rank[a] >= rank[b] ? a : b;
}
function normalizedStatus(severity: HealthSeverity): NormalizedHealth['status'] {
  if (severity === 'critical') return 'critical';
  if (severity === 'warning') return 'warning';
  if (severity === 'unknown') return 'unknown';
  return 'healthy';
}
function dedupeReasons(reasons: HealthReason[]): HealthReason[] {
  const byCode = new Map<string, HealthReason>();
  for (const reason of reasons) {
    const existing = byCode.get(reason.code);
    if (!existing) { byCode.set(reason.code, reason); continue; }
    if (worstSeverity(existing.severity, reason.severity) === existing.severity) continue;
    byCode.set(reason.code, { ...existing, ...reason });
  }
  return [...byCode.values()];
}

export function safeHealthView(raw: any, opts: {now?: number; checkedAt?: number | null; staleMs?: number} = {}): NormalizedHealth {
  const now = opts.now ?? Date.now();
  const staleMs = opts.staleMs ?? 15 * 60 * 1000;
  const checkedAt = opts.checkedAt ?? (Number.isFinite(Date.parse(String(raw?.checked_at || ''))) ? Date.parse(String(raw.checked_at)) : null);
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.checks)) {
    return {status: 'unknown', severity: 'unknown', availability: 'unknown', reasons: [{code: 'missing_health', severity: 'unknown'}], updateAvailable: false, checkedAt, stale: true};
  }
  const reasons: HealthReason[] = [];
  let updateAvailable = raw.update_available === true;
  for (const check of raw.checks) {
    if (!check || typeof check !== 'object') {
      reasons.push({code: 'unclassified_warning', severity: 'unknown', key: 'unknown'});
      continue;
    }
    const status = String(check.status || '').toLowerCase();
    if (status === 'ok' || status === 'info' || status === 'disabled' || status === 'not_configured') {
      if (check.key === 'update' || status === 'info' && check.key === 'update') updateAvailable = true;
      continue;
    }
    const mapped = checkReasonCode(check);
    if (!mapped.code || !mapped.severity) continue;
    if (mapped.code === 'update_available') { updateAvailable = true; continue; }
    if (String(check.key || '').toLowerCase() === 'backup' && (check.enabled === false || check.configured === false)) continue;
    reasons.push({
      code: mapped.code,
      severity: mapped.severity,
      ...(typeof check.key === 'string' ? {key: check.key.slice(0, 40)} : {}),
      ...(typeof check.value === 'number' && Number.isFinite(check.value) ? {value: check.value} : {}),
    });
  }
  const declaredStatus = String(raw.status || '').toLowerCase();
  if (reasons.length === 0 && (declaredStatus === 'warning' || declaredStatus === 'critical' || declaredStatus === 'degraded')) {
    reasons.push({code: 'unclassified_warning', severity: declaredStatus === 'critical' || declaredStatus === 'degraded' ? 'critical' : 'warning'});
  }
  if (reasons.length === 0 && raw.checks.length === 0) {
    reasons.push({code: 'missing_checks', severity: 'unknown'});
  }
  const deduped = dedupeReasons(reasons);
  const severity = deduped.reduce<HealthSeverity>((acc, reason) => worstSeverity(acc, reason.severity), 'ok');
  const age = checkedAt === null ? null : Math.max(0, now - checkedAt);
  const stale = checkedAt === null || (age !== null && age > staleMs);
  return {
    status: normalizedStatus(severity),
    severity,
    availability: raw.online === false ? 'unavailable' : 'available',
    reasons: deduped,
    updateAvailable,
    checkedAt,
    stale,
    rawStatus: declaredStatus || undefined,
  };
}

export function snapshotHealthView(snapshot: any, opts: {now?: number; staleMs?: number} = {}): NormalizedHealth {
  const now = opts.now ?? Date.now();
  if (snapshot?.paused) return {status: 'unknown', severity: 'unknown', availability: 'paused', reasons: [{code: 'paused', severity: 'unknown'}], updateAvailable: false, checkedAt: null, stale: false};
  if (!snapshot?.online) {
    const condition = String(snapshot?.condition || 'offline');
    const code = condition === 'auth_required' ? 'auth_required' : condition === 'offline' ? 'offline' : condition === 'unknown' ? 'unknown_health' : `server_${condition}`.slice(0, 60);
    return {status: 'unknown', severity: 'critical', availability: condition === 'unknown' ? 'unknown' : 'unavailable', reasons: [{code, severity: 'critical'}], updateAvailable: false, checkedAt: snapshot?.checked_at || null, stale: true};
  }
  const view = safeHealthView(snapshot.health, {now, checkedAt: snapshot?.checked_at ?? null, staleMs: opts.staleMs});
  if (snapshot?.condition === 'unknown' && view.status === 'healthy') {
    return {...view, status: 'unknown', severity: 'unknown', reasons: [{code: 'unknown_health', severity: 'unknown'}]};
  }
  return {...view, availability: 'available'};
}

export function rolloutEligibility(snapshot: any, opts: {now?: number; staleMs?: number} = {}): RolloutEligibility {
  const view = snapshot?.availability && Array.isArray(snapshot.reasons) && typeof snapshot.severity === 'string'
    ? snapshot as NormalizedHealth
    : snapshotHealthView(snapshot, opts);
  const blockers: string[] = [];
  const advisories: string[] = [];
  if (view.availability === 'paused') return {allowed: false, blockers: ['paused'], advisories};
  if (view.availability === 'unavailable') {
    for (const reason of view.reasons) blockers.push(reason.code);
    if (!blockers.length) blockers.push('unavailable');
    return {allowed: false, blockers: [...new Set(blockers)], advisories};
  }
  if (view.updateAvailable) advisories.push('update_available');
  if (view.availability === 'unknown' || view.stale) blockers.push('stale_health');
  if (view.severity === 'unknown') blockers.push('unknown_health');
  for (const reason of view.reasons) {
    if (reason.code === 'update_available' || reason.severity === 'info') { advisories.push(reason.code); continue; }
    if (reason.code === 'certificate_expiring' && reason.severity === 'warning') { advisories.push(reason.code); continue; }
    if (reason.code === 'certificate_critical') blockers.push(reason.code);
    else if (reason.code === 'certificate_unknown' || reason.code === 'certificate_missing') blockers.push(reason.code);
    else if (reason.code === 'unknown_health' || reason.code === 'missing_health' || reason.code === 'missing_checks') blockers.push(reason.code);
    else if (reason.severity === 'critical' || reason.severity === 'warning' || reason.severity === 'unknown') blockers.push(reason.code);
  }
  const uniq = (values: string[]) => [...new Set(values)];
  const finalBlockers = uniq(blockers);
  return {allowed: finalBlockers.length === 0, blockers: finalBlockers, advisories: uniq(advisories)};
}

export function rolloutRegression(previous: RolloutEligibility, next: RolloutEligibility): string[] {
  const postBlockers = new Set(next.blockers);
  const preBlockers = new Set(previous.blockers);
  const regressions = [...postBlockers].filter((code) => !preBlockers.has(code));
  if (!next.allowed && regressions.length === 0) regressions.push('post_update_unhealthy');
  return [...new Set(regressions)];
}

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
interface State{history?:unknown[];status?:string;observed?:string;count?:number;lastSample?:number;notified?:boolean;delivery?:Outcomes;lastDelivery?:Outcomes;event?:Event}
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
    // Keep samples with alert state so an hourly healthy sample costs one KV put,
    // not two. Legacy history keys are still read and left intact.
    const history=Array.isArray(state.history)?state.history.slice():JSON.parse(await kv.get(historyKey)||'[]');
    history.push({t:now,status:observed,availability:['offline','auth_required','permission_denied','rate_limited','credential_error','registry_error'].includes(observed)?'unavailable':observed==='unknown'?'unknown':'reachable',uptime_seconds:health?.uptime_seconds??null,workers_running:health?.workers_running??null,disk:health?.disk?.percent??null,cert_days:health?.certificate?.days_left??null});
    state.history=history.slice(-168);
    state.lastSample=now;wrote=true;
  }
  if(changed||due.length||sample||wrote||observedChanged)await kv.put(key,JSON.stringify({...state,observed,status,count,lastCheck:now}));
}
