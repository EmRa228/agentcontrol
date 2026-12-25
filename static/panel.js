import {settingsNavigation} from './settings-nav.js';
    // Sessions are stored in an HttpOnly cookie; never keep the password client-side.
    localStorage.removeItem('agentcontrol_auth_' + location.host);
    const list = document.getElementById('list');
    const msg = document.getElementById('msg');
    const ICONS = {
      x: '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>',
      check: '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m20 6-11 11-5-5"/></svg>',
      alert: '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 9v4m0 4h.01M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z"/></svg>',
      dot: '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4" fill="currentColor" stroke="none"/></svg>',
    };
    let projectSearch = '';
    let projectFilter = 'all';
    let projectSort = 'activity';
    let connOnline = true;

    function toast(message, type = 'info', timeout = 4200) {
      let wrap = document.querySelector('.toast-wrap');
      if (!wrap) {
        wrap = document.createElement('div');
        wrap.className = 'toast-wrap';
        wrap.setAttribute('role', 'status');
        wrap.setAttribute('aria-live', 'polite');
        document.body.appendChild(wrap);
      }
      const item = document.createElement('div');
      item.className = 'toast ' + type;
      item.textContent = message;
      wrap.appendChild(item);
      setTimeout(() => item.remove(), timeout);
    }

    function setConnection(online) {
      connOnline = online;
      const el = document.getElementById('live-indicator');
      if (!el) return;
      el.classList.toggle('offline', !online);
      el.innerHTML = `${ICONS.dot}<span>${online ? 'live' : 'offline'}</span>`;
    }

    function applyTheme(name) {
      const theme = ['dark', 'light', 'nord'].includes(name) ? name : 'light';
      document.documentElement.dataset.theme = theme;
      try { localStorage.setItem('agentcontrol_theme', theme); } catch (_) {}
      const select = document.getElementById('theme-select');
      if (select) select.value = theme;
    }

    function bootTheme() {
      let saved = null;
      try { saved = localStorage.getItem('agentcontrol_theme'); } catch (_) {}
      applyTheme(saved || 'light');
      document.getElementById('theme-select')?.addEventListener('change', (e) => applyTheme(e.target.value));
      document.querySelectorAll('.modal-close-x').forEach((btn) => { btn.innerHTML = ICONS.x; });
      setConnection(true);
    }
    let busy = false;
    let setupNeedsPassword = false;
    let setupNeedsApiKey = false;
    let refreshTimer = null;
    let history = [];
    let lastSystem = null;
    let cpuCores = 1;
    let netPeak = 1024;
    let modalOpen = false;
    let expandedDocker = new Set();
    let lastFoldersJson = '';
    let ctxProjectName = null;
    let longPressTimer = null;
    let longPressRow = null;

    async function apiFetch(url, opts = {}) {
      opts.headers = { ...(opts.headers || {}) };
      opts.credentials = opts.credentials || 'same-origin';
      const res = await fetch(url, opts);
      if (res.status === 401) { location.replace('/'); throw new Error('unauthorized'); }
      if (res.status === 403) {
        const data = await res.json().catch(() => ({}));
        if (data.needs_password) { showSetup(); throw new Error('setup'); }
        throw new Error('forbidden');
      }
      return res;
    }

    function showSetup() {
      document.getElementById('setup-gate').classList.remove('hidden');
      document.getElementById('app').classList.add('hidden');
    }


    async function showApp() {
      document.getElementById('setup-gate').classList.add('hidden');
      document.getElementById('app').classList.remove('hidden');
      if (!refreshTimer) refreshTimer = setInterval(refreshAll, 2000);
      await loadSettingsPanel();
      refreshAll();
      if (!featureFlags.opencode_enabled) { hideOpencodeStatus(); renderOpencodeUpdateBanner(null); }
      else checkOpencodeUpdate();
      checkAndApplyUpdate(false);
      const url = new URL(location.href);
      const project = url.searchParams.get('opencode');
      if (project) {
        url.searchParams.delete('opencode');
        window.history.replaceState(null, '', url);
        openOpencodeProject(project, true);
      }
    }

    function updatePageTitle(sys) {
      const host = window.location.hostname || '';
      const hn = sys?.hostname || document.querySelector('meta[name=ac-hostname]')?.content || '';
      const ip = sys?.ip || document.querySelector('meta[name=ac-ip]')?.content || '';
      const workers = sys?.panel?.running_workers ?? 0;
      const parts = [host, hn];
      if (ip) parts.push(ip);
      parts.push(workers + 'w');
      document.title = parts.join(' · ') + ' | AgentControl';
    }

    async function checkAndApplyUpdate(apply = false) {
      const banner = document.getElementById('update-banner');
      const btn = document.getElementById('panel-update-btn');
      const restoreButton = () => {
        if (!btn) return;
        btn.disabled = false;
        btn.classList.remove('loading');
      };
      try {
        const res = await apiFetch('/api/update/check');
        const data = await res.json();
        const localV = data.local?.version || '?';
        const remoteV = data.remote?.version || '';
        if (btn) {
          btn.textContent = data.update_available ? `↑ v${remoteV}` : '⟳';
          btn.classList.toggle('update', !!data.update_available);
        }
        if(data.error)throw Error("Could not check panel release");
        if (!data.update_available) {
          if (apply) {
            banner.classList.remove('hidden');
            banner.textContent = `Panel is up to date (v${localV}).`;
            setTimeout(() => banner.classList.add('hidden'), 4000);
          }
          return;
        }
        banner.classList.remove('hidden');
        if (!apply) {
          banner.innerHTML = `Panel v${localV} → v${remoteV} available. <button class="btn btn-sm btn-primary" type="button" data-action="checkAndApplyUpdate" data-arg="1">Update now</button>`;
          return;
        }
        if (!confirm('Update and restart this panel? Active sessions may be interrupted briefly.')) return;
        const previousLabel = btn ? btn.textContent : '';
        if (btn) { btn.disabled = true; btn.classList.add('loading'); btn.textContent = 'Updating…'; }
        banner.textContent = remoteV
          ? `Downloading v${remoteV} from GitHub and updating…`
          : 'Checking GitHub for updates…';
        const response=await apiFetch('/api/update/apply',{method:'POST'});
        const payload=await response.json().catch(()=>({}));
        if(!response.ok)throw Error(payload.error||payload.code||`Update not started (HTTP ${response.status})`);
        const start = Date.now();
        while (Date.now() - start < 180000) {
          await new Promise(r => setTimeout(r, 3000));
          try {
            const health = await fetch('/health');
            if (health.ok) {
              const h = await health.json();
              if (h.version === remoteV) {
                banner.textContent = `Updated to v${remoteV} — reloading…`;
                location.reload();
                return;
              }
            }
          } catch (_) {}
          try {
            const st = await apiFetch('/api/update/status');
            const status = await st.json();
            if (!status.in_progress && status.runtime_version === remoteV) {
              location.reload();
              return;
            }
          } catch (_) {}
        }
        banner.textContent = 'Update is taking longer than expected — check /var/lib/agentcontrol/update.log';
        if (btn) btn.textContent = previousLabel;
      } catch (e) {
        if (e.message !== 'unauthorized' && e.message !== 'setup') {
          banner.classList.remove('hidden');
          banner.textContent = 'Update check failed: ' + (e.message || 'unknown');
        }
      } finally {
        restoreButton();
      }
    }

    async function submitSetup() {
      const errEl = document.getElementById('setup-error');
      errEl.textContent = '';
      try {
        const key = document.getElementById('setup-api-key').value.trim();
        const res = await apiFetch('/api/setup/api-key', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ api_key: key, setup_token: new URLSearchParams(location.search).get('setup') || '' }),
        });
        const data = await res.json();
        if (!res.ok) { errEl.textContent = data.error || 'Failed'; return; }
        showApp();
      } catch (e) {
        if (e.message !== 'unauthorized') errEl.textContent = 'Setup failed';
      }
    }


    async function boot() {
      const st = await (await apiFetch('/api/setup/status')).json();
      if (st.needs_api_key) { showSetup(); return; }
      showApp();
    }

    function healthLevel(pct, loadMode) {
      if (loadMode) {
        if (pct >= 100) return 'bad';
        if (pct >= 70) return 'warn';
        return 'ok';
      }
      if (pct >= 90) return 'bad';
      if (pct >= 75) return 'warn';
      return 'ok';
    }

    function statusIcon(level) {
      return level === 'bad' ? ICONS.x : level === 'warn' ? ICONS.alert : ICONS.check;
    }

    function applyStatus(metricId, statusId, level) {
      const card = document.getElementById(metricId);
      const st = document.getElementById(statusId);
      if (card) card.className = 'metric ' + level;
      if (st) { st.className = 'status ' + level; st.innerHTML = statusIcon(level); }
    }

    function pctClass(p) { return p >= 90 ? 'bad' : p >= 75 ? 'warn' : ''; }

    function fmtNetRate(v) {
      if (v >= 1073741824) return (v / 1073741824).toFixed(1) + ' G';
      if (v >= 1048576) return (v / 1048576).toFixed(1) + ' M';
      if (v >= 1024) return (v / 1024).toFixed(0) + ' K';
      return String(Math.round(v));
    }

    function fmtChartVal(v, percentMode) {
      return percentMode ? Math.round(v) + '%' : fmtNetRate(v);
    }

    function niceNetMax(peak) {
      const steps = [1024, 10240, 102400, 1048576, 10485760, 104857600, 1073741824, 10737418240];
      for (const s of steps) if (peak <= s) return s;
      return Math.ceil(peak * 1.2);
    }

    // Size the backing store to the real CSS box (crisp on HiDPI).
    // Returns null when the canvas is hidden (e.g. modal closed) and already
    // has a cached size — keep the last bitmap instead of blanking it.
    function sizeCanvas(c, fallbackH) {
      const dpr = window.devicePixelRatio || 1;
      const rect = c.getBoundingClientRect();
      let cssW = rect.width, cssH = rect.height;
      if (cssW < 10) {
        if (c.dataset.w) return null;
        cssW = 560; cssH = fallbackH;
      }
      c.dataset.w = cssW; c.dataset.h = cssH;
      const bw = Math.round(cssW * dpr), bh = Math.round(cssH * dpr);
      if (c.width !== bw || c.height !== bh) { c.width = bw; c.height = bh; }
      const ctx = c.getContext('2d');
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      return { ctx, w: cssW, h: cssH };
    }

    function drawGrid(ctx, x0, innerW, y0, innerH, max, percentMode, labelEvery = 1) {
      ctx.strokeStyle = 'rgba(139,147,167,.16)';
      ctx.lineWidth = 1;
      ctx.fillStyle = 'rgba(139,147,167,.95)';
      ctx.font = '10px ui-monospace, SFMono-Regular, Menlo, monospace';
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      [0, .25, .5, .75, 1].forEach((frac, i) => {
        if (i % labelEvery) return;
        const y = y0 + innerH - frac * innerH;
        ctx.beginPath();
        ctx.moveTo(x0, y);
        ctx.lineTo(x0 + innerW, y);
        ctx.stroke();
        ctx.fillText(fmtChartVal(frac * max, percentMode), x0 - 6, y);
      });
    }

    function plotLine(ctx, values, x0, innerW, y0, innerH, max, color, dashed) {
      if (!values.length) return;
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.6;
      ctx.lineJoin = 'round';
      ctx.setLineDash(dashed ? [4, 3] : []);
      ctx.beginPath();
      values.forEach((v, i) => {
        const x = x0 + (i / Math.max(values.length - 1, 1)) * innerW;
        const y = y0 + innerH - (Math.min(v, max) / max) * innerH;
        i ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
      });
      ctx.stroke();
      ctx.setLineDash([]);
    }

    function drawLastValueLabel(ctx, values, x0, innerW, y0, innerH, max, color, percentMode) {
      if (!values.length) return;
      const last = values[values.length - 1];
      const y = y0 + innerH - (Math.min(last, max) / max) * innerH;
      ctx.fillStyle = color;
      ctx.font = 'bold 10px ui-monospace, SFMono-Regular, Menlo, monospace';
      ctx.textAlign = 'right';
      ctx.textBaseline = 'bottom';
      ctx.fillText(fmtChartVal(last, percentMode), x0 + innerW - 2, y - 3);
    }

    function drawSparkline(canvasId, series, opts = {}) {
      const c = document.getElementById(canvasId);
      if (!c) return;
      const size = sizeCanvas(c, 46);
      if (!size) return;
      const { ctx, w, h } = size;
      ctx.clearRect(0, 0, w, h);
      const padL = 34, padR = 3;
      const x0 = padL, innerW = w - padL - padR, y0 = 4, innerH = h - 8;
      if (innerW < 20) return;
      const max = opts.max ?? 100;
      drawGrid(ctx, x0, innerW, y0, innerH, max, opts.percent !== false, 2);
      const list = Array.isArray(series[0]) ? series : [series];
      const colors = opts.colors || ['#5b8cff'];
      const dashed = opts.dashed || [];
      list.forEach((values, idx) => {
        if (!values.length) return;
        plotLine(ctx, values, x0, innerW, y0, innerH, max, colors[idx] || colors[0], dashed[idx]);
        drawLastValueLabel(ctx, values, x0, innerW, y0, innerH, max, colors[idx] || colors[0], opts.percent !== false);
      });
    }

    const chartState = {};

    function fmtTimeTick(t) {
      if (!t || !isFinite(t)) return '';
      const d = new Date(t * 1000);
      const now = new Date();
      const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
      if (d.toDateString() === now.toDateString()) return hm;
      return `${String(d.getDate()).padStart(2, '0')} ${d.toLocaleString('en', { month: 'short' })} ${hm}`;
    }

    function drawXAxis(ctx, x0, innerW, y0, innerH, ts) {
      if (!ts || ts.length < 2) return;
      const n = 4;
      ctx.fillStyle = 'rgba(139,147,167,.95)';
      ctx.font = '9px ui-monospace, SFMono-Regular, Menlo, monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      for (let k = 0; k < n; k++) {
        const i = Math.round(k * (ts.length - 1) / (n - 1));
        if (!isFinite(ts[i])) continue;
        const x = x0 + (i / (ts.length - 1)) * innerW;
        const px = k === 0 ? x0 + 26 : k === n - 1 ? x0 + innerW - 26 : Math.min(Math.max(x, x0 + 26), x0 + innerW - 26);
        const label = fmtTimeTick(ts[i]);
        if (label) ctx.fillText(label, px, y0 + innerH + 8);
      }
    }

    function drawRightAxis(ctx, x0, innerW, y0, innerH, max, color) {
      ctx.fillStyle = color;
      ctx.font = '10px ui-monospace, SFMono-Regular, Menlo, monospace';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      [0, .25, .5, .75, 1].forEach((frac) => {
        const y = y0 + innerH - frac * innerH;
        ctx.fillText(Math.round(frac * max) + '%', x0 + innerW + 6, y);
      });
    }

    function renderChart(c, state, hoverIdx) {
      const size = sizeCanvas(c, 200);
      if (!size) return;
      const { ctx, w, h } = size;
      const padL = 46, padR = state.rightAxis ? 54 : 8;
      const x0 = padL, innerW = w - padL - padR, y0 = 8, innerH = h - 32;
      if (innerW < 30 || innerH < 20) return;
      const { max, percent, list, colors, dashed } = state;
      ctx.clearRect(0, 0, w, h);
      drawGrid(ctx, x0, innerW, y0, innerH, max, percent);
      if (state.rightAxis) drawRightAxis(ctx, x0, innerW, y0, innerH, max, state.rightAxis.color);
      list.forEach((values, idx) => {
        if (!values.length) return;
        const color = colors[idx] || colors[0];
        if (!dashed[idx]) {
          ctx.fillStyle = color + '22';
          ctx.beginPath();
          values.forEach((v, i) => {
            const x = x0 + (i / Math.max(values.length - 1, 1)) * innerW;
            const y = y0 + innerH - (Math.min(v, max) / max) * innerH;
            i ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
          });
          ctx.lineTo(x0 + innerW, y0 + innerH);
          ctx.lineTo(x0, y0 + innerH);
          ctx.closePath();
          ctx.fill();
        }
        plotLine(ctx, values, x0, innerW, y0, innerH, max, color, dashed[idx]);
      });
      drawXAxis(ctx, x0, innerW, y0, innerH, state.ts);
      if (hoverIdx >= 0 && state.ts && state.ts.length > 1) {
        const x = x0 + (hoverIdx / (state.ts.length - 1)) * innerW;
        ctx.strokeStyle = 'rgba(139,147,167,.55)';
        ctx.lineWidth = 1;
        ctx.setLineDash([4, 4]);
        ctx.beginPath(); ctx.moveTo(x, y0); ctx.lineTo(x, y0 + innerH); ctx.stroke();
        ctx.setLineDash([]);
        list.forEach((values, idx) => {
          if (hoverIdx >= values.length) return;
          const color = colors[idx] || colors[0];
          const y = y0 + innerH - (Math.min(values[hoverIdx], max) / max) * innerH;
          ctx.fillStyle = color;
          ctx.beginPath();
          ctx.arc(x, y, 3.2, 0, Math.PI * 2);
          ctx.fill();
          ctx.strokeStyle = '#0d1016';
          ctx.lineWidth = 1.5;
          ctx.stroke();
        });
      }
    }

    function showChartTooltip(c, state, idx, mx, my) {
      const box = c.closest('.chart-box');
      const tt = box?.querySelector('.chart-tooltip');
      if (!tt) return;
      const rows = state.list.map((values, i) => {
        if (idx >= values.length) return '';
        const color = state.colors[i] || state.colors[0];
        return `<div><i style="background:${color}"></i>${esc(state.names[i] || 'S' + (i + 1))}: <b>${fmtChartVal(values[idx], state.percent)}</b></div>`;
      }).join('');
      const time = state.ts?.[idx] ? new Date(state.ts[idx] * 1000).toLocaleString() : '';
      tt.innerHTML = `<div class="tt-time">${esc(time)}</div>${rows}`;
      tt.style.display = 'block';
      const bw = box.clientWidth, bh = box.clientHeight;
      let left = mx + 14, top = my + 14;
      if (left + tt.offsetWidth > bw - 6) left = mx - tt.offsetWidth - 14;
      if (top + tt.offsetHeight > bh - 6) top = my - tt.offsetHeight - 14;
      tt.style.left = Math.max(4, left) + 'px';
      tt.style.top = Math.max(4, top) + 'px';
    }

    function bindChartHover(canvasId, c) {
      if (c.dataset.chartBound) return;
      c.dataset.chartBound = '1';
      c.addEventListener('mousemove', (e) => {
        const state = chartState[canvasId];
        if (!state || !state.ts || state.ts.length < 2) return;
        const rect = c.getBoundingClientRect();
        const padL = 46, padR = state.rightAxis ? 54 : 8;
        const innerW = rect.width - padL - padR;
        if (innerW <= 0) return;
        const raw = (e.clientX - rect.left - padL) / innerW * (state.ts.length - 1);
        const idx = Math.max(0, Math.min(state.ts.length - 1, Math.round(raw)));
        renderChart(c, state, idx);
        showChartTooltip(c, state, idx, e.clientX - rect.left, e.clientY - rect.top);
      });
      c.addEventListener('mouseleave', () => {
        const state = chartState[canvasId];
        if (!state) return;
        renderChart(c, state, -1);
        const tt = c.closest('.chart-box')?.querySelector('.chart-tooltip');
        if (tt) tt.style.display = 'none';
      });
    }

    function drawChart(canvasId, series, opts = {}) {
      const c = document.getElementById(canvasId);
      if (!c) return;
      const list = Array.isArray(series[0]) ? series : [series];
      chartState[canvasId] = {
        list, ts: opts.ts || null, max: opts.max ?? 100, percent: opts.percent !== false,
        colors: opts.colors || ['#5b8cff'], dashed: opts.dashed || [],
        names: opts.names || [], rightAxis: opts.rightAxis || null,
      };
      bindChartHover(canvasId, c);
      renderChart(c, chartState[canvasId], -1);
    }

    function netMax(values) {
      const peak = values.length ? Math.max(...values) : 0;
      return niceNetMax(peak);
    }

    function renderShareBars(cpuShare, memShare) {
      return `<div class="share-bars">
        <div class="share-row"><span>CPU</span><div class="bar"><i class="${pctClass(cpuShare)}" style="width:${Math.min(cpuShare,100)}%"></i></div><span class="pct">${cpuShare.toFixed(1)}%</span></div>
        <div class="share-row"><span>RAM</span><div class="bar"><i class="${pctClass(memShare)}" style="width:${Math.min(memShare,100)}%;background:var(--green)"></i></div><span class="pct">${memShare.toFixed(1)}%</span></div>
      </div>`;
    }

    function renderDockerGroups(docker) {
      if (!docker.available) return '<div class="full" style="color:var(--muted)">Docker not installed</div>';
      const groups = docker.groups || [];
      if (!groups.length) return '<div class="full" style="color:var(--muted)">No running containers</div>';
      const totals = docker.totals || {};
      const head = `<div class="full docker-totals">Docker total: <strong>${(totals.cpu_percent||0).toFixed(1)}% CPU</strong> · <strong>${totals.mem_human||'0 B'} RAM</strong> — shares below are % of all Docker usage</div>`;
      const body = groups.map(g => {
        const open = expandedDocker.has(g.id) ? ' open' : '';
        const chev = expandedDocker.has(g.id) ? '▾' : '▸';
        const kind = g.type === 'compose' ? `compose · ${g.container_count} containers` : 'standalone';
        const items = (g.containers || []).map(c => `
          <div class="docker-item">
            <div class="docker-item-name">${esc(c.service || c.name)}</div>
            ${renderShareBars(c.cpu_share || 0, c.mem_share || 0)}
            <div style="font-size:.62rem;color:var(--muted);margin-top:4px">${c.cpu_percent.toFixed(1)}% host CPU · ${c.mem_usage}</div>
          </div>`).join('');
        return `<div class="docker-group${open}" data-docker-group="${esc(g.id)}">
          <div class="docker-group-head" data-docker-toggle="${esc(g.id)}">
            <div>
              <div class="docker-group-title">${esc(g.label)} <span class="docker-group-chevron">${chev}</span></div>
              <div class="docker-group-sub">${kind}</div>
              ${renderShareBars(g.cpu_share || 0, g.mem_share || 0)}
            </div>
            <div class="docker-group-pct"><strong>${g.cpu_share.toFixed(1)}%</strong> CPU<br><strong>${g.mem_share.toFixed(1)}%</strong> RAM</div>
          </div>
          <div class="docker-group-body">${items}</div>
        </div>`;
      }).join('');
      return `<div class="full docker-list">${head}${body}</div>`;
    }

    function toggleDockerGroup(id) {
      if (expandedDocker.has(id)) expandedDocker.delete(id); else expandedDocker.add(id);
      document.querySelectorAll('.docker-group').forEach(el => {
        const gid = el.dataset.dockerGroup;
        const open = expandedDocker.has(gid);
        el.classList.toggle('open', open);
        const chev = el.querySelector('.docker-group-chevron');
        if (chev) chev.textContent = open ? '▾' : '▸';
      });
    }

    function sbUpdate(id, stId, lvl, val, sub) {
      const card = document.getElementById(id);
      if (card) card.className = (card.dataset.cls || 'sb-metric') + ' ' + lvl;
      const st = document.getElementById(stId);
      if (st) { st.className = 'status ' + lvl; st.innerHTML = statusIcon(lvl); }
      const txt = document.getElementById(id + '-txt');
      if (txt) {
        const label = lvl === 'bad' ? 'Critical' : lvl === 'warn' ? 'Warning' : 'OK';
        txt.textContent = label;
        txt.className = 'sb-status' + (lvl === 'ok' ? '' : ' ' + lvl);
      }
      const v = document.getElementById(id + '-val');
      if (v) v.textContent = val;
      const s = document.getElementById(id + '-sub');
      if (s) s.textContent = sub;
    }

    function infoBar(label, pct, text) {
      const cls = pctClass(pct);
      const w = Math.min(Math.max(pct, 0), 100);
      return `<div class="info-bar full"><span class="ib-label">${esc(label)}</span><div class="ib-track"><i class="${cls}" style="width:${w}%"></i><span class="ib-text">${esc(text)}</span></div></div>`;
    }

    function renderSystem(s) {
      lastSystem = s;
      cpuCores = s.cpu.cores;
      const loadPct = s.cpu.load_percent;
      const cpuLvl = healthLevel(s.cpu.percent, false);
      const ramLvl = healthLevel(s.memory.percent, false);
      const diskLvl = healthLevel(s.disk_root.percent, false);
      const swapPct = s.memory.swap_percent;
      const swapLvl = swapPct != null ? healthLevel(swapPct, false) : 'ok';

      sbUpdate('sb-cpu', 'st-cpu', cpuLvl, `${s.cpu.percent}%`, `${s.cpu.cores}c · 60s avg · load ${loadPct}%`);
      sbUpdate('sb-ram', 'st-ram', ramLvl, `${s.memory.percent}%`, `${s.memory.used_human}/${s.memory.total_human}`);
      sbUpdate('sb-disk', 'st-disk', diskLvl, `${s.disk_root.percent}%`, `${s.disk_root.used_human}/${s.disk_root.total_human}`);
      sbUpdate('sb-swap', 'st-swap', swapLvl, swapPct != null ? `${swapPct}%` : '—',
        swapPct != null ? `${s.memory.swap_used_human || '—'} used` : 'none');
      sbUpdate('sb-net', 'st-net', 'ok', `↓${s.network.rx_rate_human}`, `↑${s.network.tx_rate_human}`);

      document.getElementById('charts-grid')?.classList.remove('loading');

      const cpuHist = history.map(p => p.cpu);
      const loadHist = history.map(p => p.load_pct ?? 0);
      const ramHist = history.map(p => p.ram);
      const diskHist = history.map(p => p.disk);
      const swapHist = history.map(p => p.swap ?? 0);
      const netHist = history.map(p => p.net ?? 0);
      const ioHist = history.map(p => p.io_busy ?? 0);
      const tsHist = history.map(p => p.ts ?? p.t);
      netPeak = netMax(netHist);

      drawSparkline('spark-cpu', [cpuHist.slice(-30), loadHist.slice(-30)], {
        max: 100, percent: true, colors: ['#5b8cff', '#f0a060'], dashed: [false, true],
      });
      drawSparkline('spark-ram', ramHist.slice(-30), { max: 100, percent: true, colors: ['#3dd68c'] });
      drawSparkline('spark-disk', diskHist.slice(-30), { max: 100, percent: true, colors: ['#e8c468'] });
      drawSparkline('spark-swap', swapHist.slice(-30), { max: 100, percent: true, colors: ['#c678dd'] });
      drawSparkline('spark-net', netHist.slice(-30), { max: netPeak, percent: false, colors: ['#9b8cff'] });

      drawChart('chart-cpu', [cpuHist, loadHist], {
        max: 100, percent: true, colors: ['#5b8cff', '#f0a060'], dashed: [false, true],
        names: ['CPU', 'Load'], rightAxis: { color: '#f0a060' }, ts: tsHist,
      });
      drawChart('chart-ram', ramHist, { max: 100, percent: true, colors: ['#3dd68c'], names: ['RAM'], ts: tsHist });
      drawChart('chart-disk', [diskHist, ioHist], {
        max: 100, percent: true, colors: ['#e8c468', '#f07178'], dashed: [false, true],
        names: ['Disk', 'IO busy'], ts: tsHist,
      });
      drawChart('chart-swap', swapHist, { max: 100, percent: true, colors: ['#c678dd'], names: ['Swap'], ts: tsHist });
      drawChart('chart-net', netHist, { max: netPeak, percent: false, colors: ['#9b8cff'], names: ['Net'], ts: tsHist });

      const dockerSummary = s.sampling?.docker?.stale ? 'Last sample stale · retrying' : s.docker.available
        ? `${s.docker.running} running / ${s.docker.total} total · v${s.docker.version || '?'}`
        : 'Docker not installed';

      const workerTotal = s.panel.total_workers ?? null;
      const workerPct = workerTotal ? Math.round(s.panel.running_workers / workerTotal * 100) : null;
      const mem = s.memory;

      document.getElementById('server-detail-grid').innerHTML = `
        <div class="full"><strong>${esc(s.hostname)}</strong> · ${esc(s.ip)}</div>
        <div class="full">${esc(s.os)} · kernel ${esc(s.kernel)}</div>
        <div class="full"><span>Uptime:</span> ${esc(s.uptime_human)}</div>
        <div class="full"><span>Network:</span> ↓ ${s.network.rx_rate_human} · ↑ ${s.network.tx_rate_human}</div>
        <div class="full"><span>Agent CLI:</span> ${esc(s.agent.version || 'not installed')}</div>
        ${infoBar('RAM', mem.percent, `${mem.used_human} / ${mem.total_human} · ${mem.percent}%`)}
        ${swapPct != null ? infoBar('Swap', swapPct, `${mem.swap_used_human || '—'} used · ${swapPct}%`) : ''}
        ${infoBar('Disk /', s.disk_root.percent, `${s.disk_root.used_human} / ${s.disk_root.total_human} · ${s.disk_root.free_human} free`)}
        ${s.disk_scan_root ? infoBar('Disk ' + s.panel.scan_root, s.disk_scan_root.percent, `${s.disk_scan_root.used_human} / ${s.disk_scan_root.total_human}`) : ''}
        ${infoBar('Load', loadPct, `${s.cpu.load_1} / ${s.cpu.load_5} / ${s.cpu.load_15} · ${loadPct}% of ${s.cpu.cores} cores`)}
        ${workerTotal ? infoBar('Workers', workerPct, `${s.panel.running_workers} active / ${workerTotal}`) : `<div class="full"><span>Workers:</span> ${s.panel.running_workers} active</div>`}
        <div class="full section-title" style="margin-top:8px">Docker · ${esc(dockerSummary)}</div>
        ${renderDockerGroups(s.docker)}
        <div class="full" style="color:var(--muted);font-size:.72rem;margin-top:6px">History: ${history.length} samples · refreshes every 2s</div>`;
    }

    function openMetricsModal() {
      const range = document.getElementById('chart-range');
      if (range) range.value = chartRange;
      document.getElementById('metrics-modal').classList.remove('hidden');
      document.getElementById('server-details').classList.add('open');
      requestAnimationFrame(redrawCharts);
    }
    function closeMetricsModal() { document.getElementById('metrics-modal').classList.add('hidden'); }
    function openSettingsModal() {
      document.getElementById('settings-modal').classList.remove('hidden');
      loadSettingsPanel();
    }
    function closeSettingsModal() { document.getElementById('settings-modal').classList.add('hidden'); }

    let featureFlags = { cursor_enabled: false, opencode_enabled: false };
    let opencodeHeaderInfo = null;
    let flagRevision = 0, savingFlag = false, currentFolders = [], refreshing = false;
    function renderOpencodeHeader(data) {
      if (data) opencodeHeaderInfo = data;
      const el = document.getElementById('opencode-header-version');
      if (!el) return;
      el.classList.toggle('hidden', !featureFlags.opencode_enabled);
      if (!featureFlags.opencode_enabled || !opencodeHeaderInfo) return;
      const version = opencodeHeaderInfo.running || opencodeHeaderInfo.installed || '';
      el.textContent = version ? ` · OpenCode v${version}` : ' · OpenCode —';
    }
    function applyFlags(flags) {
      if (!flags || typeof flags.cursor_enabled !== 'boolean' || typeof flags.opencode_enabled !== 'boolean') return;
      const changed = Object.keys(featureFlags).some(k => flags[k] !== featureFlags[k]);
      for (const k of Object.keys(featureFlags)) {
        featureFlags[k] = flags[k];
        document.querySelector(`[data-feature-flag="${k}"]`).checked = flags[k];
        document.body.classList.toggle(k.split('_')[0] + '-off', !flags[k]);
      }
      if (!changed) return;
      renderOpencodeHeader();
      if (!flags.cursor_enabled) {
        pendingAgentUrl = null;
        projectFilter = 'all';
      }
      lastFoldersJson = '';
      if (currentFolders.length) renderFolders(currentFolders);
    }
    document.addEventListener('change', e => {
      const key = e.target.dataset.featureFlag;
      if (Object.hasOwn(featureFlags, key)) setFeatureFlag(key, e.target.checked);
    });
    let netRouteState = { bridge: false, pool: false };

    function openSessionsModal() {
      document.getElementById('sessions-modal').classList.remove('hidden');
      refreshSessionsStatus();
    }
    function closeSessionsModal() { document.getElementById('sessions-modal').classList.add('hidden'); }
    function openCursorModal() {
      document.getElementById('cursor-modal').classList.remove('hidden');
      loadSettingsPanel();
    }
    function closeCursorModal() { document.getElementById('cursor-modal').classList.add('hidden'); }
    function openOpencodeModal() {
      document.getElementById('opencode-modal').classList.remove('hidden');
      loadSettingsPanel();
    }
    function closeOpencodeModal() { document.getElementById('opencode-modal').classList.add('hidden'); }

    async function setFeatureFlag(key, value) {
      if (savingFlag) return;
      const toggles = document.querySelectorAll('[data-feature-flag]');
      const count = currentFolders.filter(x => x.running).length;
      if (!value && document.getElementById('setup-gate').classList.contains('hidden') && !confirm(key === 'cursor_enabled' ? `${count} running workers will continue. Enable Cursor again to manage them.` : 'Active sessions will continue. Hide OpenCode actions?')) {
        applyFlags(featureFlags); return;
      }
      savingFlag = true; flagRevision++;
      toggles.forEach(t => t.disabled = true);
      const error = document.getElementById('flags-error');
      error.textContent = 'Saving…';
      try {
        const res = await apiFetch('/api/settings/flags', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({[key]:value}) });
        const data = await res.json();
        if (!res.ok || data[key] !== value) throw Error('Save failed');
        applyFlags(data);
        error.textContent = 'Saved';
        if (key === 'opencode_enabled' && !value) {
          hideOpencodeStatus();
          renderOpencodeUpdateBanner(null);
        }
        if (value) {
          document.getElementById(key.split('_')[0]+'-modal').open = true;
          queueMicrotask(loadSettingsPanel);
        }
        return true;
      } catch (_) {
        applyFlags(featureFlags);
        error.textContent = 'Could not save. Please retry.';
        toast(error.textContent, 'error');
      } finally {
        flagRevision++; savingFlag = false;
        toggles.forEach(t => t.disabled = false);
      }
    }

    function renderNetRouteSeg() {
      const seg = document.getElementById('net-route-seg');
      if (!seg) return;
      const active = netRouteState.bridge ? 'bridge' : (netRouteState.pool ? 'pool' : 'direct');
      seg.querySelectorAll('button').forEach((b) => {
        b.classList.toggle('active', b.dataset.route === active);
      });
      const labels = {
        direct: 'Direct — workers connect to Cursor/edge without a proxy.',
        bridge: 'Edge bridge — workers stream through the configured TLS bridge.',
        pool: 'Proxy pool — workers use the local xray proxy pool.',
      };
      const status = document.getElementById('net-route-status');
      if (status) {
        status.textContent = labels[active];
        status.className = 'api-key-hint' + (active === 'direct' ? '' : ' ok');
      }
    }

    function openProxyModal() {
      document.getElementById('proxy-modal').classList.remove('hidden');
      refreshPoolStatus();
    }
    function closeProxyModal() { document.getElementById('proxy-modal').classList.add('hidden'); }

    function renderPoolStatus(data) {
      const enabled = data.enabled;
      const pill = document.getElementById('toolbar-proxy-pill');
      netRouteState.pool = !!enabled;
      if (pill) {
        pill.textContent = netRouteState.bridge ? 'Route: bridge'
          : (enabled ? 'Proxy: pool' : 'Proxy: direct');
      }
      renderNetRouteSeg();
      document.getElementById('pool-enabled').checked = !!enabled;
      const subs = data.subscriptions || [];
      const subList = document.getElementById('pool-sub-list');
      if (subList) {
        subList.innerHTML = subs.length ? subs.map(s => {
          const err = s.last_error ? `<span style="color:var(--red)">${esc(s.last_error)}</span>` : '';
          const count = s.last_link_count != null ? `${s.last_link_count} links` : '—';
          const fetched = s.last_fetch_at ? new Date(s.last_fetch_at).toLocaleString() : 'never';
          return `<div class="pool-item"><span><strong>${esc(s.name || s.id)}</strong><br><span style="color:var(--muted)">${esc(s.url_preview || '')}</span></span><span>${count}<br>${fetched}${err ? '<br>' + err : ''}</span></div>`;
        }).join('') : '<p class="settings-note">No subscriptions — add a URL above</p>';
      }
      const list = document.getElementById('pool-proxy-list');
      const proxies = data.proxies || [];
      list.innerHTML = proxies.length ? proxies.map(p => {
        const chk = p.last_check || {};
        const cls = chk.ok ? 'ok' : (chk.at ? 'bad' : '');
        const lat = chk.latency_ms != null ? chk.latency_ms + 'ms' : '—';
        const active = data.active_proxy_id === p.id ? ' ★' : '';
        return `<div class="pool-item ${cls}"><span><strong>${esc(p.name || p.id)}</strong>${active}<br><span style="color:var(--muted)">${esc(p.share_preview || '')}</span></span><span>${chk.ok ? 'OK ' + lat : esc(chk.error || 'untested')}</span></div>`;
      }).join('') : '<p class="settings-note">No proxies — add links or subscriptions</p>';
      const pills = [];
      if (enabled) pills.push(pill(data.listening ? 'Listening' : 'Not listening', data.listening));
      if (data.last_check_at) pills.push(pill('Last check ' + new Date(data.last_check_at).toLocaleTimeString(), true));
      document.getElementById('pool-pills').innerHTML = pills.join('');
      const sel = data.last_selection;
      document.getElementById('pool-status-text').textContent = sel
        ? `Active: ${sel.name || sel.proxy_id || '—'} · ${sel.reason || ''}`
        : (data.recent_logs && data.recent_logs[0] ? data.recent_logs[0].message : '—');
    }

    async function refreshPoolStatus(live) {
      try {
        const res = await apiFetch('/api/proxy/pool' + (live ? '?live=1' : ''));
        const data = await res.json();
        renderPoolStatus(data);
      } catch (e) {}
    }

    async function onPoolEnabledChange() {
      const enabled = document.getElementById('pool-enabled').checked;
      const res = await apiFetch('/api/proxy/pool', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled }),
      });
      const data = await res.json();
      if (!res.ok) document.getElementById('pool-status-text').textContent = data.error || 'Failed';
      await refreshPoolStatus(true);
    }

    async function addPoolSubscription() {
      const url = document.getElementById('pool-sub-url').value.trim();
      if (!url) return;
      document.getElementById('pool-status-text').textContent = 'Fetching subscription…';
      try {
        const res = await apiFetch('/api/proxy/pool/subscription', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url }),
        });
        const data = await res.json();
        if (!res.ok) {
          document.getElementById('pool-status-text').textContent = data.error || 'Subscription failed';
          return;
        }
        document.getElementById('pool-sub-url').value = '';
        document.getElementById('pool-status-text').textContent = `Added — ${data.subscription?.last_link_count ?? 0} links`;
        await refreshPoolStatus(true);
      } catch (e) {
        document.getElementById('pool-status-text').textContent = e.message || 'Subscription failed';
      }
    }

    async function addPoolLinks() {
      const lines = document.getElementById('pool-links-input').value.split('\n').map(s => s.trim()).filter(Boolean);
      for (const share_url of lines) {
        await apiFetch('/api/proxy/pool/link', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ share_url }),
        });
      }
      document.getElementById('pool-links-input').value = '';
      await refreshPoolStatus(true);
    }

    async function testPoolProxies() {
      document.getElementById('pool-status-text').textContent = 'Testing all proxies…';
      const res = await apiFetch('/api/proxy/pool/test', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      const data = await res.json();
      const logEl = document.getElementById('pool-log');
      logEl.classList.remove('hidden');
      logEl.textContent = JSON.stringify(data.report || data, null, 2);
      renderPoolStatus(data.status || data);
    }

    async function ensurePoolProxy() {
      const res = await apiFetch('/api/proxy/pool/ensure?force=1', { method: 'POST' });
      const data = await res.json();
      renderPoolStatus(data.status || data);
      document.getElementById('pool-status-text').textContent = data.ok ? 'Proxy ready' : (data.error || 'Failed');
    }

    async function refreshPoolSubscriptions() {
      await apiFetch('/api/proxy/pool/refresh', { method: 'POST' });
      await refreshPoolStatus(true);
    }

    function toggleMoreMenu() {
      document.getElementById('more-menu')?.classList.toggle('hidden');
    }

    function toggleServerDetails() {
      const el = document.getElementById('server-details');
      el.classList.toggle('open');
      if (el.classList.contains('open')) requestAnimationFrame(redrawCharts);
    }

    function redrawCharts() {
      if (lastSystem) renderSystem(lastSystem);
    }

    function esc(s) {
      return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/"/g,'&quot;');
    }

    function openCursorUrl(url) {
      if (!url) return;
      window.location.href = url;
    }

    function renderProjectActions(folder) {
      const parts = [];
      const dis = busy ? ' disabled' : '';
      if (featureFlags.opencode_enabled) parts.push(`<button type="button" class="btn btn-primary btn-sm" data-action="opencode"${dis}>OpenCode</button>`);
      if (folder.running && folder.agent_url && featureFlags.cursor_enabled) {
        const encUrl = encodeURIComponent(folder.agent_url);
        parts.push(`<button type="button" class="btn btn-primary btn-sm" data-action="openCursorUrl" data-url="${esc(folder.agent_url)}">Cursor</button>`);
      }
      parts.push(`<button type="button" class="btn btn-ghost btn-sm" data-action="details">Details</button>`);
      if (!featureFlags.cursor_enabled && !featureFlags.opencode_enabled) parts.push('<button class="btn btn-ghost" data-action="openSettingsModal">Enable integrations</button>');
      if (!featureFlags.cursor_enabled) return `<span class="btn-group">${parts.join('')}</span>`;
      parts.push(`<button type="button" class="btn btn-ghost btn-sm" data-action="logs">Logs</button>`);
      parts.push(`<button type="button" class="btn btn-primary btn-sm" data-action="start"${dis}>Start</button>`);
      parts.push(`<button type="button" class="btn btn-danger btn-sm" data-action="stop"${dis}>Stop</button>`);
      parts.push(`<button type="button" class="btn btn-sm restart" data-action="restart"${dis}>Restart</button>`);
      return `<span class="btn-group">${parts.join('')}</span>`;
    }

    let opencodeOpening = false;
    let ocHideTimer = null;

    function setOpencodeProgress(title, text, opts = {}) {
      const box = document.getElementById('oc-progress');
      if (!box) return;
      if (ocHideTimer) { clearTimeout(ocHideTimer); ocHideTimer = null; }
      box.classList.remove('hidden', 'done', 'error');
      if (opts.error) box.classList.add('error');
      if (opts.done) box.classList.add('done');
      document.getElementById('oc-progress-title').textContent = title;
      document.getElementById('oc-progress-text').textContent = text || '';
      const actions = document.getElementById('oc-progress-actions');
      actions.replaceChildren();
      if (opts.action) {
        const a = document.createElement('a');
        a.className = 'btn btn-primary btn-sm';
        a.href = opts.action.href;
        a.target = '_blank';
        a.rel = 'noopener';
        a.textContent = opts.action.label;
        actions.appendChild(a);
      }
      if (!opts.busy && !opts.persist) {
        ocHideTimer = setTimeout(() => box.classList.add('hidden'), 6000);
      }
    }

    function hideOpencodeStatus() {
      if (ocHideTimer) { clearTimeout(ocHideTimer); ocHideTimer = null; }
      document.getElementById('oc-progress').classList.add('hidden');
    }

    async function openOpencodeProject(name, sameTab = false) {
      if (!featureFlags.opencode_enabled) return;
      if (busy || opencodeOpening) return;
      opencodeOpening = true;
      const projectUrl = '/api/opencode/open/' + encodeURIComponent(name);
      setOpencodeProgress('OpenCode', 'Starting OpenCode…', { busy: true });
      try {
        let res = await apiFetch(projectUrl, { method: 'POST' });
        let data = await res.json();
        if (data.status === 'install_required') {
          const installUrl = '/api/opencode/install';
          let installation = await (await apiFetch(installUrl)).json();
          if (installation.status !== 'installing' && installation.status !== 'ready') {
            const target = data.version ? `OpenCode ${data.version}` : 'OpenCode';
            if (!confirm(`Install ${target} and build its web interface on this server? This can take several minutes. Existing chats and settings are kept.`)) {
              hideOpencodeStatus();
              return;
            }
            const start = await apiFetch(installUrl, { method: 'POST' });
            installation = await start.json();
            if (!start.ok) throw new Error(installation.error || 'Could not start installation.');
          }
          const started = Date.now();
          let shown = -1;
          while (installation.status === 'installing') {
            const secs = Math.round((Date.now() - started) / 1000);
            if (secs !== shown && secs % 2 === 0) {
              shown = secs;
              setOpencodeProgress('Installing OpenCode', `Downloading and building on this server… ${secs}s elapsed. This can take several minutes.`, { busy: true });
            }
            await new Promise(resolve => setTimeout(resolve, 2500));
            installation = await (await apiFetch(installUrl)).json();
          }
          if (installation.status !== 'ready') {
            throw new Error(installation.error || 'Installation stopped. Click OpenCode to try again.');
          }
          setOpencodeProgress('OpenCode', 'Installation complete. Starting OpenCode…', { busy: true });
          res = await apiFetch(projectUrl, { method: 'POST' });
          data = await res.json();
          sameTab = true;
        }
        if (!res.ok) throw new Error(data.error || 'OpenCode failed');
        if (sameTab) {
          setOpencodeProgress('OpenCode ready', 'Opening the project…', { busy: true, persist: true });
          location.assign(data.opencode_path);
          return;
        }
        setOpencodeProgress('OpenCode ready', 'Opened in a new tab. Use the link below if it was blocked.', {
          busy: false,
          persist: true,
          action: { label: 'Open project', href: data.opencode_path },
        });
        window.open(data.opencode_path, '_blank', 'noopener');
        lastFoldersJson = '';
        await refreshAll();
      } catch (e) {
        if (e.message !== 'unauthorized') {
          setOpencodeProgress('OpenCode failed', e.message || 'OpenCode failed', {
            busy: false,
            error: true,
            persist: true,
          });
        }
      } finally {
        opencodeOpening = false;
      }
    }

    function filteredFolders(folders) {
      const q = projectSearch.trim().toLowerCase();
      let out = folders.filter((f) => {
        if (q && !(`${f.name} ${f.path}`.toLowerCase().includes(q))) return false;
        if (projectFilter === 'running') return Boolean(f.running);
        if (projectFilter === 'idle') return !f.running;
        if (projectFilter === 'starting') return Boolean(f.running && !f.ready);
        return true;
      });
      const activity = (f) => Number(f.touched_at || f.mtime || 0);
      if (projectSort === 'name') out.sort((a, b) => a.name.localeCompare(b.name));
      else if (projectSort === 'status') out.sort((a, b) => Number(b.running) - Number(a.running) || activity(b) - activity(a));
      else out.sort((a, b) => activity(b) - activity(a));
      return out;
    }

    function renderFolders(folders) {
      currentFolders = folders || [];
      const all = Array.isArray(folders) ? folders : [];
      const visible = filteredFolders(all);
      if (!all.length) {
        list.innerHTML = '<div class="empty-state">No project folders found under the scan root.</div>';
        lastFoldersJson = '[]';
        return;
      }
      if (!visible.length) {
        list.innerHTML = '<div class="empty-state">No projects match the current search or filter.</div>';
        return;
      }
      const json = JSON.stringify(visible.map(f => ({ n: f.name, r: f.running, rd: f.ready, t: f.touched_relative })));
      if (json === lastFoldersJson && list.querySelector('.projects-table')) return;
      lastFoldersJson = json;
      const rows = visible.map(f => {
        const running = f.running ? ' running' : '';
        const badge = `<span class="badge ${f.running ? 'run' : ''}">${f.running ? 'on' : 'off'}</span>`;
        const statusHint = !featureFlags.cursor_enabled ? '':f.running && f.ready ? ' · connected' : (f.running ? ' · starting…' : '');
        const gitBadge = !featureFlags.cursor_enabled || f.git_has_remote ? '' : '<span class="badge warn" title="No git remote — Cursor may show this machine as disabled">no git remote</span>';
        return `<tr class="project-row${running}" data-name="${esc(f.name)}" data-path="${esc(f.path)}">
          <td><strong>${esc(f.name)}</strong> ${gitBadge}<div class="project-path">${esc(f.path)}</div></td>
          <td>${esc(f.touched_relative || f.mtime_relative || '—')}</td>
          <td>${featureFlags.cursor_enabled?badge:"—"}<span class="sub">${statusHint}</span></td>
          <td>${renderProjectActions(f)}</td>
        </tr>`;
      }).join('');
      list.innerHTML = `<div class="projects-section"><table class="projects-table"><thead><tr><th>Project</th><th>Last activity</th><th>Status</th><th>Actions</th></tr></thead><tbody>${rows}</tbody></table></div>`;
    }

    function bindProjectFilters() {
      const search = document.getElementById('project-search');
      const filter = document.getElementById('project-filter');
      const sort = document.getElementById('project-sort');
      let timer = null;
      search?.addEventListener('input', () => {
        clearTimeout(timer);
        timer = setTimeout(() => {
          projectSearch = search.value;
          lastFoldersJson = '';
          refreshAll();
        }, 150);
      });
      filter?.addEventListener('change', () => { projectFilter = filter.value; lastFoldersJson = ''; refreshAll(); });
      sort?.addEventListener('change', () => { projectSort = sort.value; lastFoldersJson = ''; refreshAll(); });
      document.getElementById('chart-range')?.addEventListener('change', (e) => {
        chartRange = e.target.value;
        document.getElementById('charts-grid')?.classList.add('loading');
        refreshAll();
      });
      document.getElementById('audit-search')?.addEventListener('input', () => renderAudit());
      document.getElementById('audit-filter')?.addEventListener('change', () => renderAudit());
      document.getElementById('notify-severity-slider')?.addEventListener('input', renderSeverityHint);
    }

    let pendingAgentUrl = null;

    function showStartLog(text) {
      const el = document.getElementById('start-modal-log');
      if (!text) {
        el.classList.add('hidden');
        el.textContent = '';
        return;
      }
      el.classList.remove('hidden');
      el.textContent = text;
      el.scrollTop = el.scrollHeight;
    }

    function formatLogErrors(errors) {
      return (errors || []).join('\n');
    }

    function openCursorFromModal() {
      if (!pendingAgentUrl) return;
      window.location.href = pendingAgentUrl;
    }

    function setStartStep(step, state) {
      document.querySelectorAll('#start-steps li').forEach(li => {
        li.classList.remove('active', 'done', 'error');
        const key = li.dataset.step;
        const order = ['request', 'launch', 'connect', 'redirect'];
        const si = order.indexOf(step);
        const ki = order.indexOf(key);
        if (state === 'error' && key === step) li.classList.add('error');
        else if (ki < si) li.classList.add('done');
        else if (ki === si) li.classList.add(state === 'done' ? 'done' : 'active');
      });
    }

    function openStartModal(name) {
      modalOpen = true;
      pendingAgentUrl = null;
      document.getElementById('start-modal-title').textContent = 'Starting ' + name;
      document.getElementById('start-modal-msg').textContent = '';
      document.getElementById('start-modal-close').classList.add('hidden');
      document.getElementById('start-modal-open').classList.add('hidden');
      showStartLog('');
      document.getElementById('start-modal').classList.remove('hidden');
      setStartStep('request', 'active');
    }

    function closeStartModal() {
      document.getElementById('start-modal').classList.add('hidden');
      document.getElementById('start-modal-open').classList.add('hidden');
      pendingAgentUrl = null;
      modalOpen = false;
      busy = false;
      lastFoldersJson = '';
      refreshAll();
    }

    function openCtxModal(name) {
      ctxProjectName = name;
      modalOpen = true;
      document.getElementById('ctx-modal-title').textContent = name;
      document.getElementById('ctx-modal-hint').textContent = 'Creates .agentcontrol-ignore in the project folder. Delete that file to restore.';
      document.getElementById('ctx-modal').classList.remove('hidden');
    }

    function closeCtxModal() {
      document.getElementById('ctx-modal').classList.add('hidden');
      modalOpen = false;
      ctxProjectName = null;
    }

    function removeProjectRow(name) {
      const row = [...list.querySelectorAll('.project-row')].find(r => r.dataset.name === name);
      if (row) {
        row.classList.add('removing');
        setTimeout(() => {
          row.remove();
          if (!list.querySelector('.project-row')) {
            list.innerHTML = '<p class="loading">No folders found</p>';
          }
        }, 150);
      }
      lastFoldersJson = '';
    }

    function pill(label, ok, warn) {
      const cls = ok ? 'ok' : (warn ? 'warn' : 'bad');
      const dot = ok ? '●' : (warn ? '◐' : '○');
      return `<span class="xray-pill ${cls}">${dot} ${esc(label)}</span>`;
    }

    let settingsRead=0;
    async function loadSettingsPanel() {
      const request=++settingsRead;
      try {
        const revision = flagRevision;
        const settingsRes = await apiFetch('/api/settings');
        const settings = await settingsRes.json();
        if (request!==settingsRead || !settingsRes.ok || revision !== flagRevision || savingFlag) return;
        applyFlags(settings);
        const modelsRes = featureFlags.cursor_enabled ? await apiFetch('/api/models') : new Response('{}');
        const select = document.getElementById('settings-model');
        const models = (await modelsRes.json()).models || [];
        if (request!==settingsRead || revision!==flagRevision || savingFlag) return;
        const current = select.value;
        select.innerHTML = '<option value="">— Cursor default —</option>' + models.map(m =>
          `<option value="${esc(m.id)}">${esc(m.label)} (${esc(m.id)})</option>`
        ).join('');
        select.value = settings.default_model || current || '';
        document.getElementById('settings-model-status').textContent = settings.default_model
          ? 'Default model: ' + settings.default_model
          : 'No default model — Cursor will use its own default.';
        const statusEl = document.getElementById('settings-api-status');
        if (statusEl) {
          statusEl.textContent = settings.api_key_set
            ? 'API key is configured on this server.'
            : 'No API key saved yet — workers cannot start.';
          statusEl.className = 'api-key-hint' + (settings.api_key_set ? ' ok' : '');
        }
        const bridge = settings.cursor_bridge || {};
        netRouteState.bridge = !!bridge.enabled;
        renderNetRouteSeg();
        document.getElementById('bridge-enabled').checked = !!bridge.enabled;
        document.getElementById('bridge-edge-ip').value = bridge.edge_ip || '';
        document.getElementById('bridge-port').value = bridge.port || 33443;
        document.getElementById('bridge-tls-host').value = bridge.tls_host || 'api2.cursor.sh';
        document.getElementById('bridge-endpoint').value = bridge.endpoint || '';
        const bStatus = document.getElementById('bridge-settings-status');
        if (bridge.enabled && bridge.endpoint) {
          bStatus.textContent = 'Active endpoint: ' + bridge.endpoint + (bridge.hosts_configured ? ' · /etc/hosts OK' : ' · hosts pending');
          bStatus.className = 'api-key-hint ok';
        } else {
          bStatus.textContent = 'Direct api2 (no edge bridge)';
          bStatus.className = 'api-key-hint';
        }
        const totp = settings.totp || {};
        const totpEl = document.getElementById('totp-settings-status');
        if (totpEl) {
          totpEl.textContent = totp.enabled
            ? 'Authenticator enabled — required at sign-in.'
            : (totp.pending
              ? 'Setup started — click Set up authenticator to show the QR again.'
              : (totp.configured ? 'Secret saved but not enabled yet.' : 'Authenticator off.'));
          totpEl.className = 'api-key-hint' + (totp.enabled ? ' ok' : '');
        }
        const oc = settings.opencode || {};
        const ocSecrets = oc.secrets || {};
        const ocEl = document.getElementById('opencode-settings-status');
        if (ocEl) {
          const bits = [
            oc.installed
              ? `CLI ${oc.version || 'installed'}`
              : 'CLI missing',
            oc.install_required ? 'install required' : '',
            oc.healthy ? 'serve healthy' : 'serve down',
            ocSecrets.opencode_go_set ? 'Go key set' : 'Go key —',
            ocSecrets.anthropic_set ? 'Anthropic set' : '',
            ocSecrets.openai_set ? 'OpenAI set' : '',
          ].filter(Boolean).join(' · ');
          ocEl.textContent = bits;
          ocEl.className = 'api-key-hint' + (oc.healthy ? ' ok' : '');
        }
        if (ocSecrets.default_model) {
          document.getElementById('oc-default-model').placeholder = 'Current: ' + ocSecrets.default_model;
        }
        if (ocSecrets.remote_public_url) {
          document.getElementById('oc-remote-url').value = ocSecrets.remote_public_url;
        }
        await refreshSessionsStatus();
        if (featureFlags.cursor_enabled) await refreshAgentStatus();
        if (!featureFlags.opencode_enabled) return;
        await loadOpencodeUpdateSettings();
        if (!document.getElementById('settings-modal').classList.contains('hidden')) await checkOpencodeUpdate();
        await loadOpencodeNetwork();
      } catch (e) {}
    }

    async function loadOpencodeNetwork() {
      const modeEl = document.getElementById('oc-net-mode');
      if (!modeEl) return;
      try {
        const res = await apiFetch('/api/settings/opencode/network');
        const data = await res.json();
        if (!res.ok) return;
        modeEl.value = data.mode || 'direct';
        document.getElementById('oc-net-bridge-ip').value = data.bridge_ip || '';
        document.getElementById('oc-net-domains').value = (data.domains || []).join(', ');
        const statusEl = document.getElementById('oc-net-status');
        const xray = data.xray || {};
        const parts = [
          `Mode: ${data.mode}`,
          data.hosts_block_active ? `hosts → ${data.hosts_block_ip}` : null,
          `xray ${xray.listening ? 'listening' : 'off'}${xray.address ? ` (${xray.address})` : ''}`,
        ].filter(Boolean);
        statusEl.textContent = parts.join(' · ');
        statusEl.className = 'api-key-hint' + (data.mode === 'xray' && xray.listening ? ' ok' : '');
        const last = data.last_test;
        if (last && last.routes) renderOpencodeNetworkTest(last, `Last test: ${new Date(last.at).toLocaleString()}`);
      } catch (e) {}
    }

    function renderOpencodeNetworkTest(report, prefix) {
      const el = document.getElementById('oc-net-test-result');
      if (!el) return;
      const rows = ['direct', 'bridge', 'xray'].map((mode) => {
        const r = (report.routes || {})[mode] || {};
        const cells = [
          mode === report.winner ? `★ ${mode}` : mode,
          r.ok ? `${r.latency_avg_ms || '—'} ms` : 'FAIL',
          r.fails != null ? `${r.fails} fail(s)` : '',
          r.throughput_mbps ? `${r.throughput_mbps} MB/s` : '',
          r.exit_ip || '',
          r.error ? String(r.error).slice(0, 60) : '',
        ].filter(Boolean);
        return cells.join(' | ');
      });
      el.textContent = (prefix ? prefix + '\n' : '') + rows.join('\n');
      el.classList.remove('hidden');
    }

    async function saveOpencodeNetwork() {
      const statusEl = document.getElementById('oc-net-status');
      statusEl.textContent = 'Saving…';
      const body = {
        mode: document.getElementById('oc-net-mode').value,
        bridge_ip: document.getElementById('oc-net-bridge-ip').value.trim(),
        domains: document.getElementById('oc-net-domains').value.trim(),
        restart_serve: document.getElementById('oc-net-restart').checked,
      };
      try {
        const res = await apiFetch('/api/settings/opencode/network', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        const data = await res.json();
        if (res.ok) {
          toast(`OpenCode route: ${body.mode}${data.restarted ? ' — serve restarted' : ''}`, 'success');
        } else {
          toast(data.error || 'Save failed', 'error');
        }
        await loadOpencodeNetwork();
      } catch (e) {
        statusEl.textContent = 'Save failed';
      }
    }

    async function testOpencodeNetwork() {
      const el = document.getElementById('oc-net-test-result');
      el.textContent = 'Testing direct / bridge / xray… (up to ~60s)';
      el.classList.remove('hidden');
      try {
        const res = await apiFetch('/api/settings/opencode/network/test', { method: 'POST' });
        const data = await res.json();
        if (!res.ok || !data.report) {
          el.textContent = data.error || 'Test failed';
          return;
        }
        renderOpencodeNetworkTest(data.report, data.report.winner ? `Best: ${data.report.winner}` : 'No route succeeded');
      } catch (e) {
        el.textContent = 'Test failed';
      }
    }

    async function saveOpencodeSettings() {
      const msgEl = document.getElementById('opencode-save-msg');
      msgEl.textContent = 'Saving…';
      const body = {
        anthropic_api_key: document.getElementById('oc-anthropic-key').value.trim(),
        openai_api_key: document.getElementById('oc-openai-key').value.trim(),
        opencode_go_key: document.getElementById('oc-go-key').value.trim(),
        default_model: document.getElementById('oc-default-model').value.trim(),
        remote_public_url: document.getElementById('oc-remote-url').value.trim(),
        restart_serve: false,
      };
      try {
        const res = await apiFetch('/api/settings/opencode', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        const data = await res.json();
        msgEl.textContent = res.ok ? 'Saved — restart OpenCode when idle to load provider changes' : (data.error || 'Failed');
        msgEl.style.color = res.ok ? 'var(--green)' : 'var(--red)';
        if (res.ok) {
          document.dispatchEvent(new Event('settings-saved'));
          document.getElementById('oc-anthropic-key').value = '';
          document.getElementById('oc-openai-key').value = '';
          document.getElementById('oc-go-key').value = '';
        }
        await loadSettingsPanel();
      } catch (e) { msgEl.textContent = 'Failed'; }
    }

    async function refreshOpencodeRemote() {
      const msgEl = document.getElementById('opencode-save-msg');
      try {
        const res = await apiFetch('/api/settings/opencode/remote/refresh', { method: 'POST' });
        const data = await res.json();
        msgEl.textContent = res.ok
          ? (data.remote_public_url ? 'Remote URL: ' + data.remote_public_url : 'No remote URL returned — use /oc/ on this panel')
          : (data.error || 'Failed');
      } catch (e) { msgEl.textContent = 'Failed'; }
    }

    function showTotpSetup(data) {
      const setup = document.getElementById('totp-setup');
      const img = document.getElementById('totp-qr');
      const msg = document.getElementById('totp-setup-msg');
      setup.style.display = 'flex';
      msg.textContent = '';
      document.getElementById('totp-secret-preview').value = data.secret || '';
      if (data.qr_data_uri) {
        img.src = data.qr_data_uri;
        img.style.display = 'block';
      } else {
        img.style.display = 'none';
      }
      const el = document.getElementById('totp-settings-status');
      el.textContent = data.qr_data_uri
        ? 'Scan the QR code, then enter the 6-digit code from your app.'
        : 'QR rendering unavailable — add the secret manually to your app, then enter the 6-digit code.';
      el.className = 'api-key-hint';
      document.getElementById('totp-enable-code').focus();
    }

    async function startTotpSetup(fresh) {
      const el = document.getElementById('totp-settings-status');
      const res = await apiFetch(fresh ? '/api/settings/totp/rotate' : '/api/settings/totp/begin', { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        el.textContent = data.error || 'Could not create a secret';
        el.className = 'api-key-hint';
        return;
      }
      showTotpSetup(data);
    }

    // Kept for older markup or bookmarks.
    async function rotateTotpSecret() { return startTotpSetup(true); }

    async function enableTotpFromSettings() {
      const codeEl = document.getElementById('totp-enable-code');
      const code = codeEl.value.trim();
      const msg = document.getElementById('totp-setup-msg');
      if (!/^\d{6}$/.test(code)) {
        msg.textContent = 'Enter the 6-digit code from your authenticator app.';
        return;
      }
      msg.textContent = '';
      const res = await apiFetch('/api/settings/totp/enable', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        msg.textContent = data.error || 'Enable failed';
        return;
      }
      if (data.reauthentication_required) { location.replace('/'); return; }
      document.getElementById('totp-setup').style.display = 'none';
      codeEl.value = '';
      document.getElementById('totp-settings-status').textContent = 'Authenticator enabled — required at sign-in.';
      document.getElementById('totp-settings-status').className = 'api-key-hint ok';
    }

    async function disableTotp() {
      const res = await apiFetch('/api/settings/totp/disable', { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      if (data.reauthentication_required) { location.replace('/'); return; }
      await loadSettingsPanel();
    }

    async function revokeAllSessions() {
      if (!confirm('Sign out every browser session on this server? You will need the password (and 2FA) again.')) return;
      const res = await apiFetch('/api/auth/sessions/revoke-all', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { alert(data.error || 'Failed'); return; }
      location.replace('/');
    }

    async function signOutCurrent() {
      await apiFetch('/api/auth/logout', { method: 'POST' }).catch(() => {});
      location.replace('/');
    }

    async function saveBridgeSettings() {
      const status = document.getElementById('bridge-settings-status');
      const payload = {
        enabled: document.getElementById('bridge-enabled').checked,
        edge_ip: document.getElementById('bridge-edge-ip').value.trim(),
        port: parseInt(document.getElementById('bridge-port').value, 10) || 33443,
        tls_host: document.getElementById('bridge-tls-host').value.trim() || 'api2.cursor.sh',
        endpoint: document.getElementById('bridge-endpoint').value.trim(),
      };
      try {
        const res = await apiFetch('/api/settings/bridge', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        const data = await res.json();
        if (!res.ok) { status.textContent = data.error || 'Save failed'; status.className = 'api-key-hint'; return; }
        status.textContent = 'Saved — endpoint: ' + (data.endpoint || data.cursor_bridge?.endpoint || '—');
        status.className = 'api-key-hint ok';
        await loadSettingsPanel();
      } catch (e) {
        status.textContent = 'Save failed';
      }
    }

    async function testBridgeConnection() {
      const status = document.getElementById('bridge-settings-status');
      const logEl = document.getElementById('bridge-test-log');
      status.textContent = 'Testing edge bridge…';
      logEl.classList.remove('hidden');
      logEl.textContent = '';
      try {
        const res = await apiFetch('/api/settings/bridge/test', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
        const data = await res.json();
        logEl.textContent = JSON.stringify(data, null, 2);
        if (data.ok) {
          status.textContent = 'OK — HTTP ' + data.http_status + (data.worker_auth_ok ? ' · worker auth OK' : '');
          status.className = 'api-key-hint ok';
        } else {
          status.textContent = data.error || 'Test failed';
          status.className = 'api-key-hint';
        }
      } catch (e) {
        status.textContent = 'Test failed';
      }
    }

    async function saveDefaultModel() {
      const model = document.getElementById('settings-model').value;
      const status = document.getElementById('settings-model-status');
      try {
        const res = await apiFetch('/api/settings/model', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model }),
        });
        const data = await res.json();
        if (!res.ok) { status.textContent = data.error || 'Failed'; return; }
        status.textContent = model ? 'Default model: ' + model : 'Cleared — using Cursor default.';
        status.className = 'api-key-hint ok';
      } catch (e) {
        status.textContent = 'Failed to save model';
      }
    }

    async function hideProject(name) {
      closeCtxModal();
      removeProjectRow(name);
      try {
        const res = await apiFetch('/api/hide/' + encodeURIComponent(name), { method: 'POST' });
        const data = await res.json();
        if (!res.ok) {
          msg.textContent = data.error || 'Hide failed';
          msg.className = 'error';
          lastFoldersJson = '';
          const foldRes = await apiFetch('/api/folders');
          renderFolders((await foldRes.json()).folders);
          return;
        }
        msg.textContent = 'Hidden — delete .agentcontrol-ignore to restore';
        msg.className = '';
      } catch (e) {
        msg.textContent = 'Hide failed';
        msg.className = 'error';
        lastFoldersJson = '';
        try {
          const foldRes = await apiFetch('/api/folders');
          renderFolders((await foldRes.json()).folders);
        } catch (_) {}
      }
    }

    function bindProjectList() {
      if (list.dataset.bound) return;
      list.dataset.bound = '1';

      list.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-action]');
        if (!btn) return;
        e.preventDefault();
        e.stopPropagation();
        const row = btn.closest('.project-row');
        const name = row?.dataset.name;
        if (!name || busy) return;
        if(btn.dataset.action==='openCursorUrl'&&featureFlags.cursor_enabled)openCursorUrl(btn.dataset.url);
        if(btn.dataset.action==='openSettingsModal')document.querySelector('.header-menu [data-action="openSettingsModal"]').click();
        if (btn.dataset.action === 'start') startAgent(name);
        if (btn.dataset.action === 'stop') stopAgent(name);
        if (btn.dataset.action === 'restart') restartAgent(name);
        if (btn.dataset.action === 'opencode') openOpencodeProject(name);
        if (btn.dataset.action === 'logs') openLogsModal(name);
        if (btn.dataset.action === 'details') openDetailsModal(name);
      });

      list.addEventListener('contextmenu', (e) => {
        const row = e.target.closest('.project-row');
        if (!row) return;
        e.preventDefault();
        openCtxModal(row.dataset.name);
      });

      const clearPress = () => {
        if (longPressTimer) clearTimeout(longPressTimer);
        longPressTimer = null;
        if (longPressRow) longPressRow.classList.remove('pressing');
        longPressRow = null;
      };

      list.addEventListener('touchstart', (e) => {
        const row = e.target.closest('.project-row');
        if (!row || e.target.closest('[data-action]') || e.target.closest('.btn')) return;
        clearPress();
        longPressRow = row;
        row.classList.add('pressing');
        longPressTimer = setTimeout(() => {
          if (navigator.vibrate) navigator.vibrate(20);
          openCtxModal(row.dataset.name);
          clearPress();
        }, 550);
      }, { passive: true });

      list.addEventListener('touchend', clearPress);
      list.addEventListener('touchmove', clearPress);
      list.addEventListener('touchcancel', clearPress);
    }

    document.getElementById('ctx-hide-btn').addEventListener('click', () => {
      if (ctxProjectName) hideProject(ctxProjectName);
    });

    document.getElementById('server-detail-grid').addEventListener('click', (e) => {
      const head = e.target.closest('[data-docker-toggle]');
      if (!head) return;
      e.stopPropagation();
      toggleDockerGroup(head.dataset.dockerToggle);
    });

    let lastPoolRefresh=0;
    async function refreshAll() {
      if (document.getElementById('app').classList.contains('hidden')) return;
      if (refreshing || document.hidden || document.querySelector('.modal-overlay:not(.hidden)')) return;
      refreshing = true;
      const revision = flagRevision;
      const skipFolders = busy || modalOpen;
      try {
        const reqs = [apiFetch('/api/system'), apiFetch('/api/system/history?range=' + encodeURIComponent(chartRange))];
        if (!skipFolders) reqs.push(apiFetch('/api/folders'));
        const results = await Promise.all(reqs);
        const sys = await results[0].json();
        const hist = await results[1].json();
        history = hist.points || [];
        if (!savingFlag && revision === flagRevision) applyFlags(sys.features);
        renderSystem(sys);
        updatePageTitle(sys);
        if (!skipFolders && results[2]) {
          renderFolders((await results[2].json()).folders);
        }
        if (featureFlags.cursor_enabled && Date.now()-lastPoolRefresh>=10000){lastPoolRefresh=Date.now();refreshPoolStatus();}
        setConnection(true);
        msg.textContent = '';
      } catch (e) {
        if (e.message === 'unauthorized') return;
        if (e.message === 'setup') return;
        setConnection(false);
        if (!list.querySelector('.projects-table')) {
          list.innerHTML = '<div class="error-state">Could not load projects. Check the server and retry.<br><button class="btn btn-ghost btn-sm" type="button" data-action="refreshAll" style="margin-top:10px">Retry</button></div>';
        }
        if (!modalOpen) {
          msg.textContent = 'Refresh failed: ' + (e.message || 'unknown');
          msg.className = 'error';
        }
      } finally { refreshing = false; }
    }
    document.addEventListener('visibilitychange', refreshAll);

    async function saveApiKey() {
      const key = document.getElementById('settings-api-key').value.trim();
      const msgEl = document.getElementById('settings-msg');
      if (!key) { msgEl.textContent = 'Enter an API key'; return; }
      try {
        const res = await apiFetch('/api/setup/api-key', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ api_key: key }),
        });
        const data = await res.json();
        msgEl.textContent = res.ok ? 'API key saved and verified' : (data.error || 'Failed');
        msgEl.style.color = res.ok ? 'var(--green)' : 'var(--red)';
        if (!res.ok && data.detail) {
          msgEl.textContent += ' — see worker log for details';
        }
        if (res.ok) document.getElementById('settings-api-key').value = '';
        refreshAll();
      } catch (e) { msgEl.textContent = 'Failed'; }
    }

    async function waitReady(name, timeoutMs = 60000) {
      const start = Date.now();
      const msgEl = document.getElementById('start-modal-msg');
      while (Date.now() - start < timeoutMs) {
        if (!featureFlags.cursor_enabled) throw Error('Cursor disabled');
        const res = await apiFetch('/api/ready/' + encodeURIComponent(name));
        const data = await res.json();
        if (!data.running) throw new Error('stopped');
        if (data.log_tail) showStartLog(data.log_tail);
        if (data.has_errors && !data.ready) {
          const errText = formatLogErrors(data.log_errors) || 'Worker reported errors in log';
          throw new Error(errText);
        }
        if (data.ready) return data;
        if (data.readyz && data.readyz.connected) return data;
        msgEl.textContent = 'Waiting for Cursor connection…';
        await new Promise(r => setTimeout(r, 1500));
      }
      throw new Error('timeout');
    }

    async function startAgent(name) {
      if (busy) return;
      busy = true;
      try { await apiFetch('/api/projects/touch/' + encodeURIComponent(name), { method: 'POST' }); } catch (_) {}
      openStartModal(name);
      const msgEl = document.getElementById('start-modal-msg');
      try {
        setStartStep('request', 'active');
        const res = await apiFetch('/api/start/' + encodeURIComponent(name), { method: 'POST' });
        const data = await res.json();
        if (!res.ok) {
          setStartStep('request', 'error');
          msgEl.textContent = data.error || 'Start failed';
          document.getElementById('start-modal-close').classList.remove('hidden');
          return;
        }
        setStartStep('request', 'done');
        setStartStep('launch', 'done');
        setStartStep('connect', 'active');
        msgEl.textContent = 'Waiting for Cursor connection…';

        const ready = await waitReady(name);
        setStartStep('connect', 'done');
        setStartStep('redirect', 'active');
        if(!featureFlags.cursor_enabled||!modalOpen)return;
        pendingAgentUrl = ready.agent_url || data.agent_url;
        msgEl.textContent = 'Worker connected — opening Cursor…';
        setStartStep('redirect', 'done');
        document.getElementById('start-modal-close').classList.remove('hidden');
        if (pendingAgentUrl) {
          const url=pendingAgentUrl;setTimeout(()=>{if(featureFlags.cursor_enabled&&pendingAgentUrl===url)window.location.href=url;},600);
        }
      } catch (e) {
        if (e.message === 'stopped') {
          setStartStep('connect', 'error');
          msgEl.textContent = 'Worker stopped unexpectedly.';
        } else if (e.message === 'timeout') {
          setStartStep('connect', 'error');
          msgEl.textContent = 'Timed out — check worker logs below. Fix the issue before opening Cursor.';
        } else if (e.message !== 'unauthorized') {
          setStartStep('connect', 'error');
          const lines = (e.message || '').split('\n').filter(Boolean);
          if (lines.length > 1) {
            msgEl.textContent = 'Worker error — fix before opening Cursor:';
            showStartLog(lines.join('\n'));
          } else {
            msgEl.textContent = 'Connection failed: ' + (e.message || 'unknown');
          }
        }
        document.getElementById('start-modal-close').classList.remove('hidden');
      } finally {
        if (!document.getElementById('start-modal').classList.contains('hidden')) {
          // keep busy until redirect or close
        } else {
          busy = false;
        }
      }
    }

    async function stopAgent(name) {
      if (busy) return;
      busy = true;
      msg.textContent = 'Stopping…';
      try {
        const res = await apiFetch('/api/stop/' + encodeURIComponent(name), { method: 'POST' });
        if (res.ok) {
          msg.textContent = 'Stopped';
          lastFoldersJson = '';
        }
        await refreshAll();
      } catch (e) {} finally {
        busy = false;
      }
    }

    async function restartAgent(name) {
      if (busy) return;
      busy = true;
      try { await apiFetch('/api/projects/touch/' + encodeURIComponent(name), { method: 'POST' }); } catch (_) {}
      openStartModal(name);
      document.getElementById('start-modal-title').textContent = 'Restarting ' + name;
      const msgEl = document.getElementById('start-modal-msg');
      try {
        setStartStep('request', 'active');
        const res = await apiFetch('/api/restart/' + encodeURIComponent(name), { method: 'POST' });
        const data = await res.json();
        if (!res.ok) {
          setStartStep('request', 'error');
          msgEl.textContent = data.error || 'Restart failed';
          document.getElementById('start-modal-close').classList.remove('hidden');
          return;
        }
        setStartStep('request', 'done');
        setStartStep('launch', 'done');
        setStartStep('connect', 'active');
        msgEl.textContent = 'Waiting for Cursor connection…';
        const ready = await waitReady(name);
        setStartStep('connect', 'done');
        setStartStep('redirect', 'active');
        if(!featureFlags.cursor_enabled||!modalOpen)return;
        pendingAgentUrl = ready.agent_url || data.agent_url;
        msgEl.textContent = 'Worker connected — opening Cursor…';
        setStartStep('redirect', 'done');
        document.getElementById('start-modal-close').classList.remove('hidden');
        if (pendingAgentUrl) {
          const url=pendingAgentUrl;setTimeout(()=>{if(featureFlags.cursor_enabled&&pendingAgentUrl===url)window.location.href=url;},600);
        }
      } catch (e) {
        setStartStep('connect', 'error');
        msgEl.textContent = e.message || 'Restart failed';
        document.getElementById('start-modal-close').classList.remove('hidden');
      } finally {
        if (document.getElementById('start-modal').classList.contains('hidden')) busy = false;
      }
    }

    function bindModalBackdrops() {
      const closers = {
        'metrics-modal': closeMetricsModal,
        'settings-modal': closeSettingsModal,
        'proxy-modal': closeProxyModal,
        'start-modal': closeStartModal,
        'ctx-modal': closeCtxModal,
        'logs-modal': closeLogsModal,
        'details-modal': closeDetailsModal,
        'audit-modal': closeAuditModal,
        'tokens-modal': closeTokensModal,
        'notifications-modal': closeNotificationsModal,
        'backup-modal': closeBackupModal,
        'hidden-modal': closeHiddenModal,
        'terminal-modal': closeTerminal,
      };
      document.querySelectorAll('.modal-overlay[data-modal-closable]').forEach((overlay) => {
        overlay.addEventListener('click', (e) => {
          if (e.target !== overlay) return;
          if (overlay.dataset.modalGuardBusy === '1' && busy) return;
          closers[overlay.id]?.();
        });
      });
    }

    // ---- logs viewer -------------------------------------------------
    let logsTimer = null;
    let logsProject = '';

    async function openLogsModal(name) {
      logsProject = name;
      modalOpen = true;
      document.getElementById('logs-title').textContent = 'Logs · ' + name;
      const search = document.getElementById('logs-search');
      search.value = '';
      if (!search.dataset.bound) {
        search.dataset.bound = '1';
        let timer = null;
        search.addEventListener('input', () => {
          clearTimeout(timer);
          timer = setTimeout(refreshLogs, 200);
        });
      }
      document.getElementById('logs-download').href = '/api/logs/' + encodeURIComponent(name) + '/download';
      document.getElementById('logs-modal').classList.remove('hidden');
      await refreshLogs();
      clearInterval(logsTimer);
      logsTimer = setInterval(refreshLogs, 3000);
    }

    async function refreshLogs() {
      if (!logsProject || document.getElementById('logs-modal').classList.contains('hidden')) return;
      const query = document.getElementById('logs-search').value.trim();
      const view = document.getElementById('logs-view');
      try {
        const res = await apiFetch(`/api/logs/${encodeURIComponent(logsProject)}?tail=800&q=${encodeURIComponent(query)}`);
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'log read failed');
        const atBottom = view.scrollTop + view.clientHeight >= view.scrollHeight - 24;
        view.textContent = (data.lines || []).join('\n') || (data.exists ? 'No matching lines.' : 'Log file not created yet.');
        if (atBottom) view.scrollTop = view.scrollHeight;
        document.getElementById('logs-meta').textContent =
          `${(data.size / 1024).toFixed(1)} KB · ${data.mtime ? new Date(data.mtime * 1000).toLocaleString() : '—'} · auto-refresh 3s`;
      } catch (e) {
        view.textContent = 'Could not read the log: ' + (e.message || 'unknown');
      }
    }

    function closeLogsModal() {
      clearInterval(logsTimer);
      logsTimer = null;
      logsProject = '';
      document.getElementById('logs-modal').classList.add('hidden');
      modalOpen = false;
      refreshAll();
    }

    // ---- project details --------------------------------------------
    let detailsProject = '';

    function fmtDuration(seconds) {
      if (seconds == null) return '—';
      const s = Math.max(0, Math.floor(seconds));
      const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
      return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`;
    }

    async function openDetailsModal(name) {
      detailsProject = name;
      modalOpen = true;
      document.getElementById('details-title').textContent = 'Project · ' + name;
      document.getElementById('details-body').textContent = 'Loading…';
      document.getElementById('details-modal').classList.remove('hidden');
      await refreshDetails();
    }

    async function refreshDetails() {
      if (!detailsProject) return;
      const body = document.getElementById('details-body');
      try {
        const res = await apiFetch('/api/projects/' + encodeURIComponent(detailsProject) + '/details');
        const d = await res.json();
        if (!res.ok) throw new Error(d.error || 'failed');
        const git = d.git || {};
        const item = (label, value) => `<div class="details-item"><b>${esc(String(value ?? '—'))}</b><span>${esc(label)}</span></div>`;
        const st = d.running ? (d.ready ? ['ok', 'Running · connected'] : ['warn', 'Running · starting']) : ['idle', 'Idle (not running)'];
        const stColor = { ok: 'var(--green)', warn: 'var(--yellow)', idle: 'var(--muted)' }[st[0]];
        body.innerHTML = `
          <div class="dtl-card">
            <div class="dtl-status" style="color:${stColor}"><i class="dtl-dot" style="background:${stColor}"></i>${esc(st[1])}</div>
            <div class="details-grid">
              ${item('Uptime', fmtDuration(d.uptime_seconds))}
              ${item('PID', d.pid || '—')}
              ${item('Log size', d.log_size != null ? (d.log_size / 1024).toFixed(1) + ' KB' : '—')}
              ${item('Last modified', d.mtime ? new Date(d.mtime * 1000).toLocaleString() : '—')}
            </div>
            <div class="dtl-sub">Worker ID: ${esc(d.worker_id || '—')}</div>
          </div>
          <div class="dtl-card">
            <div class="section-title">Git</div>
            <div class="details-grid">
              ${item('Branch', git.branch || '—')}
              ${item('Last commit', git.last_commit || '—')}
              ${item('Dirty files', git.is_repo ? git.dirty_files : '—')}
              ${item('Ahead / behind', git.is_repo ? `${git.ahead ?? 0} / ${git.behind ?? 0}` : '—')}
              ${item('HEAD', git.head || '—')}
              ${item('Remote', git.remote_url || 'none')}
            </div>
          </div>
          <div class="settings-row">
            <a class="cursor-link btn btn-primary btn-sm" href="${esc(d.agent_url)}" target="_blank" rel="noopener">Open in Cursor</a>
            <button class="btn btn-primary btn-sm" type="button" data-action="detailsOpencode">OpenCode</button>
            <button class="btn btn-ghost btn-sm" type="button" data-action="detailsLogs">Logs</button>
            <button class="btn btn-danger btn-sm" type="button" data-action="detailsHide">Hide</button>
          </div>`;
      } catch (e) {
        body.innerHTML = `<div class="error-state">${esc(e.message || 'Could not load details')}</div>`;
      }
    }

    function closeDetailsModal() {
      detailsProject = '';
      document.getElementById('details-modal').classList.add('hidden');
      modalOpen = false;
      refreshAll();
    }

    // ---- sessions ----------------------------------------------------
    async function refreshSessionsStatus() {
      try {
        const res = await apiFetch('/api/auth/sessions');
        const data = await res.json();
        const el = document.getElementById('sessions-status');
        if (el) el.textContent = `${data.count || 0} active session(s) · ${data.ttl_days || 0} day(s)`;
        const listEl = document.getElementById('sessions-list');
        if (listEl) {
          const rows = (data.sessions || []).map((s) => {
            const ua = s.ua || 'unknown client';
            const browser = ua.length > 90 ? ua.slice(0, 90) + '…' : ua;
            return `
            <div class="session-row">
              <div>
                <div>${s.current ? '<strong>This device</strong>' : esc(ua)}</div>
                <div class="meta">IP ${esc(s.ip || 'unknown')} · last seen ${relTime(s.last_seen)} (${new Date(s.last_seen * 1000).toLocaleString()}) · expires ${new Date(s.expires_at * 1000).toLocaleDateString()}</div>
                ${s.current ? '' : `<div class="meta">${esc(browser)}</div>`}
              </div>
              ${s.current ? '' : `<button class="btn btn-ghost btn-sm" type="button" data-action="revokeSession" data-arg="${esc(s.id)}">Revoke</button>`}
            </div>`;
          }).join('');
          listEl.innerHTML = rows || '<div class="empty-state">No active sessions.</div>';
        }
      } catch (_) {}
    }

    async function revokeSession(id) {
      if (!id) return;
      const res = await apiFetch('/api/auth/sessions/' + encodeURIComponent(id) + '/revoke', { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      toast(res.ok ? 'Session revoked' : (data.error || 'Revoke failed'), res.ok ? 'success' : 'error');
      refreshSessionsStatus();
    }

    // ---- notifications ----------------------------------------------
    const EVENT_LABELS = {
      worker_down: 'Worker stopped',
      worker_error: 'Worker errors',
      disk: 'Disk usage',
      cert: 'TLS certificate',
      update: 'Panel update',
      opencode: 'OpenCode',
      login_fail: 'Login lockout',
      backup: 'Backups',
      recovery: 'Recovery notices',
    };

    async function openNotificationsModal() {
      document.getElementById('notifications-modal').classList.remove('hidden');
      const res = await apiFetch('/api/notifications');
      const cfg = (await res.json()).config || {};
      document.getElementById('notify-enabled').checked = cfg.enabled !== false;
      document.getElementById('notify-severity').value = cfg.min_severity || 'warning';
      const slider = document.getElementById('notify-severity-slider');
      if (slider) slider.value = Math.max(0, SEVERITY_HINTS.findIndex((h) => h.v === (cfg.min_severity || 'warning')));
      renderSeverityHint();
      document.getElementById('notify-throttle').value = Math.max(1, Math.round((cfg.throttle_seconds || 900) / 60));
      document.getElementById('notify-events').innerHTML = Object.entries(EVENT_LABELS).map(([key, label]) => `
        <label class="settings-check"><input type="checkbox" data-event="${key}" ${cfg.events?.[key] !== false ? 'checked' : ''}> ${label}</label>`).join('');
      const ch = cfg.channels || {};
      const set = (id, value) => { const el = document.getElementById(id); if (el) el.value = value ?? ''; };
      document.getElementById('notify-telegram-enabled').checked = Boolean(ch.telegram?.enabled);
      set('notify-telegram-chat', ch.telegram?.chat_id);
      document.getElementById('notify-webhook-enabled').checked = Boolean(ch.webhook?.enabled);
      set('notify-webhook-url', ch.webhook?.url);
      document.getElementById('notify-email-enabled').checked = Boolean(ch.email?.enabled);
      set('notify-email-host', ch.email?.smtp_host);
      set('notify-email-port', ch.email?.smtp_port || 587);
      set('notify-email-user', ch.email?.username);
      set('notify-email-from', ch.email?.from);
      set('notify-email-to', Array.isArray(ch.email?.to) ? ch.email.to.join(', ') : (ch.email?.to || ''));
      document.getElementById('notify-ntfy-enabled').checked = Boolean(ch.ntfy?.enabled);
      set('notify-ntfy-url', ch.ntfy?.url || 'https://ntfy.sh');
      set('notify-ntfy-topic', ch.ntfy?.topic);
      const chState = (id, on, txt) => { const el = document.getElementById(id); if (el) { el.textContent = txt; el.style.color = on ? 'var(--green)' : 'var(--muted)'; } };
      chState('nc-telegram-state', Boolean(ch.telegram?.enabled), ch.telegram?.enabled ? 'enabled' : 'off');
      chState('nc-webhook-state', Boolean(ch.webhook?.enabled), ch.webhook?.enabled ? 'enabled' : 'off');
      chState('nc-email-state', Boolean(ch.email?.enabled), ch.email?.enabled ? 'enabled' : 'off');
      chState('nc-ntfy-state', Boolean(ch.ntfy?.enabled), ch.ntfy?.enabled ? 'enabled' : 'off');
      document.getElementById('notify-msg').textContent = '';
      renderNotifyHistory();
    }

    const SEVERITY_HINTS = [
      { v: 'info', label: 'Info & up', example: 'Everything is sent — including informational notices like a finished backup or a worker recovery.' },
      { v: 'warning', label: 'Warning & up', example: 'Recommended. Sends warnings (disk above threshold, high CPU) and critical errors, but skips routine info.' },
      { v: 'critical', label: 'Critical only', example: 'Only serious failures — worker crashes, certificate expiry, disk nearly full.' },
    ];
    function renderSeverityHint() {
      const slider = document.getElementById('notify-severity-slider');
      if (!slider) return;
      const val = Number(slider.value);
      document.getElementById('notify-severity').value = SEVERITY_HINTS[val].v;
      const hint = document.getElementById('notify-severity-hint');
      if (hint) hint.textContent = SEVERITY_HINTS[val].example;
      const labels = document.querySelectorAll('#notify-severity-labels span');
      labels.forEach((l, i) => l.classList.toggle('active', i === val));
    }

    async function renderNotifyHistory() {
      const el = document.getElementById('notify-history');
      if (!el) return;
      el.textContent = 'Loading…';
      try {
        const res = await apiFetch('/api/notifications/history?days=30');
        const data = await res.json();
        const events = data.events || [];
        el.innerHTML = events.length ? events.slice(0, 80).map((e) => {
          const cls = e.ok ? 'ok' : (e.status === 'sent' ? 'ok' : '');
          return `<div class="notify-hist-row ${cls}">
            <span class="muted" title="${new Date(e.ts * 1000).toLocaleString()}">${relTime(e.ts)}</span>
            <span><strong>${esc(e.channel === '-' ? 'Suppressed' : e.channel)}</strong> <span class="muted">· ${esc(e.event)}</span> ${esc(e.title || '')}</span>
            <span class="muted">${esc(e.ok ? 'sent' : e.status || 'failed')}</span>
          </div>`;
        }).join('') : '<div class="empty-state">Nothing sent or attempted in the last 30 days.</div>';
      } catch (e) {
        el.textContent = 'Could not load history';
      }
    }

    function closeNotificationsModal() { document.getElementById('notifications-modal').classList.add('hidden'); }

    // ---- backup ------------------------------------------------------
    let backupTimer = null;

    function fmtBytes(n) {
      if (!Number.isFinite(Number(n)) || n <= 0) return '—';
      const units = ['B', 'KB', 'MB', 'GB', 'TB'];
      let i = 0, v = Number(n);
      while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
      return `${v.toFixed(v < 10 && i > 0 ? 1 : 0)} ${units[i]}`;
    }

    function backupStatusPill(status) {
      const map = { ok: ['ok', 'OK'], partial:['warn','Incomplete'], ok_with_errors: ['warn', 'with errors'], failed: ['err', 'failed'], running: ['ok', 'running…'], busy: ['warn', 'busy — already running'], skipped: ['warn', 'skipped'] };
      const [cls, label] = map[status] || ['muted', status || 'never'];
      return `<span class="pill pill-${cls}">${esc(label)}</span>`;
    }

    async function loadBackupPanel() {
      const statusEl = document.getElementById('bk-status');
      if (!statusEl) return;
      try {
        const [metaRes, histRes] = await Promise.all([
          apiFetch('/api/backup'),
          apiFetch('/api/backup/history?limit=20'),
        ]);
        const data = await metaRes.json();
        const runs = (await histRes.json()).runs || [];
        const s = data.status || {};
        const timer = data.timer || {};
        const nextRun = timer.next_run ? new Date(timer.next_run * 1000).toLocaleString() : '—';
        const lastRun = s.last_run_ts ? `${relTime(s.last_run_ts)} · ${(s.duration_s || 0).toFixed(0)}s` : 'never';
        statusEl.innerHTML = `
          <div class="settings-note" style="margin-bottom:6px">
            Daily attempt: ${lastRun} ${backupStatusPill(s.status)}
            <div>Last successful daily backup: ${s.daily?.last_success?relTime(s.daily.last_success):'unconfirmed'}</div>
            <div>Verification ${backupStatusPill(s.verify?.status)} · Maintenance ${backupStatusPill(s.maintain?.status)}</div>
            ${s.running?`<div>Running: ${esc(s.running.kind)}</div>`:''}
            ${s.message ? `<div class="muted">${esc(String(s.message).slice(0, 300))}</div>` : ''}
            <div class="muted">Next scheduled run: ${esc(nextRun)} · next maintenance: ${timer.next_maintain ? new Date(timer.next_maintain * 1000).toLocaleString() : '—'} · next verify: ${timer.next_verify ? new Date(timer.next_verify * 1000).toLocaleString() : '—'}</div>
          </div>
          ${(data.databases || []).length ? `<div class="muted">Found databases: ${(data.databases || []).map((d) => `${esc(d.container)} (${esc(d.engine)})`).join(', ')}</div>` : '<div class="muted">No database containers found (still backing up host paths).</div>'}
          ${(s.containers || []).length ? `<div class="muted">Last dumps: ${(s.containers || []).map((d) => `${esc(d.container)}: ${d.ok ? 'OK' : 'FAILED'} ${fmtBytes(d.size)}`).join(' · ')}</div>` : ''}
          ${data.problems?.length ? `<div class="err">${esc(data.problems.join(' · '))}</div>` : ''}`;
        document.getElementById('bk-history').innerHTML = runs.length ? runs.map((r) => `
          <div class="notify-hist-row ${r.status === 'ok' ? 'ok' : ''}">
            <span class="muted" title="${new Date(r.ts * 1000).toLocaleString()}">${relTime(r.ts)}</span>
            <span><strong>${esc(r.kind)}</strong> ${backupStatusPill(r.status)} <span class="muted">${esc((r.message || '').slice(0, 120))}</span></span>
            <span class="muted">${(r.duration_s || 0).toFixed(0)}s</span>
          </div>`).join('') : '<div class="empty-state">No backup runs recorded yet.</div>';

        const c = data.config || {};
        const restic = c.restic || {};
        const dbs = c.databases || {};
        document.getElementById('bk-enabled').checked = c.enabled !== false;
        document.getElementById('bk-include-redis').checked = dbs.include_redis === true;
        document.getElementById('bk-schedule').value = c.schedule || '';
        document.getElementById('bk-timezone').value = c.timezone || '';
        document.getElementById('bk-maintain-schedule').value = c.maintain_schedule || '';
        document.getElementById('bk-repository').value = restic.repository || '';
        document.getElementById('bk-env-file').value = restic.env_file || '';
        document.getElementById('bk-excludes-file').value = restic.excludes_file || '';
        document.getElementById('bk-paths').value = (restic.paths || []).join(' ');
        document.getElementById('bk-dump-dir').value = c.dump_dir || '';
        document.getElementById('bk-healthcheck').value = c.healthcheck_url || '';
        document.getElementById('bk-keep-dumps').value = c.keep_dumps_days || 7;
        document.getElementById('bk-keep-daily').value = restic.keep_daily ?? 7;
        document.getElementById('bk-keep-last').value = restic.keep_last ?? 1;

        clearTimeout(backupTimer);
        if (s.running || s.status === 'running') backupTimer = setTimeout(loadBackupPanel, 4000);
      } catch (e) {
        statusEl.textContent = 'Could not load backup status';
      }
    }

    async function openBackupModal() {
      document.getElementById('backup-modal').classList.remove('hidden');
      document.getElementById('bk-msg').textContent = '';
      await loadBackupPanel();
    }

    function closeBackupModal() {
      document.getElementById('backup-modal').classList.add('hidden');
      clearTimeout(backupTimer);
    }

    async function backupRun(kind) {
      const msgEl = document.getElementById('bk-msg');
      msgEl.textContent = '';
      const res = await apiFetch('/api/backup/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        toast(`Backup ${kind} started`, 'success');
        await loadBackupPanel();
      } else {
        msgEl.textContent = data.error || 'Could not start backup';
      }
    }

    function backupSettingsPayload() {
      const val = (id) => document.getElementById(id)?.value?.trim() || '';
      const num = (id, def) => { const n = Number(val(id)); return Number.isFinite(n) && val(id) !== '' ? n : def; };
      return {
        enabled: document.getElementById('bk-enabled').checked,
        schedule: val('bk-schedule') || '*-*-* 02:15:00',
        maintain_schedule: val('bk-maintain-schedule') || 'Sun *-*-* 04:30:00',
        timezone: val('bk-timezone'),
        dump_dir: val('bk-dump-dir') || '/var/backups/agentcontrol',
        keep_dumps_days: num('bk-keep-dumps', 7),
        healthcheck_url: val('bk-healthcheck'),
        databases: {
          include_redis: document.getElementById('bk-include-redis').checked,
        },
        restic: {
          repository: val('bk-repository'),
          password: document.getElementById('bk-password').value,
          env_file: val('bk-env-file'),
          excludes_file: val('bk-excludes-file'),
          paths: val('bk-paths').split(/\s+/).filter(Boolean),
          keep_daily: num('bk-keep-daily', 7),
          keep_last: num('bk-keep-last', 1),
        },
      };
    }

    async function saveBackupSettings() {
      const msgEl = document.getElementById('bk-msg');
      msgEl.textContent = '';
      const res = await apiFetch('/api/backup/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(backupSettingsPayload()),
      });
      const data = await res.json().catch(() => ({}));
      msgEl.textContent = res.ok ? 'Saved — timers updated.' : (data.error || 'Save failed');
      msgEl.style.color = res.ok ? 'var(--green)' : 'var(--red)';
      if (res.ok) {
        document.dispatchEvent(new Event('settings-saved'));
        toast('Backup settings saved', 'success');
        const pw = document.getElementById('bk-password');
        if (pw) pw.value = '';
        await loadBackupPanel();
      }
    }

    async function backupTestAlert() {
      const msgEl = document.getElementById('bk-msg');
      const res = await apiFetch('/api/backup/test-alert', { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      msgEl.textContent = data.ok ? 'Test alert sent through the configured channels.' : (data.error || 'Test failed');
      msgEl.style.color = data.ok ? 'var(--green)' : 'var(--red)';
    }

    // ---- opencode model favorites (browser localStorage ↔ panel) ------
    const MODEL_STORE_KEY = 'opencode.global.dat:model';

    function readBrowserModelStore() {
      try { return JSON.parse(localStorage.getItem(MODEL_STORE_KEY) || 'null'); } catch { return null; }
    }

    function mergeModelStores(local, shared) {
      const clean = (v) => (v && typeof v === 'object') ? v : {};
      const localS = clean(local), sharedS = clean(shared);
      const keyOf = (m) => `${m.providerID || ''}/${m.modelID || ''}`;
      const union = (a, b) => {
        const seen = new Set((a || []).map(keyOf));
        return [...(a || []), ...(b || []).filter((m) => m && !seen.has(keyOf(m)))];
      };
      const variants = { ...(sharedS.variant || {}), ...(localS.variant || {}) };
      return {
        user: union(sharedS.user, localS.user),
        recent: union(sharedS.recent, localS.recent).slice(0, 30),
        favorite: union(sharedS.favorite, localS.favorite),
        variant: variants,
      };
    }

    async function pushModelStore() {
      const msg = document.getElementById('oc-model-store-msg');
      const store = readBrowserModelStore();
      if (!store) { msg.textContent = 'No favorites in this browser yet.'; return; }
      const res = await apiFetch('/api/opencode/model-store', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model_store: store }),
      });
      msg.textContent = res.ok ? 'Saved on panel — publish it via Fleet → Shared settings.' : 'Save failed';
      msg.style.color = res.ok ? 'var(--green)' : 'var(--red)';
    }

    async function applyModelStore() {
      const msg = document.getElementById('oc-model-store-msg');
      const res = await apiFetch('/api/opencode/model-store');
      const data = await res.json().catch(() => ({}));
      const shared = data.model_store;
      if (!shared || !Object.keys(shared).length) { msg.textContent = 'Nothing stored on the panel yet.'; return; }
      const merged = mergeModelStores(readBrowserModelStore(), shared);
      localStorage.setItem(MODEL_STORE_KEY, JSON.stringify(merged));
      msg.textContent = 'Merged into this browser — reload OpenCode to see the favorites.';
      msg.style.color = 'var(--green)';
    }

    function notificationPayload() {
      const events = {};
      document.querySelectorAll('#notify-events [data-event]').forEach((el) => { events[el.dataset.event] = el.checked; });
      const val = (id) => document.getElementById(id)?.value?.trim() || '';
      return {
        enabled: document.getElementById('notify-enabled').checked,
        min_severity: document.getElementById('notify-severity').value,
        throttle_seconds: (Number(document.getElementById('notify-throttle').value) || 15) * 60,
        events,
        channels: {
          telegram: { enabled: document.getElementById('notify-telegram-enabled').checked, bot_token: document.getElementById('notify-telegram-token').value, chat_id: val('notify-telegram-chat') },
          webhook: { enabled: document.getElementById('notify-webhook-enabled').checked, url: val('notify-webhook-url'), secret: document.getElementById('notify-webhook-secret').value },
          email: {
            enabled: document.getElementById('notify-email-enabled').checked,
            smtp_host: val('notify-email-host'),
            smtp_port: Number(val('notify-email-port')) || 587,
            username: val('notify-email-user'),
            password: document.getElementById('notify-email-pass').value,
            from: val('notify-email-from'),
            to: val('notify-email-to').split(',').map((x) => x.trim()).filter(Boolean),
          },
          ntfy: { enabled: document.getElementById('notify-ntfy-enabled').checked, url: val('notify-ntfy-url') || 'https://ntfy.sh', topic: val('notify-ntfy-topic') },
        },
      };
    }

    async function saveNotifications() {
      const msgEl = document.getElementById('notify-msg');
      const res = await apiFetch('/api/notifications', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(notificationPayload()),
      });
      const data = await res.json().catch(() => ({}));
      msgEl.textContent = res.ok ? 'Saved.' : (data.error || 'Save failed');
      msgEl.style.color = res.ok ? 'var(--green)' : 'var(--red)';
      if (res.ok) toast('Notification settings saved', 'success');
    }

    async function testNotifyChannel(channel) {
      const msgEl = document.getElementById('notify-msg');
      await saveNotifications();
      if (msgEl.textContent !== 'Saved.') return;
      const res = await apiFetch('/api/notifications/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ channel }),
      });
      const data = await res.json().catch(() => ({}));
      msgEl.textContent = data.ok ? `Test sent via ${channel}.` : (data.error || 'Test failed');
      msgEl.style.color = data.ok ? 'var(--green)' : 'var(--red)';
    }

    // ---- audit -------------------------------------------------------
    function relTime(ts) {
      const s = Math.max(0, Math.floor(Date.now() / 1000 - ts));
      if (s < 60) return 'just now';
      if (s < 3600) return `${Math.floor(s / 60)}m ago`;
      if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
      if (s < 86400 * 30) return `${Math.floor(s / 86400)}d ago`;
      return `${Math.floor(s / 86400 / 30)}mo ago`;
    }

    let auditEvents = [];
    async function openAuditModal() {
      document.getElementById('audit-modal').classList.remove('hidden');
      await refreshAudit();
    }
    function closeAuditModal() { document.getElementById('audit-modal').classList.add('hidden'); }
    function renderAudit() {
      const el = document.getElementById('audit-list');
      const q = (document.getElementById('audit-search')?.value || '').toLowerCase();
      const act = document.getElementById('audit-filter')?.value || 'all';
      const rows = auditEvents
        .filter((e) => (act === 'all' || e.action.startsWith(act)) &&
          (!q || JSON.stringify([e.action, e.actor, e.role, e.ip, e.ua, e.target]).toLowerCase().includes(q)))
        .map((e) => {
          const t = new Date(e.ts * 1000);
          const hm = `${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}`;
          return `
          <div class="audit-row">
            <span class="muted" title="${t.toLocaleString()}">${relTime(e.ts)}<br><small>${String(t.getDate()).padStart(2, '0')} ${t.toLocaleString('en', { month: 'short' })} ${hm}</small></span>
            <span>${esc(e.actor)} <span class="muted">(${esc(e.role)})</span><br><small class="muted">${esc(e.ua || '—')}</small></span>
            <span><strong>${esc(e.action)}</strong> ${e.target ? '· ' + esc(e.target) : ''} <span class="muted">· ${esc(e.ip || '—')}</span></span>
          </div>`;
        }).join('');
      el.innerHTML = rows || '<div class="empty-state">No matching audit events.</div>';
    }
    async function refreshAudit() {
      const el = document.getElementById('audit-list');
      el.textContent = 'Loading…';
      try {
        const res = await apiFetch('/api/audit?limit=300');
        const data = await res.json();
        auditEvents = data.events || [];
        renderAudit();
      } catch (e) {
        el.innerHTML = `<div class="error-state">${esc(e.message || 'Could not load audit')}</div>`;
      }
    }

    // ---- tokens ------------------------------------------------------
    async function openTokensModal() {
      document.getElementById('tokens-modal').classList.remove('hidden');
      document.getElementById('token-new').classList.add('hidden');
      await refreshTokens();
    }
    function closeTokensModal() { document.getElementById('tokens-modal').classList.add('hidden'); document.getElementById('token-new').textContent = ''; }
    async function refreshTokens() {
      const el = document.getElementById('tokens-list');
      try {
        const res = await apiFetch('/api/tokens');
        const data = await res.json();
        const tokens = data.tokens || [];
        const active = tokens.filter((t) => !t.revoked_at)
          .sort((a, b) => (b.last_used_at || 0) - (a.last_used_at || 0));
        const revoked = tokens.filter((t) => t.revoked_at);
        const row = (t) => {
          const used = t.last_used_at ? relTime(t.last_used_at) : 'never used';
          return `
          <div class="audit-row">
            <span class="muted" title="Created">${new Date(t.created_at * 1000).toLocaleDateString()}</span>
            <span>${esc(t.name)} <span class="muted">(${esc(t.role)})</span><br><small class="muted">Last used: ${used}</small></span>
            <span>${t.revoked_at ? '<span class="badge bad">revoked</span>' : `<button class="btn btn-ghost btn-sm" type="button" data-action="revokeToken" data-arg="${esc(t.id)}">Revoke</button>`}</span>
          </div>`;
        };
        el.innerHTML =
          (active.map(row).join('') || '<div class="empty-state">No active tokens.</div>') +
          (revoked.length ? `<div class="section-title" style="margin:10px 0 2px">Revoked · ${revoked.length}</div>` + revoked.map(row).join('') : '');
      } catch (e) {
        el.innerHTML = `<div class="error-state">${esc(e.message || 'Could not load tokens')}</div>`;
      }
    }
    async function createToken() {
      const name = document.getElementById('token-name').value.trim();
      const role = document.getElementById('token-role').value;
      if (!name) { toast('Token name is required', 'error'); return; }
      const res = await apiFetch('/api/tokens', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, role }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { toast(data.error || 'Create failed', 'error'); return; }
      const el = document.getElementById('token-new');
      el.textContent = `Copy now (shown once): ${data.token}`;
      el.classList.remove('hidden');
      document.getElementById('token-name').value = '';
      await refreshTokens();
    }
    async function revokeToken(id) {
      if (!confirm('Revoke this token? Clients using it will stop working.')) return;
      const res = await apiFetch('/api/tokens/' + encodeURIComponent(id) + '/revoke', { method: 'POST' });
      toast(res.ok ? 'Token revoked' : 'Revoke failed', res.ok ? 'success' : 'error');
      await refreshTokens();
    }

    // ---- hidden projects --------------------------------------------
    async function openHiddenModal() {
      document.getElementById('hidden-modal').classList.remove('hidden');
      const el = document.getElementById('hidden-list');
      try {
        const res = await apiFetch('/api/hidden');
        const data = await res.json();
        el.innerHTML = (data.hidden || []).map((h) => `
          <div class="session-row"><span>${esc(h.name)}</span>
          <button class="btn btn-ghost btn-sm" type="button" data-action="unhideProject" data-arg="${esc(h.name)}">Restore</button></div>`).join('')
          || '<div class="empty-state">No hidden projects.</div>';
      } catch (e) {
        el.innerHTML = `<div class="error-state">${esc(e.message || 'Could not load hidden projects')}</div>`;
      }
    }
    function closeHiddenModal() { document.getElementById('hidden-modal').classList.add('hidden'); }
    async function unhideProject(name) {
      const res = await apiFetch('/api/unhide/' + encodeURIComponent(name), { method: 'POST' });
      toast(res.ok ? 'Project restored' : 'Restore failed', res.ok ? 'success' : 'error');
      if (res.ok) { await openHiddenModal(); lastFoldersJson = ''; refreshAll(); }
    }

    // ---- terminal ----------------------------------------------------
    let terminalSocket = null;
    let terminalInstance = null;
    let terminalFit = null;
    let terminalResizeObserver = null;
    let terminalAssetsPromise = null;
    let terminalFitFrame = 0;
    let terminalGeneration = 0;
    let terminalSelectionTimer = null;
    let terminalLastCopied = '';

    function ensureTerminalAssets() {
      if (window.Terminal && window.FitAddon && window.FitAddon.FitAddon) return Promise.resolve();
      if (terminalAssetsPromise) return terminalAssetsPromise;
      terminalAssetsPromise = (async () => {
        if (!document.querySelector('link[data-terminal-css]')) {
          await new Promise((resolve) => {
            const link = document.createElement('link');
            link.rel = 'stylesheet';
            link.href = '/static/vendor/xterm/xterm.css';
            link.dataset.terminalCss = '1';
            link.onload = () => resolve();
            link.onerror = () => resolve();
            document.head.appendChild(link);
          });
        }
        const loadScript = (src) => new Promise((resolve, reject) => {
          const existing = document.querySelector(`script[data-terminal-src="${src}"]`);
          if (existing) {
            if (existing.dataset.loaded === '1') resolve();
            else {
              existing.addEventListener('load', () => resolve(), { once: true });
              existing.addEventListener('error', () => reject(new Error('Could not load terminal component')), { once: true });
            }
            return;
          }
          const script = document.createElement('script');
          script.src = src;
          script.async = true;
          script.dataset.terminalSrc = src;
          script.onload = () => { script.dataset.loaded = '1'; resolve(); };
          script.onerror = () => reject(new Error('Could not load terminal component'));
          document.head.appendChild(script);
        });
        if (!window.Terminal) await loadScript('/static/vendor/xterm/xterm.js');
        if (!window.FitAddon || !window.FitAddon.FitAddon) await loadScript('/static/vendor/xterm/addon-fit.js');
        if (!window.Terminal || !window.FitAddon || !window.FitAddon.FitAddon) throw new Error('Terminal component unavailable');
      })();
      return terminalAssetsPromise.catch((error) => { terminalAssetsPromise = null; throw error; });
    }

    function setTerminalStatus(text, kind = '') {
      const el = document.getElementById('terminal-status');
      if (!el) return;
      el.textContent = text;
      el.className = 'terminal-status' + (kind ? ' ' + kind : '');
    }

    function terminalTheme() {
      const theme = document.documentElement.dataset.theme || 'light';
      const light = theme !== 'dark' && theme !== 'nord';
      return light
        ? {
            background: '#f7f9fd', foreground: '#1b2233', cursor: '#2563eb',
            cursorAccent: '#f7f9fd', selectionBackground: 'rgba(37,99,235,.22)',
            black: '#1b2233', red: '#c53030', green: '#087f5b', yellow: '#946200',
            blue: '#1d4ed8', magenta: '#7c3aed', cyan: '#0e7490', white: '#64748b',
            brightBlack: '#475569', brightRed: '#dc2626', brightGreen: '#059669',
            brightYellow: '#a16207', brightBlue: '#2563eb', brightMagenta: '#8b5cf6',
            brightCyan: '#0891b2', brightWhite: '#1b2233',
          }
        : {
            background: '#0f131b', foreground: '#eef1f6', cursor: '#5b8cff',
            cursorAccent: '#0f131b', selectionBackground: 'rgba(91,140,255,.28)',
          };
    }

    function fitTerminal() {
      if (!terminalInstance || !terminalFit) return;
      cancelAnimationFrame(terminalFitFrame);
      terminalFitFrame = requestAnimationFrame(() => {
        if (!terminalInstance || !terminalFit) return;
        try { terminalFit.fit(); } catch (_) {}
      });
    }

    function sendTerminalSize() {
      if (!terminalInstance || !terminalFit) return;
      try { terminalFit.fit(); } catch (_) {}
      if (terminalSocket && terminalSocket.readyState === WebSocket.OPEN) {
        try {
          terminalSocket.send(JSON.stringify({ t: 'r', c: terminalInstance.cols, r: terminalInstance.rows }));
        } catch (_) {}
      }
    }

    function updateTerminalFullscreenUi(active) {
      const modal = document.getElementById('terminal-modal');
      if (!modal) return;
      modal.classList.toggle('terminal-fullscreen', Boolean(active));
      const btn = document.getElementById('terminal-fullscreen-btn');
      if (btn) {
        btn.textContent = active ? 'Exit fullscreen' : 'Fullscreen';
        btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      }
      fitTerminal();
      setTimeout(sendTerminalSize, 60);
      setTimeout(sendTerminalSize, 260);
    }

    function toggleTerminalFullscreen(force) {
      const modal = document.getElementById('terminal-modal');
      if (!modal) return;
      const next = typeof force === 'boolean' ? force : !modal.classList.contains('terminal-fullscreen');
      updateTerminalFullscreenUi(next);
      try {
        if (next) {
          if (modal.requestFullscreen && document.fullscreenElement !== modal) modal.requestFullscreen().catch(() => {});
        } else if (document.fullscreenElement) {
          document.exitFullscreen().catch(() => {});
        }
      } catch (_) {}
    }

    document.addEventListener('fullscreenchange', () => {
      const modal = document.getElementById('terminal-modal');
      if (!modal || modal.classList.contains('hidden')) return;
      updateTerminalFullscreenUi(document.fullscreenElement === modal);
    });

    async function pasteTerminal() {
      if (!terminalInstance || !terminalSocket || terminalSocket.readyState !== WebSocket.OPEN) {
        setTerminalStatus('not connected', 'bad');
        return;
      }
      let text = '';
      try {
        if (navigator.clipboard && window.isSecureContext) text = await navigator.clipboard.readText();
      } catch (_) {}
      if (!text) text = window.prompt('Paste text here (Ctrl+V / Cmd+V), then press OK:', '') || '';
      if (!text) return;
      try { terminalInstance.focus(); terminalInstance.paste(text); } catch (_) {}
    }

    function fallbackCopyTerminalSelection(text, done) {
      try {
        const area = document.createElement('textarea');
        area.value = text;
        area.setAttribute('readonly', '');
        area.style.position = 'fixed';
        area.style.opacity = '0';
        document.body.appendChild(area);
        area.select();
        const ok = document.execCommand('copy');
        area.remove();
        if (ok && done) done();
      } catch (_) {}
    }

    function copyTerminalSelection() {
      if (!terminalInstance) return;
      const text = terminalInstance.getSelection();
      if (!text) {
        terminalLastCopied = '';
        return;
      }
      if (text === terminalLastCopied) return;
      terminalLastCopied = text;
      const done = () => {
        if (!terminalSocket || terminalSocket.readyState !== WebSocket.OPEN) return;
        setTerminalStatus('copied', 'ok');
        setTimeout(() => {
          if (terminalSocket && terminalSocket.readyState === WebSocket.OPEN) setTerminalStatus('connected', 'ok');
        }, 1200);
      };
      if (navigator.clipboard && navigator.clipboard.writeText && window.isSecureContext) {
        navigator.clipboard.writeText(text).then(done).catch(() => fallbackCopyTerminalSelection(text, done));
      } else {
        fallbackCopyTerminalSelection(text, done);
      }
    }

    function scheduleTerminalSelectionCopy(delay = 120) {
      clearTimeout(terminalSelectionTimer);
      terminalSelectionTimer = setTimeout(() => {
        terminalSelectionTimer = null;
        copyTerminalSelection();
      }, delay);
    }

    async function openTerminal() {
      if (!confirm('Open a shell as the panel service user on this host?')) return;
      const modal = document.getElementById('terminal-modal');
      const container = document.getElementById('terminal-view');
      const generation = ++terminalGeneration;
      modal.classList.remove('hidden');
      updateTerminalFullscreenUi(false);
      container.replaceChildren();
      setTerminalStatus('loading…');
      try {
        await ensureTerminalAssets();
      } catch (e) {
        setTerminalStatus(e.message || 'terminal unavailable', 'bad');
        container.textContent = e.message || 'Could not load terminal.';
        return;
      }
      if (generation !== terminalGeneration || modal.classList.contains('hidden')) return;
      const term = new window.Terminal({
        cursorBlink: true,
        convertEol: false,
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
        fontSize: 13,
        scrollback: 5000,
        theme: terminalTheme(),
      });
      const fit = new window.FitAddon.FitAddon();
      term.loadAddon(fit);
      term.open(container);
      terminalInstance = term;
      terminalFit = fit;
      terminalLastCopied = '';
      term.onSelectionChange(() => scheduleTerminalSelectionCopy(140));
      if (term.element) {
        term.element.addEventListener('mouseup', () => scheduleTerminalSelectionCopy(0));
        term.element.addEventListener('touchend', () => scheduleTerminalSelectionCopy(0));
      }
      setTerminalStatus('connecting…');
      const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
      const ws = new WebSocket(`${scheme}://${location.host}/api/terminal/ws`);
      terminalSocket = ws;
      ws.binaryType = 'arraybuffer';
      term.onData((data) => { if (ws.readyState === WebSocket.OPEN) ws.send(data); });
      term.onResize(({ cols, rows }) => {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ t: 'r', c: cols, r: rows }));
      });
      ws.onopen = () => {
        if (terminalSocket !== ws) return;
        setTerminalStatus('connected', 'ok');
        sendTerminalSize();
        term.focus();
      };
      ws.onmessage = (event) => {
        if (terminalSocket !== ws) return;
        if (typeof event.data === 'string') term.write(event.data);
        else if (event.data instanceof ArrayBuffer) term.write(new Uint8Array(event.data));
        else if (event.data instanceof Blob) {
          event.data.arrayBuffer().then((buffer) => {
            if (terminalSocket === ws && terminalInstance === term) term.write(new Uint8Array(buffer));
          }).catch(() => {});
        }
      };
      ws.onclose = () => {
        if (terminalSocket !== ws) return;
        setTerminalStatus('disconnected', 'bad');
        try { term.write('\r\n\x1b[31m[disconnected]\x1b[0m\r\n'); } catch (_) {}
        terminalSocket = null;
      };
      ws.onerror = () => {
        if (terminalSocket !== ws) return;
        setTerminalStatus('connection error', 'bad');
      };
      if (terminalResizeObserver) terminalResizeObserver.disconnect();
      if (window.ResizeObserver) {
        terminalResizeObserver = new ResizeObserver(() => fitTerminal());
        terminalResizeObserver.observe(container);
      }
      setTimeout(sendTerminalSize, 80);
      setTimeout(sendTerminalSize, 320);
      term.focus();
    }

    function closeTerminal() {
      ++terminalGeneration;
      const modal = document.getElementById('terminal-modal');
      if (document.fullscreenElement && document.fullscreenElement === modal) {
        try { document.exitFullscreen().catch(() => {}); } catch (_) {}
      }
      if (terminalSocket) {
        const ws = terminalSocket;
        terminalSocket = null;
        try { ws.close(); } catch (_) {}
      }
      if (terminalResizeObserver) {
        terminalResizeObserver.disconnect();
        terminalResizeObserver = null;
      }
      if (terminalInstance) {
        try { terminalInstance.dispose(); } catch (_) {}
      }
      terminalInstance = null;
      terminalFit = null;
      if (modal) {
        modal.classList.remove('terminal-fullscreen');
        modal.classList.add('hidden');
      }
      const btn = document.getElementById('terminal-fullscreen-btn');
      if (btn) {
        btn.textContent = 'Fullscreen';
        btn.setAttribute('aria-pressed', 'false');
      }
      const container = document.getElementById('terminal-view');
      if (container) container.replaceChildren();
      setTerminalStatus('not connected');
    }

    // ---- OpenCode / agent updates ------------------------------------
    async function refreshAgentStatus() {
      const el = document.getElementById('agent-version-status');
      try {
        const res = await apiFetch('/api/agent/status');
        const data = await res.json();
        el.textContent = data.installed ? `agent ${data.version || '?'}` : 'agent CLI not installed';
        el.className = 'api-key-hint' + (data.installed ? ' ok' : '');
        const logEl = document.getElementById('agent-update-log');
        if (data.log_tail) { logEl.textContent = data.log_tail; logEl.classList.remove('hidden'); }
      } catch (_) {}
    }

    async function updateAgent() {
      if (!confirm('Download and install the latest Cursor agent CLI on this server?')) return;
      const res = await apiFetch('/api/agent/update', { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      toast(res.ok ? 'Agent update started' : (data.error || 'Update failed'), res.ok ? 'success' : 'error');
      if (res.ok) setTimeout(refreshAgentStatus, 6000);
    }

    let ocCheckTimer,ocCheckSequence=0,ocInstalling=false;

    function renderOpencodeInstallBanner(installed, seconds=null) {
      const banner = document.getElementById('opencode-update-banner');
      if (!banner) return;
      banner.classList.remove('hidden');
      banner.replaceChildren();
      if (seconds !== null) {
        banner.textContent=`Installing OpenCode… ${seconds}s elapsed. This can take several minutes.`;
        return;
      }
      banner.append(installed ? 'OpenCode installation is incomplete. ' : 'OpenCode is not installed. ');
      const btn=document.createElement('button');
      btn.type='button';btn.className='btn btn-sm btn-primary';btn.textContent='Install now';
      btn.title='Download and install OpenCode on this server';
      btn.addEventListener('click',installOpencodeFromBanner);
      banner.append(btn);
    }

    async function installOpencodeFromBanner() {
      if (ocInstalling || !featureFlags.opencode_enabled) return;
      const installUrl='/api/opencode/install';
      let aborted=false,canRefresh=true;
      try {
        let installation=await (await apiFetch(installUrl)).json();
        if (installation.status !== 'installing' && installation.status !== 'ready') {
          const prompt=installation.status === 'failed' && installation.error
            ? `Previous OpenCode installation failed (${installation.error}). Retry now? This downloads the official release and can take several minutes. Existing chats and settings are kept.`
            : 'Install OpenCode on this server? This downloads the official release and can take several minutes. Existing chats and settings are kept.';
          if (!confirm(prompt)) return;
        }
        if (installation.status !== 'ready') {
          ocInstalling=true;
          renderOpencodeInstallBanner(false,0);
          if (installation.status !== 'installing') {
            const start=await apiFetch(installUrl,{method:'POST'});
            installation=await start.json().catch(()=>({}));
            if (!start.ok && installation.status !== 'installing') throw new Error(installation.error||'Could not start OpenCode installation.');
          }
          const started=Date.now();
          while (installation.status === 'installing') {
            if (!featureFlags.opencode_enabled) { aborted=true; break; }
            renderOpencodeInstallBanner(false,Math.round((Date.now()-started)/1000));
            await new Promise(resolve=>setTimeout(resolve,2500));
            installation=await (await apiFetch(installUrl)).json();
          }
          if (aborted) return;
          if (installation.status !== 'ready') throw new Error(installation.error||'OpenCode installation failed.');
          toast('OpenCode installed.','success');
        }
      } catch (e) {
        if (e.message === 'unauthorized' || e.message === 'setup') canRefresh=false;
        else toast(e.message||'OpenCode installation failed.','error');
      } finally {
        ocInstalling=false;
        if (canRefresh && featureFlags.opencode_enabled && !aborted) {
          await refreshAll();
          await checkOpencodeUpdate();
          if (!document.getElementById('settings-modal').classList.contains('hidden')) await loadSettingsPanel();
        } else {
          renderOpencodeUpdateBanner(null);
        }
      }
    }

    function renderOpencodeUpdateBanner(data) {
      const banner = document.getElementById('opencode-update-banner');
      if (!banner) return;
      if (!featureFlags.opencode_enabled) {
        banner.classList.add('hidden');
        banner.replaceChildren();
        return;
      }
      if (ocInstalling) return;
      if (!data) {
        banner.classList.add('hidden');
        banner.replaceChildren();
        return;
      }
      if (data.install_required) {
        renderOpencodeInstallBanner(Boolean(data.installed));
        return;
      }
      if (!data.update_available || !data.eligible || !data.verified || data.job?.stage==='manual_recovery_required') {
        banner.classList.add('hidden');
        banner.replaceChildren();
        return;
      }
      const stage=String(data.job?.stage||'');
      const active=['queued','running','applying'].includes(stage);
      const ready=['prepared','waiting_for_idle'].includes(stage)&&data.job.version===data.verified;
      banner.classList.remove('hidden');
      if (active) {
        banner.textContent=`OpenCode v${data.installed} → v${data.verified} update in progress (${stage.replaceAll('_',' ')}${data.job?.error_code?` · ${data.job.error_code}`:''})…`;
        return;
      }
      const failed=['failed','rolled_back'].includes(stage)&&data.job?.version===data.verified;
      banner.textContent=failed
        ? `OpenCode v${data.installed} → v${data.verified} update failed${data.job?.error_code?`: ${data.job.error_code}`:''}. `
        : `OpenCode v${data.installed} → v${data.verified} available. `;
      const nowBtn=document.createElement('button');
      nowBtn.type='button';nowBtn.className='btn btn-sm btn-primary';nowBtn.textContent='Update now';
      nowBtn.title='Update OpenCode immediately; active sessions will be interrupted';
      nowBtn.addEventListener('click',()=>updateOpencodeVersion(data.verified,ready?data.job.id:null,{force:true}));
      const idleBtn=document.createElement('button');
      idleBtn.type='button';idleBtn.className='btn btn-sm btn-ghost';idleBtn.textContent='Update when idle';
      idleBtn.title='Download and apply when no OpenCode session is active';
      idleBtn.addEventListener('click',()=>scheduleOpencodeUpdate(data.verified));
      banner.append(nowBtn,idleBtn);
    }

    async function checkOpencodeUpdate() {
      clearTimeout(ocCheckTimer);
      if(!featureFlags.opencode_enabled){renderOpencodeUpdateBanner(null);return;}
      const seq=++ocCheckSequence;
      const el = document.getElementById('opencode-version-status');
      const actions = document.getElementById('opencode-action-buttons');
      if (actions) actions.replaceChildren();
      el.textContent = 'Checking…';
      try {
        const res = await apiFetch('/api/opencode/versions?refresh=1');
        const data = await res.json();
        if(seq!==ocCheckSequence)return;
        if (!res.ok) throw Error('Version check failed');
        renderOpencodeHeader(data);
        renderOpencodeUpdateBanner(data);
        document.getElementById('oc-build-details').textContent=`Binary ${data.installed||'missing'} · Web ${data.web||'missing'}`;
        const stage=data.job?.stage;
        const active=['queued','running','applying','switching','verifying','rolling_back'].includes(stage);
        const ready=['prepared','waiting_for_idle'].includes(stage)&&data.job.version===data.verified;
        const auto=data.policy||{};
        el.className='api-key-hint';
        el.textContent=`Running ${data.running||data.installed||'unknown'} · Target ${data.verified||'none'} · Upstream ${data.latest||'unknown'} · ${auto.enabled?'Auto-update on':'Auto-update off'} · Last checked ${data.checked_at?new Date(data.checked_at*1000).toLocaleString():'never'}`;
        if (data.installed!==data.web || data.running!==data.installed) {
          el.append(' · Check runtime, binary and web versions.');
          if (data.installed && data.running && data.installed !== data.running) el.append(' · Press Restart OpenCode to load the installed version.');
        }
        if (data.update_available&&!data.verified) el.append(' · No compatible official binary found for this platform yet. Your current version stays active.');
        if (data.reason_code==='preflight_required')el.append(' · Requires isolated service and matching versions.');
        if (data.auto?.next_check_at) el.append(` · Next check ${new Date(data.auto.next_check_at*1000).toLocaleString()}`);
        if (data.auto?.last_error) el.append(` · Auto-update error: ${data.auto.last_error}`);
        if(stage)el.append(` · ${stage.replaceAll('_',' ')} ${data.job.error_code||''}`);
        if(active) {ocCheckTimer=setTimeout(checkOpencodeUpdate,3000);return;}
        if(actions && data.update_available && data.eligible && data.verified && stage!=='manual_recovery_required'){
          const nowBtn=document.createElement('button');nowBtn.className='btn btn-primary btn-sm';
          nowBtn.textContent='Update now '+data.verified;
          nowBtn.title='Update OpenCode immediately and restart it; active sessions will be interrupted';
          nowBtn.addEventListener('click',()=>updateOpencodeVersion(data.verified,ready?data.job.id:null,{force:true}));
          actions.append(nowBtn);
          const btn=document.createElement('button');btn.className='btn btn-ghost btn-sm';
          btn.textContent=(ready?'Apply ':'Update when idle ')+data.verified;
          btn.addEventListener('click',()=>ready?updateOpencodeVersion(data.verified,data.job.id):scheduleOpencodeUpdate(data.verified));
          actions.append(btn);
        }
      } catch {renderOpencodeUpdateBanner(null);el.textContent='Check failed. Current installation unchanged.';}
    }

    async function loadOpencodeUpdateSettings() {
      const enabledEl=document.getElementById('oc-auto-update');
      if(!enabledEl)return;
      try {
        const res=await apiFetch('/api/opencode/auto-update');
        const data=await res.json();
        if(!res.ok)return;
        const policy=data.policy||{};
        enabledEl.checked=policy.enabled!==false;
        document.getElementById('oc-auto-major').checked=policy.allow_major!==false;
        const intervalEl=document.getElementById('oc-auto-interval');
        const val=String(policy.interval||21600);
        if(![...intervalEl.options].some(o=>o.value===val)){
          const option=document.createElement('option');option.value=val;option.textContent=`Every ${Math.max(1,Math.round(Number(val)/3600))} hours`;intervalEl.append(option);
        }
        intervalEl.value=val;
        const status=document.getElementById('oc-auto-update-status');
        if(status){
          const a=data.auto||{};
          status.textContent=`Last check ${a.last_check_at?new Date(a.last_check_at*1000).toLocaleString():'never'}${a.last_error?` · Last error: ${a.last_error}`:''}`;
          status.className='api-key-hint'+(a.last_error?'':' ok');
        }
      } catch(_) {}
    }

    async function saveOpencodeAutoUpdate() {
      const status=document.getElementById('oc-auto-update-status');
      const payload={
        enabled:Boolean(document.getElementById('oc-auto-update').checked),
        allow_major:Boolean(document.getElementById('oc-auto-major').checked),
        interval:Number(document.getElementById('oc-auto-interval').value),
      };
      try {
        const res=await apiFetch('/api/opencode/auto-update',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});
        const data=await res.json().catch(()=>({}));
        if(!res.ok)throw Error(data.error||'Save failed');
        toast('OpenCode auto-update settings saved','success');
        await loadOpencodeUpdateSettings();
        if(status){status.textContent='Saved. Automatic checks will use these settings.';status.className='api-key-hint ok';}
        await checkOpencodeUpdate();
      } catch(e) {toast(e.message||'Save failed','error');}
    }

    async function scheduleOpencodeUpdate(version) {
      if(!version)return;
      const res=await apiFetch('/api/opencode/schedule',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({version,due_at:Math.floor(Date.now()/1000)+10})});
      const data=await res.json().catch(()=>({}));
      if(!res.ok){toast(data.error||'Could not schedule update','error');return;}
      toast(`OpenCode ${version} will update as soon as sessions are idle.`,'success');
      await checkOpencodeUpdate();
    }

    async function updateOpencodeVersion(version,id,opts={}) {
      if(!version)return;
      const force=opts.force===true;
      if (force && !confirm('Update OpenCode now and restart it? Active sessions will be interrupted.')) return;
      if (!force && id && !confirm('Restart OpenCode when idle? Connections may briefly drop.')) return;
      const payload={version};
      if (id) { payload.id=id; payload.apply=true; }
      if (force) payload.force=true;
      const res=await apiFetch('/api/opencode/update',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});
      const data=await res.json().catch(()=>({}));
      if(!res.ok)toast(data.error||'Update refused','error');
      else if(force)toast(`OpenCode ${version} update started now.`,'success');
      await checkOpencodeUpdate();
    }

    async function restartOpencode() {
      if(!confirm('Restart OpenCode? This disconnects active sessions.'))return;
      const res = await apiFetch('/api/opencode/restart', { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      toast(res.ok ? 'OpenCode serve restarted' : (data.error || 'Restart failed'), res.ok ? 'success' : 'error');
      if (res.ok) await checkOpencodeUpdate();
    }

    // ---- chart range -------------------------------------------------
    let chartRange = '1h';
    function setChartRange(range) {
      chartRange = range;
      refreshAll();
    }

    const ACTIONS = {
      addPoolLinks,
      addPoolSubscription,
      checkAndApplyUpdate: (on) => {
        if (featureFlags.opencode_enabled) checkOpencodeUpdate();
        return checkAndApplyUpdate(Boolean(on));
      },
      checkOpencodeUpdate,
      saveOpencodeAutoUpdate,
      closeAuditModal,
      closeCtxModal,
      closeDetailsModal,
      closeHiddenModal,
      closeLogsModal,
      closeMetricsModal,
      closeNotificationsModal,
      closeBackupModal,
      backupRun,
      backupTestAlert,
      pushModelStore,
      applyModelStore,
      closeProxyModal,
      closeSettingsModal,
      closeStartModal,
      closeTerminal,
      closeTokensModal,
      createToken,
      detailsLogs: () => { const name = detailsProject; closeDetailsModal(); openLogsModal(name); },
      detailsOpencode: () => { const name = detailsProject; closeDetailsModal(); openOpencodeProject(name); },
      detailsHide: () => { const name = detailsProject; closeDetailsModal(); hideProject(name); },
      disableTotp,
      enableTotpFromSettings,
      ensurePoolProxy,
      hideOpencodeStatus,
      openAuditModal,
      openCursorFromModal,
      openCursorUrl: (el) => openCursorUrl(el.dataset.url),
      openDetailsModal: () => { if (detailsProject) refreshDetails(); },
      openHiddenModal,
      openLogsModal: () => refreshLogs(),
      openMetricsModal,
      openNotificationsModal,
      openBackupModal,
      openOpencodeModal,
      closeOpencodeModal,
      openProxyModal,
      openSessionsModal,
      closeSessionsModal,
      openCursorModal,
      closeCursorModal,
      onlyOpencode: async () => { if (await setFeatureFlag('cursor_enabled', false)) showApp(); },
      openSettingsModal,
      openTerminal,
      pasteTerminal,
      openTokensModal,
      refreshAll,
      refreshAgentStatus,
      refreshAudit,
      refreshDetails,
      refreshLogs,
      refreshOpencodeRemote,
      refreshPoolSubscriptions,
      refreshTokens,
      restartOpencode,
      revokeAllSessions,
      revokeSession,
      revokeToken,
      saveApiKey,
      saveBridgeSettings,
      saveDefaultModel,
      saveNotifications,
      saveBackupSettings,
      saveOpencodeNetwork,
      testOpencodeNetwork,
      saveOpencodeSettings,
      signOutCurrent,
      startTotpSetup: (on) => startTotpSetup(Boolean(on)),
      submitSetup,
      testBridgeConnection,
      testNotifyChannel,
      testPoolProxies,
      toggleMoreMenu,
      toggleServerDetails,
      toggleTerminalFullscreen,
      unhideProject,
      updateAgent,
      updateOpencode: (arg) => updateOpencodeVersion(arg),
      updateOpencodeVersion: (arg) => updateOpencodeVersion(arg),
    };

    document.addEventListener('click', (e) => {
      const el = e.target.closest('[data-action]');
      if (!el) return;
      if (['start', 'stop', 'restart', 'opencode'].includes(el.dataset.action)) return;
      const action = el.dataset.action;
      const fn = ACTIONS[action];
      if (!fn) return;
      e.preventDefault();
      if (action !== 'toggleMoreMenu') document.getElementById('more-menu')?.classList.add('hidden');
      if (action === 'openCursorUrl') {
        fn(el);
        return;
      }
      const arg = el.dataset.arg;
      if (arg === '1') fn(true);
      else if (arg === '0') fn(false);
      else if (arg !== undefined) fn(arg);
      else fn();
    });

    document.getElementById('pool-enabled')?.addEventListener('change', onPoolEnabledChange);
    bootTheme();
    bindProjectFilters();
    bindProjectList();
    bindModalBackdrops();
    boot().then(()=>settingsNavigation(ACTIONS));
