    async function jobHistory(){
      const out=field('panel-update-results');out.classList.remove('hidden');out.textContent='Loading…';
      const r=await api('/api/fleet/jobs');const {results}=await r.json();out.textContent=results?.length?'':'No jobs available';
      for(const job of results||[]){const b=document.createElement('button');b.className='btn btn-ghost';b.textContent=`${new Date(job.created_at).toLocaleString()} · ${job.kind} · ${job.stage}`;b.onclick=()=>watchRollout(job.id);out.append(b);}
    }
    let jobTimer;
    async function watchRollout(id,cancel=false){
      clearTimeout(jobTimer);
      const output=field('panel-update-results');output.classList.remove('hidden');
      try{
        const r=await api('/api/fleet/jobs/'+id,{method:cancel?'DELETE':'GET'});const job=await r.json();
        if(!r.ok)throw Error(job.error);
        const results=Array.isArray(job.results)?job.results:[];
        const activeStages=new Set(['queued','running','requested','verifying']);
        const completed=results.filter(target=>!activeStages.has(target.stage)).length;
        const applied=job.kind==='copy'?results.filter(target=>target.stage==='applied').length:0;
        output.textContent=`${job.kind} · ${job.stage} · ${String(job.target||'').slice(0,8)} · ${completed}/${results.length} completed${applied?` · ${applied} applied`:''}`;
        for(const target of results){const row=document.createElement('div');row.textContent=(lastSnapshot?.servers?.find(s=>s.id===target.server_id)?.name||target.server_id)+' · '+target.stage;output.append(row);}
        if(['queued','running'].includes(job.stage)){
          const button=document.createElement('button');button.className='btn btn-ghost';button.textContent='Cancel pending';button.onclick=()=>watchRollout(id,true);output.append(button);
          jobTimer=setTimeout(()=>watchRollout(id),15000);
        }else {
          if(localStorage.rollout===id)localStorage.removeItem('rollout');
          if(job.kind==='rollout'&&job.results.some(t=>['failed','rolled_back'].includes(t.stage))){
            const retry=document.createElement('button');retry.className='btn btn-ghost';retry.textContent='Retry failed';retry.onclick=async()=>{
              if(!confirm('Retry failed updates on the same release?'))return;
              const r=await api('/api/fleet/update-all',{method:'POST',body:JSON.stringify({request_id:crypto.randomUUID().replaceAll('-',''),retry:id})});
              const data=await r.json();if(!r.ok){output.textContent=data.error;return;}localStorage.rollout=data.id;watchRollout(data.id);
            };output.append(retry);
          }
        }
      }catch(e){output.textContent=e.message;}
    }
    async function updateAllPanels(){
      if(localStorage.rollout)return watchRollout(localStorage.rollout);
      const servers=lastSnapshot?.servers?.filter(s=>s.online&&!s.paused)||[];
      if(!servers.length)return;
      const choice=prompt('Update all unpaused panels. First test on which server?',servers[0].name);
      const canary=servers.find(s=>s.name===choice);if(!canary)return;
      const res=await api('/api/fleet/update-all',{method:'POST',body:JSON.stringify({request_id:crypto.randomUUID().replaceAll('-',''),canary:canary.id})});
      const data=await res.json();if(!res.ok){field('msg').textContent=data.error;return;}
      localStorage.rollout=data.id;watchRollout(data.id);
    }

    async function checkFleetUpdate(manual = false) {
      const banner = document.getElementById('update-banner');
      const btn = document.getElementById('fleet-update-btn');
      try {
        const res = await api('/api/update/check');
        const data = await res.json();
        const localV = data.local?.version || '?';
        const remoteV = data.remote?.version || '';
        if (btn) {
          btn.textContent = data.update_available
            ? `Update UI v${localV}→${remoteV}`
            : `Fleet UI v${localV}`;
        }
        document.getElementById('app-version').textContent = 'v' + localV;
        if (data.error) {
          banner.classList.remove('hidden');
          banner.textContent = `Update check failed: ${data.error}`;
          return;
        }
        if (!data.update_available) {
          if (manual) {
            banner.classList.remove('hidden');
            banner.textContent = `Fleet UI is up to date (v${localV}).`;
            setTimeout(() => banner.classList.add('hidden'), 4000);
          } else {
            banner.classList.add('hidden');
          }
          return;
        }
        banner.classList.remove('hidden');
        if (!manual) {
          banner.innerHTML = `Fleet UI v${localV} → v${remoteV} available. <button class="btn btn-sm btn-primary" type="button" onclick="checkFleetUpdate(true)">Update now</button>`;
          return;
        }
        banner.textContent = `Downloading fleet UI v${remoteV}…`;
        await api('/api/update/apply', { method: 'POST' });
        const start = Date.now();
        while (Date.now() - start < 120000) {
          await new Promise(r => setTimeout(r, 2000));
          const verRes = await api('/api/version');
          const ver = await verRes.json();
          if (ver.version === remoteV) {
            banner.textContent = `Updated to v${remoteV} — reloading…`;
            location.reload();
            return;
          }
        }
        banner.textContent = 'Fleet update is taking longer than expected — try again';
      } catch (e) {
        banner.classList.remove('hidden');
        banner.textContent = 'Update check failed: ' + (e.message || 'unknown');
      }
    }

    async function applyFleetUpdate() {
      await checkFleetUpdate(true);
    }
