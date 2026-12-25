    const HEALTH_REASON_LABELS = {
      offline: 'Server offline',
      auth_required: 'Sign-in required',
      credential_error: 'Credential error',
      permission_denied: 'Permission denied',
      registry_error: 'Registry error',
      server_unavailable: 'Server unavailable',
      disk_critical: 'Disk critically full',
      disk_warning: 'Disk space low',
      disk_unknown: 'Disk usage unavailable',
      disk_high: 'Disk space low',
      certificate_critical: 'TLS certificate expiring',
      certificate_expiring: 'TLS certificate expires soon',
      certificate_unknown: 'TLS certificate status unavailable',
      certificate_missing: 'TLS certificate status unavailable',
      opencode_unhealthy: 'OpenCode unavailable',
      workers_unavailable: 'Workers not running',
      backup_failed: 'Backup failed',
      backup_stalled: 'Backup job stalled',
      backup_incomplete: 'Backup incomplete',
      backup_warning: 'Backup needs attention',
      backup_stale: 'Backup is stale',
      backup_no_run: 'No confirmed backup',
      cpu_high: 'High sustained CPU pressure',
      memory_high: 'High memory usage',
      proxy_unavailable: 'Proxy enabled but not listening',
      missing_health: 'Health data unavailable',
      missing_checks: 'Health checks unavailable',
      unknown_health: 'Health status unknown',
      unclassified_warning: 'Unclassified warning — view details',
      paused: 'Paused',
    };
    function healthReasonLabel(code) {
      return HEALTH_REASON_LABELS[code] || 'Unclassified warning — view details';
    }
    let serverSort = (() => { try { return localStorage.getItem('fleet-server-sort') || 'name'; } catch (_) { return 'name'; } })();
    function setServerSort(value) {
      serverSort = value || 'name';
      try { localStorage.setItem('fleet-server-sort', serverSort); } catch (_) {}
      if (lastSnapshot) renderServersTable(lastSnapshot.servers || []);
    }
    function ringColor(kind, value, server) {
      const reasons = server?.health?.reasons || [];
      if (kind === 'disk') {
        if (reasons.some(r => r.code === 'disk_critical')) return 'var(--red)';
        if (reasons.some(r => r.code === 'disk_warning')) return 'var(--yellow)';
      }
      const bounds = kind === 'cpu' ? [50, 75, 90] : kind === 'io' ? [50, 75, 90] : [60, 75, 90];
      if (value >= bounds[2]) return 'var(--red)';
      if (value >= bounds[1]) return 'var(--yellow)';
      if (value >= bounds[0]) return 'var(--accent)';
      return 'var(--muted)';
    }
    function metricRing(kind, value, server, detail = '') {
      const label = kind === 'cpu' ? 'CPU' : kind === 'ram' ? 'RAM' : kind === 'io' ? 'Disk I/O busy' : 'Disk';
      if (server?.paused || typeof value !== 'number' || !Number.isFinite(value)) {
        return `<span class="metric-ring missing" role="img" aria-label="${esc(label)} unavailable" title="${esc(label)} unavailable">—</span>`;
      }
      const pct = Math.max(0, Math.min(100, value));
      const title = `${label} ${Math.round(pct)}%${detail ? ` · ${detail}` : ''}`;
      return `<span class="metric-ring" tabindex="0" role="img" aria-label="${esc(title)}" title="${esc(title)}"><span class="ring-graphic" style="--ring-pct:${pct};--ring-color:${ringColor(kind, pct, server)}"><span class="ring-center">${Math.round(pct)}%</span></span></span>`;
    }
    function diskDetail(sm) {
      const parts = [];
      if (sm?.disk_used) parts.push(`used ${sm.disk_used}`);
      if (sm?.disk_free) parts.push(`free ${sm.disk_free}`);
      if (sm?.disk_total) parts.push(`total ${sm.disk_total}`);
      return parts.join(' / ');
    }
    function healthRank(server) {
      if (server.paused) return -1;
      const severity = server.health?.severity || server.health?.status;
      if (severity === 'critical' || server.condition === 'critical' || server.condition === 'degraded') return 4;
      if (severity === 'warning' || server.condition === 'warning') return 3;
      if (severity === 'unknown' || !server.online || server.health?.stale) return 2;
      return 1;
    }
    function sortServers(servers) {
      const copy = [...servers];
      const missingLast = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
      copy.sort((a, b) => {
        if (serverSort === 'name') return String(a.name || '').localeCompare(String(b.name || '')) || String(a.id).localeCompare(String(b.id));
        if (serverSort === 'health') return healthRank(b) - healthRank(a) || String(a.name || '').localeCompare(String(b.name || '')) || String(a.id).localeCompare(String(b.id));
        const key = serverSort === 'cpu' ? 'cpu' : serverSort === 'ram' ? 'ram' : 'disk';
        const av = missingLast(a.summary?.[key]);
        const bv = missingLast(b.summary?.[key]);
        if (av === null && bv === null) return String(a.name || '').localeCompare(String(b.name || '')) || String(a.id).localeCompare(String(b.id));
        if (av === null) return 1;
        if (bv === null) return -1;
        return bv - av || String(a.name || '').localeCompare(String(b.name || '')) || String(a.id).localeCompare(String(b.id));
      });
      return copy;
    }
    function reasonLevel(group) {
      const sev = (group.servers || []).reduce((max, s) => ['critical','warning','unknown','ok'].indexOf(s.severity) < ['critical','warning','unknown','ok'].indexOf(max) ? s.severity : max, 'ok');
      return group.level === 'error' || sev === 'critical' ? 'error' : 'warn';
    }
    let selectedHealthReason = '';
    function selectHealthReason(code) { selectedHealthReason = code || ''; if (lastSnapshot) { renderOverview(lastSnapshot); renderServersTable(lastSnapshot.servers || []); } }
    function focusHealthReason(code) { selectedHealthReason = code || ''; if (lastSnapshot) { renderOverview(lastSnapshot); renderServersTable(lastSnapshot.servers || []); } }
    function renderOverview(data) {
      const ov = data.overview || {};
      const counts = ov.counts || {};
      document.getElementById('overview-stats').innerHTML = `
        <div class="stat"><div class="label">Online</div><div class="value">${ov.online ?? 0}</div></div>
        <div class="stat"><div class="label">Offline</div><div class="value">${ov.offline ?? 0}</div></div>
        ${cursorEnabled() ? `<div class="stat"><div class="label">Workers</div><div class="value">${ov.workers ?? 0}</div></div>` : ''}
        <div class="stat"><div class="label">Proxy issues</div><div class="value">${ov.proxyIssues ?? 0}</div></div>
        <div class="stat"><div class="label">Healthy</div><div class="value">${ov.healthy ?? 0}</div></div>
        <div class="stat"><div class="label">Paused</div><div class="value">${ov.paused ?? 0}</div></div>`;
      const groups = ov.reasons || [];
      const control = document.getElementById('health-reason-filter');
      if (control) {
        const selected = selectedHealthReason;
        control.innerHTML = `<option value="">All reasons (${groups.length})</option>` + groups.map(g => `<option value="${esc(g.code)}">${esc(healthReasonLabel(g.code))} (${g.count})</option>`).join('');
        control.value = groups.some(g => g.code === selected) ? selected : '';
        if (!groups.some(g => g.code === selected)) selectedHealthReason = '';
      }
      const alertsEl = document.getElementById('overview-alerts');
      if (ov.allHealthy) {
        const age = ov.sampleAt ? ` · sampled ${window.fleetRelTime ? window.fleetRelTime(ov.sampleAt) : new Date(ov.sampleAt).toLocaleTimeString()}` : '';
        alertsEl.innerHTML = `<div class="alert ok">✓ All ${ov.active || 0} servers are healthy${esc(age)}</div>`;
        return;
      }
      const visible = selectedHealthReason ? groups.filter(g => g.code === selectedHealthReason) : groups;
      if (!visible.length) {
        const msg = !ov.active ? 'No active servers observed yet' : (ov.sampleAt ? 'Health data is stale or incomplete' : 'No health observations yet');
        alertsEl.innerHTML = `<div class="alert warn">${esc(msg)}</div>`;
        return;
      }
      alertsEl.innerHTML = visible.map(g => {
        const open = Boolean(selectedHealthReason);
        return `<div class="alert health-reason ${reasonLevel(g)}" data-health-reason="${esc(g.code)}">
          <button type="button" class="reason-toggle" aria-expanded="${open}" onclick="focusHealthReason('${esc(g.code)}')">${esc(healthReasonLabel(g.code))} <span class="badge ${reasonLevel(g) === 'error' ? 'bad' : 'pause'}">${g.count}</span></button>
          <div class="reason-servers${open ? '' : ' hidden'}">${(g.servers || []).map(s => `<button type="button" class="link reason-server" data-open-server="${esc(s.id)}" onclick="openServerModal('${esc(s.id)}')">${esc(s.name)}</button>`).join(' ')}</div>
        </div>`;
      }).join('');
      if (selectedHealthReason && (ov.reasons || []).length > 1) {
        alertsEl.insertAdjacentHTML('beforeend', '<button type="button" class="btn btn-ghost btn-sm" onclick="focusHealthReason(\'\')">Show all reasons</button>');
      }
    }
    window.fleetRelTime = function(ts) {
      if (!ts) return '—';
      const sec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
      if (sec < 60) return sec + 's ago';
      if (sec < 3600) return Math.floor(sec/60) + 'm ago';
      if (sec < 86400) return Math.floor(sec/3600) + 'h ago';
      return Math.floor(sec/86400) + 'd ago';
    };

    function renderRecentProjects(data) {
      const searching = Boolean(normalizeSearch(projectSearch));
      const all = collectAllProjects(data);
      let items;
      if (searching) {
        items = all.filter(p => matchesProjectSearch(p.project, p.serverName, projectSearch));
      } else if (showAllProjects) {
        items = all;
      } else {
        items = all.slice(0, 5);
      }
      document.querySelectorAll('#recent-section [data-cursor-col]').forEach(el => el.classList.toggle('hidden', !cursorEnabled()));
      const tbody = document.getElementById('recent-projects');
      const titleEl = document.getElementById('projects-section-title');
      const hintEl = document.getElementById('project-search-hint');
      if (titleEl) titleEl.textContent = searching ? 'Search results' : (showAllProjects ? `All projects (${all.length})` : 'Recent projects');
      if (hintEl) {
        hintEl.textContent = searching
          ? `${items.length} match${items.length === 1 ? '' : 'es'} across all servers`
          : '';
      }
      const toggleBtn = document.getElementById('toggle-all-projects');
      if (toggleBtn) {
        toggleBtn.classList.toggle('hidden', searching);
        toggleBtn.textContent = showAllProjects ? 'Show recent 5' : `All projects (${all.length})`;
      }
      if (!items.length) {
        const msg = searching
          ? `No projects match “${esc(projectSearch)}”`
          : 'No recent projects yet';
        tbody.innerHTML = `<tr><td colspan="${cursorEnabled() ? 2 : 1}" class="sub">${msg}</td></tr>`;
        return;
      }
      tbody.innerHTML = items.map(renderProjectRow).join('');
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
      if (s.version && latest && versionNewer(latest, s.version)) notes.push(`panel ${s.version} < ${latest}`);
      const oc = s.opencode || {};
      if (oc.version && oc.latest && versionNewer(oc.latest, oc.version)) notes.push(`OpenCode ${oc.version} < ${oc.latest}`);
      if (oc.healthy === false && oc.version) notes.push('OpenCode unhealthy');
      if (!notes.length) return '';
      return `<span class="badge pause" title="${esc(notes.join(' · '))}">drift</span>`;
    }
    function healthCell(s) {
      if (s.paused) return '—';
      const h = s.health || {};
      const status = s.condition === 'unknown' ? 'unknown' : h.status || (s.online ? 'unknown' : 'offline');
      const reasons = Array.isArray(h.reasons) ? h.reasons.filter(r => r.code && !['update_available','paused'].includes(r.code)) : [];
      const cls = status === 'healthy' || status === 'ok' ? 'ok' : status === 'warning' ? 'pause' : 'bad';
      const label = status === 'healthy' || status === 'ok' ? 'healthy' : status;
      const codes = [...new Set(reasons.map(r => r.code))].slice(0, 3);
      const reasonText = codes.length ? codes.map(code => `<span class="sub">${esc(healthReasonLabel(code))}</span>`).join(' · ') : '';
      return `<span class="badge ${cls}">${esc(label)}</span>${reasonText ? ` <span class="health-reasons">${reasonText}</span>` : ''}${h.stale ? ' <span class="badge pause">stale</span>' : ''}`;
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
        'Updates':s=>s.health?.checks?.some(c=>c.key==='update'&&c.status!=='ok')||s.health?.updateAvailable===true,'Paused':s=>s.paused};
      const control=document.getElementById('status-filter'),selected=control.value||'All';
      control.innerHTML=Object.entries(filters).map(([k,v])=>`<option value="${k}">${k} (${servers.filter(v).length})</option>`).join('');
      control.value=selected;
      servers=servers.filter(filters[selected]);
      if (selectedHealthReason) servers=servers.filter(s=>(s.health?.reasons||[]).some(r=>r.code===selectedHealthReason));
      servers=sortServers(servers);
      const sortControl=document.getElementById('server-sort');
      if (sortControl) sortControl.value=serverSort;
      const showCursor=cursorEnabled();
      document.querySelectorAll('[data-cursor-col]').forEach(el=>el.classList.toggle('hidden', !showCursor));
      const tbody = document.getElementById('servers-table');
      const colCount = showCursor ? 10 : 9;
      if (!servers.length) {
        tbody.innerHTML = `<tr><td colspan="${colCount}" class="sub">No servers — click Add server</td></tr>`;
        return;
      }
      const latestPanel = servers.filter(s => s.online && s.version).map(s => s.version)
        .reduce((best, v) => (versionNewer(v, best) ? v : best), '0.0.0');
      tbody.innerHTML = servers.map(s => {
        const sm = s.summary || {};
        const host = s.hostname ? `${esc(s.hostname)}` : (s.ip ? esc(s.ip) : '—');
        const ip = s.hostname && s.ip ? `<span class="sub"> · ${esc(s.ip)}</span>` : '';
        const panelCanUpdate = s.online && !s.paused && s.version && (versionNewer(latestPanel, s.version) || s.health?.updateAvailable === true);
        const panelLegacy = s.version && versionNewer('1.19.3', s.version);
        const panelLatestKnown = versionNewer(latestPanel, s.version) ? ` to v${latestPanel}` : '';
        const ver = s.version ? `<span class="version-cell"><span class="version-value">v${esc(s.version)}</span>${panelCanUpdate ? `<button class="btn-version-update" type="button" data-panel-update="${esc(s.id)}"${panelLegacy ? ' data-legacy-bootstrap="1" title="Repair and upgrade this legacy panel"' : ` title="Update panel${esc(panelLatestKnown)}"`}>${panelLegacy ? 'Repair' : 'Update'}</button>` : ''}</span>` : '—';
        const oc = s.opencode || {};
        const ocCanUpdate = s.online && !s.paused && Boolean(oc.update_available || (oc.version && oc.latest && versionNewer(oc.latest, oc.version)));
        const ocVersion = oc.version ? `<span class="version-cell" title="Web ${esc(oc.web_version || 'unknown')}${oc.latest ? ` · Latest ${esc(oc.latest)}` : ''}">${oc.healthy === false ? `<span class="badge bad" title="OpenCode unhealthy">${esc(oc.version)}</span>` : `<span class="version-value">${esc(oc.version)}</span>`}${ocCanUpdate ? `<button class="btn-version-update" type="button" data-opencode-update="${esc(s.id)}" title="Update OpenCode${oc.latest ? ` to ${esc(oc.latest)}` : ''}">Update</button>` : ''}</span>` : '—';
        const badge = serverStatusBadge(s);
        const pauseLabel = s.paused ? 'Resume' : 'Pause';
        const pauseClass = s.paused ? 'btn-primary' : 'btn-warn';
        const critical = healthRank(s) >= 4;
        const freshlyRefreshed = !s.paused && Date.now() < (recentlyRefreshed.get(s.id) || 0);
        return `<tr class="server-row${s.paused ? ' paused' : ''}${critical ? ' critical' : ''}${loadingServers.has(s.id) ? ' server-loading' : ''}${freshlyRefreshed ? ' just-refreshed' : ''}" data-server="${esc(s.id)}">
          <td data-label="Server"><strong>${esc(s.name)}</strong> ${badge} ${driftBadge(s, servers)}<div class="project-sub">${host}${ip} · <a class="link" href="${esc(s.url)}" target="_blank" rel="noopener" onclick="event.stopPropagation()">panel</a></div></td>
          <td data-label="Panel">${ver}</td>
          <td data-label="OpenCode">${ocVersion}</td>
          <td data-label="Health">${healthCell(s)}</td>
          <td data-label="CPU">${metricRing('cpu', sm.cpu, s, '60s avg')}</td>
          <td data-label="RAM">${metricRing('ram', sm.ram, s)}</td>
          <td data-label="Disk">${metricRing('disk', sm.disk, s, diskDetail(sm))}</td>
          <td data-label="I/O busy">${metricRing('io', sm.disk_io, s, 'disk busy time')}</td>
          ${showCursor ? `<td data-label="Workers">${s.paused || s.features?.cursor_enabled === false ? '—' : (sm.workers ?? 0)}</td>` : ''}
          <td data-label="Actions">
            <span class="btn-group">
              <button class="btn btn-ghost btn-sm" type="button" data-open="${esc(s.id)}">Details</button>
              <details class="row-menu" onclick="event.stopPropagation()">
                <summary aria-label="More actions for ${esc(s.name)}">⋯</summary>
                <div class="menu-items">
                  <button class="btn btn-ghost btn-sm" type="button" data-reauth="${esc(s.id)}">Re-authenticate</button>
                  <button class="btn ${pauseClass} btn-sm" type="button" data-pause="${esc(s.id)}">${pauseLabel}</button>
                  <button class="btn btn-danger btn-sm" type="button" data-delete="${esc(s.id)}">Delete</button>
                </div>
              </details>
            </span>
          </td>
        </tr>`;
      }).join('');
      tbody.querySelectorAll('.server-row').forEach(row => {
        row.addEventListener('click', (e) => {
          if (e.target.closest('button,a,summary,.row-menu')) return;
          openServerModal(row.dataset.server);
        });
      });
      tbody.querySelectorAll('[data-open]').forEach(btn => {
        btn.addEventListener('click', e => { e.stopPropagation(); openServerModal(btn.dataset.open); });
      });
      tbody.querySelectorAll('[data-opencode-update]').forEach(btn => {
        btn.addEventListener('click', e => { e.stopPropagation(); if (typeof openOpencodeUpdates === 'function') openOpencodeUpdates(btn.dataset.opencodeUpdate); });
      });
      tbody.querySelectorAll('[data-panel-update]').forEach(btn => {
        btn.addEventListener('click', e => {
          e.stopPropagation();
          if (btn.dataset.legacyBootstrap === '1' && typeof bootstrapLegacyPanel === 'function') bootstrapLegacyPanel(btn.dataset.panelUpdate);
          else if (typeof openRolloutModal === 'function') openRolloutModal(btn.dataset.panelUpdate);
        });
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
      const showCursor = cursorEnabledFor(s.id);
      const folders = (s.folders || []).filter(f => matchesProjectSearch(f.name, s.name, projectSearch));
      const rows = folders.map(f => {
        const actions = renderProjectActions(s.id, f);
        const status = showCursor ? `<td><span class="badge ${f.running ? 'run' : ''}">${f.running ? 'on' : 'off'}</span></td>` : '';
        return `<tr>
          <td><div class="project-cell"><span class="btn-group">${actions}</span><span class="project-cell-name">${esc(f.name)}</span></div></td>
          <td>${esc(s.name)}</td>
          <td>${esc(f.touched_relative || f.mtime_relative || '—')}</td>
          ${status}
        </tr>`;
      }).join('');
      const headers = `<tr><th>Project</th><th>Server</th><th>Last activity</th>${showCursor ? '<th>Status</th>' : ''}</tr>`;
      const cols = showCursor ? 4 : 3;
      document.getElementById('server-modal-projects').innerHTML = rows
        ? `<table class="projects-table"><thead>${headers}</thead><tbody>${rows}</tbody></table>`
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
        <div class="chart-box"><h3>CPU</h3><div class="btn-group">${metricRing('cpu', sm.cpu, s, '60s avg')} <span>60s avg · load ${sm.load_pct ?? '—'}%</span></div></div>
        <div class="chart-box"><h3>RAM</h3><div>${metricRing('ram', sm.ram, s)}</div></div>
        <div class="chart-box"><h3>Disk</h3><div class="btn-group">${metricRing('disk', sm.disk, s, diskDetail(sm))} <span>${formatDiskSummary(sm)}</span></div></div>
        <div class="chart-box"><h3>Disk I/O busy</h3><div class="btn-group">${metricRing('io', sm.disk_io, s)} <span>time disk is busy</span></div></div>
        <div class="chart-box"><h3>Proxy</h3><div>${proxyBadge(s)}</div><div class="sub">${s.proxy?.enabled ? (s.proxy?.listening ? 'Listening' : 'Enabled but not listening') : 'Direct connection'}</div></div>
        <div class="chart-box"><h3>OpenCode</h3><div>${s.opencode?.version ? esc(s.opencode.version) : '—'} ${s.opencode?.web_version ? `<span class="sub">web ${esc(s.opencode.web_version)}</span>` : ''}</div><div class="sub">${s.opencode?.healthy ? 'Healthy' : (s.opencode?.version ? 'Needs attention' : 'Not installed')}${s.opencode?.latest ? ` · latest ${esc(s.opencode.latest)}` : ''}</div></div>
        ${cursorEnabled() ? `<div class="chart-box"><h3>Workers</h3><div>${sm.workers ?? 0} / ${sm.projects ?? 0} projects</div></div>` : ''}`;
      renderServerModalProjects(s);
      document.getElementById('server-modal').classList.remove('hidden');
    }

    function closeServerModal() { document.getElementById('server-modal').classList.add('hidden'); modalServer = null; }
    function openServerPanel() { if (modalServer?.url) window.open(modalServer.url, '_blank'); }

    function toggleAllProjects() { showAllProjects = !showAllProjects; if (lastSnapshot) renderRecentProjects(lastSnapshot); }

    function renderSnapshot(data, fromCache = false) {
      if(modalServer){const active=data.servers?.find(s=>s.id===modalServer.id);if(active){modalServer=active;renderServerModalProjects(active);field('copy-from').hidden=active.paused||!active.online||active.features?.opencode_enabled===false;}else closeServerModal();}
      if(!lastSnapshot&&getRolloutId())watchRollout(getRolloutId());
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
          markServersRefreshed([serverId]);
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
          const last=Number(localStorage.getItem(SAMPLE_KEY)||0);
          if(Date.now()-last<55000&&lastSnapshot){const local=loadLocalCache();if(local)renderSnapshot(local,true);return;}
          await sampleFleet();
          if(lastSnapshot)localStorage.setItem(SAMPLE_KEY,String(Date.now()));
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
        const selected = servers.find(s => s.id === serverId);
        rotateIndex += 1;
        if (selected) document.getElementById('live').textContent = `● refreshing ${selected.name}…`;
        await refreshServer(serverId, false);
        document.getElementById('msg').textContent = '';
      } catch (e) {
        if (e.message !== 'unauthorized') document.getElementById('live').textContent = '● error';
      }
      startPoll();
    }

    async function refreshNow() {
      const btn = document.getElementById('refresh-btn');
      if (btn?.disabled) return;
      stopPoll();
      const live = document.getElementById('live');
      const msg = document.getElementById('msg');
      if (btn) {
        btn.disabled = true;
        btn.classList.add('loading', 'spin');
        btn.setAttribute('aria-busy', 'true');
        btn.title = 'Refreshing servers…';
      }
      const targets = (lastSnapshot?.servers || []).filter(s => !s.paused).map(s => s.id);
      for (const id of targets) loadingServers.add(id);
      if (lastSnapshot) renderServersTable(lastSnapshot.servers || []);
      live.textContent = targets.length ? `● refreshing ${targets.length} server${targets.length === 1 ? '' : 's'}…` : '● refreshing…';
      msg.textContent = '';
      try {
        const res = await api('/api/fleet/snapshot');
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.error) throw new Error(data.error || 'Snapshot failed');
        renderSnapshot(data);
        saveLocalCache(data);
        const active = (data.servers || []).filter(s => !s.paused);
        const paused = (data.servers || []).filter(s => s.paused).length;
        markServersRefreshed(active.map(s => s.id));
        const healthy = active.filter(s => s.online && (s.condition === 'healthy' || s.health?.status === 'ok')).length;
        const offline = active.filter(s => !s.online).length;
        const attention = Math.max(0, active.length - healthy - offline);
        const parts = [`Refreshed ${active.length} server${active.length === 1 ? '' : 's'}`, `${healthy} healthy`];
        if (attention) parts.push(`${attention} needs attention`);
        if (offline) parts.push(`${offline} offline`);
        if (paused) parts.push(`${paused} paused skipped`);
        parts.push(new Date(data.at || Date.now()).toLocaleTimeString());
        showFleetToast(parts.join(' · '));
        msg.textContent = '';
      } catch (e) {
        if (e.message !== 'unauthorized') {
          live.textContent = '● refresh failed';
          msg.textContent = 'Refresh failed — showing last good snapshot.' + (lastSnapshot?.at ? ` Last updated ${new Date(lastSnapshot.at).toLocaleTimeString()}.` : '');
          showFleetToast('Refresh failed — showing last good snapshot.', 'bad');
        }
      } finally {
        for (const id of targets) loadingServers.delete(id);
        if (lastSnapshot) renderServersTable(lastSnapshot.servers || []);
        if (btn) {
          btn.disabled = false;
          btn.classList.remove('loading', 'spin');
          btn.removeAttribute('aria-busy');
          btn.title = 'Refresh servers';
        }
        startPoll();
      }
    }
