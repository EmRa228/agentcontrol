    const SHARED_COMPONENT_LABELS = {
      opencode_secrets: 'Panel OpenCode API keys + default model',
      opencode_json: 'OpenCode config (opencode.json)',
      model_store: 'Model favorites / model store',
    };
    const SHARED_SECRET_FIELDS = {
      anthropic_api_key: 'Anthropic API key',
      openai_api_key: 'OpenAI API key',
      opencode_go_key: 'OpenCode Go key',
      default_model: 'Default model',
      remote_enabled: 'Remote enabled',
      remote_public_url: 'Remote URL',
    };

    function sharedErr(msg, ok) {
      const el = document.getElementById('shared-err');
      el.textContent = msg || '';
      el.style.color = ok ? 'var(--green)' : 'var(--red)';
    }

    function sharedCredentialLabel(c) {
      const type = c.type === 'oauth'
        ? `OAuth${c.methodID ? ' · ' + c.methodID : ''}`
        : c.type === 'key' ? 'API key' : (c.type || 'credential');
      return `${esc(c.integrationID)} — ${esc(c.label || 'default')} <span class="sub">(${esc(type)}${c.active ? ', active' : ''})</span>`;
    }

    function renderSharedItems(containerId, summary, prefix) {
      const el = document.getElementById(containerId);
      if (!el) return;
      if (!summary) {
        el.innerHTML = '<span class="sub">Source metadata unavailable. Refresh the source.</span>';
        return;
      }
      const parts = [];
      const comps = Array.isArray(summary.components) ? summary.components : [];
      if (comps.includes('opencode_secrets')) {
        const fields = (summary.secrets_fields || []).map(f => SHARED_SECRET_FIELDS[f] || f).join(', ');
        parts.push(`<label class="shared-server-row"><input type="checkbox" class="${prefix}-item" data-component="opencode_secrets" style="width:auto"> ${esc(SHARED_COMPONENT_LABELS.opencode_secrets)}${fields ? ` <span class="sub">(${esc(fields)})</span>` : ''}</label>`);
      }
      if (comps.includes('opencode_json')) {
        parts.push(`<label class="shared-server-row"><input type="checkbox" class="${prefix}-item" data-component="opencode_json" style="width:auto"> ${esc(SHARED_COMPONENT_LABELS.opencode_json)}</label>`);
      }
      if (comps.includes('model_store')) {
        parts.push(`<label class="shared-server-row"><input type="checkbox" class="${prefix}-item" data-component="model_store" style="width:auto"> ${esc(SHARED_COMPONENT_LABELS.model_store)}</label>`);
      }
      const creds = Array.isArray(summary.credentials) ? summary.credentials : [];
      for (const c of creds) {
        if (!c || !c.id) continue;
        parts.push(`<label class="shared-server-row"><input type="checkbox" class="${prefix}-cred" data-credential-id="${esc(c.id)}" style="width:auto"> ${sharedCredentialLabel(c)}</label>`);
      }
      el.innerHTML = parts.length ? parts.join('') : '<span class="sub">No OpenCode settings or credentials available from this source.</span>';
    }

    function collectSharedSelection(containerId, prefix) {
      const el = document.getElementById(containerId);
      if (!el || !el.querySelector('input[type="checkbox"]')) return undefined;
      const components = [];
      const credentialIds = [];
      el.querySelectorAll(`input.${prefix}-item:checked`).forEach(i => {
        if (i.dataset.component) components.push(i.dataset.component);
      });
      el.querySelectorAll(`input.${prefix}-cred:checked`).forEach(i => {
        if (i.dataset.credentialId) credentialIds.push(i.dataset.credentialId);
      });
      if (credentialIds.length) components.push('opencode_credentials');
      return { components, credential_ids: credentialIds };
    }

    const field = id => document.getElementById(id);
    let previewRequest, copying=false, lastTransfer=null;
    function copyRequestId(){
      if(globalThis.crypto?.randomUUID)return crypto.randomUUID().replaceAll('-','');
      const bytes=new Uint8Array(16);
      if(globalThis.crypto?.getRandomValues)crypto.getRandomValues(bytes);
      else for(let i=0;i<bytes.length;i++)bytes[i]=Math.floor(Math.random()*256);
      return Array.from(bytes,b=>b.toString(16).padStart(2,'0')).join('');
    }
    function renderSharedTargets(containerId,sourceId) {
      field(containerId).innerHTML=(lastSnapshot?.servers||[]).filter(s=>s.id!==sourceId).map(s=>{
        const reason=s.paused?'Paused':containerId==='shared-target-servers'&&s.features?.opencode_enabled===false?'Enable OpenCode':s.auth_required?'Sign in required':!s.online?'Offline':'';
        return `<label class="shared-server-row"><input type="checkbox" value="${esc(s.id)}" style="width:auto" ${reason?'disabled':''}> ${esc(s.name)} ${reason}</label>`;
      }).join('');
    }
    const targets=()=>Array.from(document.querySelectorAll('#shared-target-servers input'));
    function selectTargets(on){
      targets().forEach(t=>{if(!on||(!t.disabled&&!t.parentNode.hidden))t.checked=on;});reviewCopy();
    }
    function reviewCopy(){
      const search=field('copy-search').value.toLowerCase();
      targets().forEach(t=>t.parentNode.hidden=!t.parentNode.textContent.toLowerCase().includes(search));
      const names=targets().filter(t=>t.checked).map(t=>t.parentNode.textContent.trim());
      const count=document.querySelectorAll('#shared-source-items input:checked').length;
      field('copy-review').textContent=`${count} item${count===1?"":"s"} · Restart ${field('shared-copy-restart').checked?'on':'off'} · ${names.join(', ')}`;
      field('copy-go').textContent=`Copy to ${names.length} server${names.length===1?"":"s"}`;
      field('copy-go').disabled=copying||!names.length||!count;
    }
    function openSharedModal(source=''){
      const eligible=(lastSnapshot?.servers||[]).filter(s=>s.online&&!s.paused&&s.features?.opencode_enabled!==false);
      field('shared-source-server').innerHTML='<option value="">Choose a server</option>'+eligible.map(s=>`<option value="${esc(s.id)}">${esc(s.name)}</option>`).join('');
      field('shared-source-server').value=source||(eligible.length===1?eligible[0].id:'');
      field('shared-copy-restart').checked=false;
      field('shared-modal').classList.remove('hidden');sharedLoadSource();
    }
    function closeSharedModal(){if(!copying){previewRequest?.abort();field('shared-modal').classList.add('hidden');}}
    async function sharedLoadSource(){
      previewRequest?.abort();const {signal}=previewRequest=new AbortController();
      lastTransfer=null;
      const source=field('shared-source-server').value;
      sharedErr('');field('copy-search').value='';field('copy-results').textContent='';
      field('shared-source-items').textContent=source?'Loading…':'Choose a source first';
      renderSharedTargets('shared-target-servers',source);reviewCopy();if(!source)return;
      try{
        const r=await api('/api/fleet/settings/preview?server='+encodeURIComponent(source),{signal});const data=await r.json();
        if(signal.aborted)return;
        if(!r.ok||!data.summary)throw Error();
        renderSharedItems('shared-source-items',data.summary,'copy');sharedErr(data.warning);
      }catch{if(!signal.aborted)field('shared-source-items').innerHTML='<button class="btn" onclick="sharedLoadSource()">Source unavailable · Retry</button>';}
    }
    async function sharedCopy(){
      if(copying)return;
      const server=field('shared-source-server').value,servers=targets().filter(t=>t.checked).map(t=>t.value);
      const items=collectSharedSelection('shared-source-items','copy');
      if(!server||!servers.length||!items?.components.length)return;
      copying=field('copy-form').disabled=true;reviewCopy();sharedErr('');field('copy-results').textContent='Copying…';
      const restart=field('shared-copy-restart').checked;
      const signature=JSON.stringify({server,items,restart});
      const reuse=lastTransfer&&lastTransfer.signature===signature&&servers.every(id=>lastTransfer.attempted.has(id));
      const requestId=reuse?lastTransfer.id:copyRequestId();
      try{
        const res=await api('/api/fleet/settings/transfer',{method:'POST',body:JSON.stringify({server,servers,items,request_id:requestId,restart_serve:restart})});
        const data=await res.json();
        if(res.status===202&&data.id){lastTransfer=null;localStorage.rollout=data.id;selectTargets(false);field('shared-modal').classList.add('hidden');watchRollout(data.id);return;}
        if(!res.ok||!data.results)throw Error(data.error||'Check destination');
        field('copy-results').replaceChildren(...data.results.map(r=>{
          const row=document.createElement('p');row.textContent=r.server+' · '+(r.ok?'Applied':r.error)+(Array.isArray(r.applied)&&r.applied.length&&!r.ok?` (${r.applied.join(', ')} applied)`:'');return row;
        }));
        targets().forEach(t=>t.checked=data.results.some(r=>r.id===t.value&&!r.ok&&!r.error?.startsWith('Unknown')));
        if(data.ok){lastTransfer=null;}else{
          const attempted=new Set(reuse?lastTransfer.attempted:[]);servers.forEach(id=>attempted.add(id));
          lastTransfer={id:requestId,signature,attempted};
        }
        if(!data.ok)sharedErr('Review failures. Only failed destinations remain selected for retry.');
      }catch(e){
        const attempted=new Set(reuse?lastTransfer.attempted:servers);servers.forEach(id=>attempted.add(id));
        lastTransfer={id:requestId,signature,attempted};
        field('copy-results').textContent='';sharedErr(e.message);selectTargets(false);
      }
      finally{copying=field('copy-form').disabled=false;reviewCopy();}
    }
