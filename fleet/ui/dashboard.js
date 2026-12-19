    function renderOverview(data) {
      const ov = data.overview || {};
      document.getElementById('overview-stats').innerHTML = `
        <div class="stat"><div class="label">Online</div><div class="value">${ov.online ?? 0}</div></div>
        <div class="stat"><div class="label">Offline</div><div class="value">${ov.offline ?? 0}</div></div>
        <div class="stat"><div class="label">Workers</div><div class="value">${ov.workers ?? 0}</div></div>
        <div class="stat"><div class="label">Proxy issues</div><div class="value">${ov.proxyIssues ?? 0}</div></div>`;
      const alertsEl = document.getElementById('overview-alerts');
      if (ov.ok) {
        alertsEl.innerHTML = '<div class="alert ok">✓ All servers look good</div>';
      } else {
        alertsEl.innerHTML = (ov.alerts || []).map(a =>
          `<div class="alert ${a.level}"><strong>${esc(a.server)}</strong> — ${esc(a.message)}</div>`
        ).join('');
      }
    }

    function renderRecentProjects(data) {
      const searching = Boolean(normalizeSearch(projectSearch));
      let items;
      if (searching) {
        items = collectAllProjects(data).filter(p => matchesProjectSearch(p.project, p.serverName, projectSearch));
      } else if (showAllProjects) {
        items = collectAllProjects(data);
      } else {
        items = [...(data.recentProjects || [])].sort((a, b) => activityTs(b.touchedAt) - activityTs(a.touchedAt));
      }
      const tbody = document.getElementById('recent-projects');
      const titleEl = document.getElementById('projects-section-title');
      const hintEl = document.getElementById('project-search-hint');
      if (titleEl) titleEl.textContent = searching ? 'Search results' : (showAllProjects ? 'All projects' : 'Recent projects');
      if (hintEl) {
        hintEl.textContent = searching
          ? `${items.length} match${items.length === 1 ? '' : 'es'} across all servers`
          : '';
      }
      const toggleBtn = document.getElementById('toggle-all-projects');
      if (toggleBtn) toggleBtn.classList.toggle('hidden', searching);
      if (!items.length) {
        const msg = searching
          ? `No projects match “${esc(projectSearch)}”`
          : 'No recent projects yet';
        tbody.innerHTML = `<tr><td colspan="4" class="sub">${msg}</td></tr>`;
        return;
      }
      tbody.innerHTML = items.map(renderProjectRow).join('');
      if (toggleBtn && !searching) toggleBtn.textContent = showAllProjects ? 'Show recent 10' : 'All projects';
    }

    function proxyBadge(s) {
      const p = s.proxy;
      if (!p) return '—';
      if (!p.enabled) return '<span class="badge">direct</span>';
      if (p.listening) return '<span class="badge ok">OK</span>';
      return '<span class="badge bad">down</span>';
    }

    function serverStatusBadge(s) {
      if (s.paused) return '<span class="badge pause">paused</span>';
      if (loadingServers.has(s.id)) return '<span class="badge run">refreshing</span>';
      const status=s.condition||(s.online?'healthy':'offline');
      return `<span class="badge ${status==='healthy'?'ok':'bad'}">${esc(status.replaceAll('_',' '))}</span> <small>${s.checked_at?relTime(s.checked_at):''}</small>`;
    }

    function versionTuple(value) {
      return String(value || '').split('.').map(n => parseInt(n, 10) || 0);
    }
    function versionNewer(a, b) {
      const x = versionTuple(a), y = versionTuple(b);
      for (let i = 0; i < Math.max(x.length, y.length); i++) {
        if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
      }
      return false;
    }
    function driftBadge(s, servers) {
      if (!s.online || s.paused) return '';
      const notes = [];
      const versions = servers.filter(x => x.online && x.version).map(x => x.version);
      const latest = versions.reduce((best, v) => (versionNewer(v, best) ? v : best), '0.0.0');
      if (s.version && latest && s.version !== latest) notes.push(`panel ${s.version} < ${latest}`);
      const oc = s.opencode || {};
      if (oc.version && oc.pinned && oc.version !== oc.pinned) notes.push(`opencode ${oc.version} ≠ ${oc.pinned}`);
      if (oc.web_version && oc.pinned && oc.web_version !== oc.pinned) notes.push(`web ${oc.web_version} ≠ ${oc.pinned}`);
      if (!notes.length) return '';
      return `<span class="badge pause" title="${esc(notes.join(' · '))}">drift</span>`;
    }
    function healthCell(s) {
      if (s.paused) return '—';
      if (!s.online) return '—';
      const h = s.health || {};
      const status = s.condition==='unknown'?'unknown':h.status || 'unknown';
      const cls = status === 'ok' ? 'ok' : status === 'warning' ? 'pause' : 'bad';
      const cert = h.certificate?.days_left;
      const disk = h.disk?.percent;
      const bits = [`<span class="badge ${cls}">${esc(status)}</span>`];
      if (cert != null) bits.push(`<span class="sub">cert ${Math.max(0, Math.round(cert))}d</span>`);
      if (disk != null) bits.push(`<span class="sub">${disk}% disk</span>`);
      return bits.join(' ');
    }

    function formatDiskSummary(sm) {
      if (!sm) return '—';
      const pct = sm.disk != null ? sm.disk + '%' : null;
      const used = sm.disk_used;
      const total = sm.disk_total;
      if (pct && used && total) return `${pct} · ${used}/${total}`;
      if (pct) return pct;
      if (used && total) return `${used}/${total}`;
      return '—';
    }

    function renderServersTable(servers) {
      const filters={'All':()=>true,'Needs attention':s=>!s.paused&&(!s.online||s.condition&&s.condition!=='healthy'||['warning','critical'].includes(s.health?.status)),
        'Offline':s=>s.condition==='offline','Sign in':s=>s.auth_required||s.error==='credential_error',
        'Backup':s=>s.health?.checks?.some(c=>c.key==='backup'&&['critical','warning'].includes(c.status)),
        'Updates':s=>s.health?.checks?.some(c=>c.key==='update'&&c.status!=='ok'),'Paused':s=>s.paused};
      const control=document.getElementById('status-filter'),selected=control.value||'All';
      control.innerHTML=Object.entries(filters).map(([k,v])=>`<option value="${k}">${k} (${servers.filter(v).length})</option>`).join('');
      control.value=selected;servers=servers.filter(filters[selected]).sort((a,b)=>Number(filters['Needs attention'](b))-Number(filters['Needs attention'](a)));
      const tbody = document.getElementById('servers-table');
      if (!servers.length) {
        tbody.innerHTML = '<tr><td colspan="11" class="sub">No servers — click Add server</td></tr>';
        return;
      }
      tbody.innerHTML = servers.map(s => {
        const sm = s.summary || {};
        const host = s.hostname ? `${esc(s.hostname)}` : '—';
        const ip = s.ip ? `<span class="sub"> · ${esc(s.ip)}</span>` : '';
        const ver = s.version ? `v${esc(s.version)}` : '—';
        const badge = serverStatusBadge(s);
        const pauseLabel = s.paused ? 'Resume' : 'Pause';
        const pauseClass = s.paused ? 'btn-primary' : 'btn-warn';
        return `<tr class="server-row${s.paused ? ' paused' : ''}${loadingServers.has(s.id) ? ' server-loading' : ''}" data-server="${esc(s.id)}">
          <td><strong>${esc(s.name)}</strong> ${badge} ${driftBadge(s, servers)}</td>
          <td>${host}${ip}<br><a class="link sub" href="${esc(s.url)}" target="_blank" rel="noopener" onclick="event.stopPropagation()">${esc(s.url)}</a></td>
          <td>${ver}</td>
          <td>${healthCell(s)}</td>
          <td>${s.paused ? '—' : (sm.cpu != null ? sm.cpu + '%' : '—')}</td>
          <td>${s.paused ? '—' : (sm.ram != null ? sm.ram + '%' : '—')}</td>
          <td>${s.paused ? '—' : formatDiskSummary(sm)}</td>
          <td>${s.paused ? '—' : (sm.disk_io != null ? sm.disk_io + '%' : '—')}</td>
          <td>${s.paused ? '—' : (sm.workers ?? 0)}</td>
          <td>${s.paused ? '—' : proxyBadge(s)}</td>
          <td>
            <span class="btn-group">
              <button class="btn btn-ghost btn-sm" type="button" data-open="${esc(s.id)}">Details</button>
              <button class="btn btn-ghost btn-sm" type="button" data-reauth="${esc(s.id)}">Re-authenticate</button>
              <button class="btn ${pauseClass} btn-sm" type="button" data-pause="${esc(s.id)}">${pauseLabel}</button>
              <button class="btn btn-danger btn-sm" type="button" data-delete="${esc(s.id)}">Delete</button>
            </span>
          </td>
        </tr>`;
      }).join('');
      tbody.querySelectorAll('.server-row').forEach(row => {
        row.addEventListener('click', (e) => {
          if (e.target.closest('button,a')) return;
          openServerModal(row.dataset.server);
        });
      });
      tbody.querySelectorAll('[data-open]').forEach(btn => {
        btn.addEventListener('click', e => { e.stopPropagation(); openServerModal(btn.dataset.open); });
      });
      tbody.querySelectorAll('[data-pause]').forEach(btn => {
        btn.addEventListener('click', e => { e.stopPropagation(); togglePauseServer(btn.dataset.pause); });
      });
      tbody.querySelectorAll('[data-delete]').forEach(btn => {
        btn.addEventListener('click', e => { e.stopPropagation(); deleteServer(btn.dataset.delete); });
      });
      tbody.querySelectorAll('[data-reauth]').forEach(btn => {
        btn.addEventListener('click', e => { e.stopPropagation(); openReauthModal(btn.dataset.reauth); });
      });
    }

    function renderServerModalProjects(s) {
      const q = normalizeSearch(projectSearch);
      const folders = (s.folders || []).filter(f => matchesProjectSearch(f.name, s.name, projectSearch));
      const rows = folders.map(f => {
        const actions = renderProjectActions(s.id, f);
        const badge = !enabled(s.id,'cursor')?'—':`<span class="badge ${f.running ? 'run' : ''}">${f.running ? 'on' : 'off'}</span>`;
        return `<tr>
          <td><div class="project-cell"><span class="btn-group">${actions}</span><span class="project-cell-name">${esc(f.name)}</span></div></td>
          <td>${esc(s.name)}</td>
          <td>${esc(f.touched_relative || f.mtime_relative || '—')}</td>
          <td>${badge}</td>
        </tr>`;
      }).join('');
      document.getElementById('server-modal-projects').innerHTML = rows
        ? `<table class="projects-table"><thead><tr><th>Project</th><th>Server</th><th>Last activity</th><th>Status</th></tr></thead><tbody>${rows}</tbody></table>`
        : (q ? `<p class="sub">No projects match “${esc(projectSearch)}”</p>` : '<p class="sub">No projects</p>');
    }

    function openServerModal(id) {
      const s = (lastSnapshot?.servers || []).find(x => x.id === id);
      if (!s) return;
      modalServer = s;
      field('copy-from').hidden=!enabled(id,'opencode');
      document.getElementById('server-modal-title').textContent = s.name;
      document.getElementById('server-modal-url').textContent = s.url + (s.ip ? ' · ' + s.ip : '');
      const sm = s.summary || {};
      document.getElementById('server-modal-metrics').innerHTML = `
        <div class="chart-box"><h3>CPU</h3><div>${sm.cpu ?? '—'}% · load ${sm.load_pct ?? '—'}%</div></div>
        <div class="chart-box"><h3>RAM</h3><div>${sm.ram ?? '—'}%</div></div>
        <div class="chart-box"><h3>Disk</h3><div>${formatDiskSummary(sm)}</div><div class="sub">IO busy: ${sm.disk_io != null ? sm.disk_io + '%' : '—'}</div></div>
        <div class="chart-box"><h3>Workers</h3><div>${sm.workers ?? 0} / ${sm.projects ?? 0} projects</div></div>`;
      renderServerModalProjects(s);
      document.getElementById('server-modal').classList.remove('hidden');
    }

    function closeServerModal() { document.getElementById('server-modal').classList.add('hidden'); modalServer = null; }
    function openServerPanel() { if (modalServer?.url) window.open(modalServer.url, '_blank'); }

    function toggleAllProjects() { showAllProjects = !showAllProjects; if (lastSnapshot) renderRecentProjects(lastSnapshot); }

    function renderSnapshot(data, fromCache = false) {
      if(modalServer){const active=data.servers?.find(s=>s.id===modalServer.id);if(active){modalServer=active;renderServerModalProjects(active);field('copy-from').hidden=active.paused||!active.online||active.features?.opencode_enabled===false;}else closeServerModal();}
      if(!lastSnapshot&&localStorage.rollout)watchRollout(localStorage.rollout);
      lastSnapshot = data;
      if (typeof sharedMetadataChanged === 'function') sharedMetadataChanged();
      renderOverview(data);
      renderRecentProjects(data);
      renderServersTable(data.servers || []);
      const stamp = data.at ? new Date(data.at).toLocaleTimeString() : new Date().toLocaleTimeString();
      document.getElementById('live').textContent = fromCache
        ? `● cached · ${stamp} · refreshing…`
        : `● live · ${stamp}`;
    }

    function loadLocalCache() {
      try {
        const raw = localStorage.getItem(CACHE_KEY);
        if (!raw) return null;
        return JSON.parse(raw);
      } catch (_) {
        return null;
      }
    }

    function saveLocalCache(data) {
      try { localStorage.setItem(CACHE_KEY, JSON.stringify(data)); } catch (_) {}
    }

    async function refreshServer(serverId, persist = false) {
      const reg = (lastSnapshot?.servers || []).find(s => s.id === serverId);
      if (reg?.paused) return null;
      loadingServers.add(serverId);
      if (lastSnapshot) renderServersTable(lastSnapshot.servers || []);
      try {
        const qs = persist ? '?persist=1' : '';
        const res = await api(`/api/fleet/server/${encodeURIComponent(serverId)}${qs}`);
        const data = await res.json();
        if (data.snapshot) {
          renderSnapshot(data.snapshot);
          saveLocalCache(data.snapshot);
        }
        return data;
      } catch (_) {
        return null;
      } finally {
        loadingServers.delete(serverId);
        if (lastSnapshot) renderServersTable(lastSnapshot.servers || []);
      }
    }

    async function syncRegistryServers() {
      try {
        const registryRes = await api('/api/servers');
        const registry = (await registryRes.json()).servers || [];
        const known = new Set((lastSnapshot?.servers || []).map(s => s.id));
        const missing = registry.filter(s => !s.paused && !known.has(s.id));
        for (const s of missing) {
          await refreshServer(s.id, true);
        }
      } catch (_) {}
    }

    let polling=false;
    async function pollFleet(){
      if(polling||document.hidden)return;
      polling=true;
      try{
        const run=async()=>{
          const last=Number(localStorage.getItem('fleet-sampled')||0);
          if(Date.now()-last<55000&&lastSnapshot){const local=loadLocalCache();if(local)renderSnapshot(local,true);return;}
          await sampleFleet();
          if(lastSnapshot)localStorage.setItem('fleet-sampled',String(Date.now()));
        };
        if(navigator.locks)await navigator.locks.request('fleet-sample',run);else await run();
      }finally{polling=false;startPoll();}
    }
    async function sampleFleet() {
      if (document.getElementById('app').classList.contains('hidden') || document.hidden) return;
      document.getElementById('live').textContent = '● refreshing…';
      try {
        if (!lastSnapshot) {
          const local = loadLocalCache();
          if (local) renderSnapshot(local, true);
          const cacheRes = await api('/api/fleet/cache');
          const cached = await cacheRes.json();
          renderSnapshot(cached, false);
          saveLocalCache(cached);
        }

        pollCount += 1;
        if (pollCount % REGISTRY_POLL_EVERY === 0) {
          await syncRegistryServers();
        }

        const servers = (lastSnapshot?.servers || []).filter(s => !s.paused);
        if (!servers.length) {
          document.getElementById('msg').textContent = '';
          startPoll();
          return;
        }

        const serverId = servers[rotateIndex % servers.length].id;
        rotateIndex += 1;
        await refreshServer(serverId, false);
        document.getElementById('msg').textContent = '';
      } catch (e) {
        if (e.message !== 'unauthorized') document.getElementById('live').textContent = '● error';
      }
      startPoll();
    }

    async function refreshNow() {
      const btn = document.getElementById('refresh-btn');
      stopPoll();
      await withButtonLoading(btn, async () => {
        document.getElementById('live').textContent = '● refreshing…';
        const res = await api('/api/fleet/snapshot');
        const data = await res.json();
        renderSnapshot(data);
        saveLocalCache(data);
        document.getElementById('msg').textContent = '';
      });
      startPoll();
    }
