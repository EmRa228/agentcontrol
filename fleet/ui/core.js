
    let CACHE_KEY = 'agentcontrol_fleet_snapshot';
    let SAMPLE_KEY = 'fleet-sampled';
    let ROLLOUT_KEY = 'fleet-rollout';
    function getRolloutId() { try { return localStorage.getItem(ROLLOUT_KEY) || ''; } catch (_) { return ''; } }
    function setRolloutId(id) { try { if (id) localStorage.setItem(ROLLOUT_KEY, id); else localStorage.removeItem(ROLLOUT_KEY); } catch (_) {} }
    function updateActorStorageKeys() {
      const actor = (typeof currentUser !== 'undefined' && currentUser) ? `${currentUser.id}:${currentUser.scopeVersion || 1}` : 'legacy';
      CACHE_KEY = `agentcontrol_fleet_snapshot:${actor}`;
      SAMPLE_KEY = `fleet-sampled:${actor}`;
      ROLLOUT_KEY = `fleet-rollout:${actor}`;
    }
    const THEME_KEY = 'agentcontrol_fleet_theme';
    const THEMES = ['light', 'midnight', 'nord', 'dracula', 'solarized', 'github', 'rose'];
    const POLL_MS = 60000;
    const REGISTRY_POLL_EVERY = 10;
    let lastSnapshot = null;
    let showAllProjects = false;
    let projectSearch = '';
    let busy = false;
    let pollTimer = null;
    let pollCount = 0;
    let rotateIndex = 0;
    let modalServer = null;
    let pendingAgentUrl = null;
    const loadingActions = new Set();
    const loadingServers = new Set();
    const recentlyRefreshed = new Map();
    let recentlyRefreshedTimer = null;

    function showFleetToast(message, kind = 'ok', ms = 4500) {
      const host = document.getElementById('fleet-toasts');
      if (!host) return;
      const el = document.createElement('div');
      el.className = 'fleet-toast' + (kind === 'bad' ? ' bad' : '');
      el.setAttribute('role', kind === 'bad' ? 'alert' : 'status');
      el.textContent = message;
      host.appendChild(el);
      requestAnimationFrame(() => el.classList.add('show'));
      setTimeout(() => { el.classList.remove('show'); setTimeout(() => el.remove(), 200); }, ms);
    }

    function markServersRefreshed(ids) {
      const until = Date.now() + 3000;
      let marked = false;
      for (const id of ids || []) {
        if (!id) continue;
        recentlyRefreshed.set(id, until);
        marked = true;
      }
      if (!marked) return;
      if (recentlyRefreshedTimer) clearTimeout(recentlyRefreshedTimer);
      recentlyRefreshedTimer = setTimeout(() => {
        recentlyRefreshedTimer = null;
        const now = Date.now();
        for (const [id, expiry] of recentlyRefreshed) if (expiry <= now) recentlyRefreshed.delete(id);
        if (lastSnapshot) renderServersTable(lastSnapshot.servers || []);
      }, 3200);
    }

    function loadTheme() {
      let saved = 'light';
      try {
        const stored = localStorage.getItem(THEME_KEY);
        if (THEMES.includes(stored)) saved = stored;
      } catch (_) {}
      document.documentElement.setAttribute('data-theme', saved);
      const sel = document.getElementById('theme-select');
      if (sel) sel.value = saved;
    }
    function setTheme(name) {
      if (!THEMES.includes(name)) name = 'light';
      document.documentElement.setAttribute('data-theme', name);
      try { localStorage.setItem(THEME_KEY, name); } catch (_) {}
    }
    loadTheme();

    function activityTs(ts) {
      if (!ts) return 0;
      return ts < 1e12 ? ts * 1000 : ts;
    }

    function collectAllProjects(data) {
      const out = new Map();
      for (const s of data.servers || []) {
        if (s.paused) continue;
        for (const f of s.folders || []) {
          const key = `${s.id}:${f.name}`;
          const existing = out.get(key);
          const item = {
            serverId: s.id,
            serverName: s.name,
            project: f.name,
            running: f.running,
            ready: f.ready,
            git_has_remote: f.git_has_remote,
            agent_url: f.agent_url || (f.worker_id ? `https://cursor.com/agents#workerId=${f.worker_id}` : undefined),
            touchedAt: activityTs(f.touched_at || f.mtime),
          };
          if (!existing || item.touchedAt >= existing.touchedAt) out.set(key, item);
        }
      }
      for (const r of data.recentProjects || []) {
        const key = `${r.serverId}:${r.project}`;
        if (!out.has(key)) {
          out.set(key, {
            serverId: r.serverId, serverName: r.serverName, project: r.project,
            running: r.running, agent_url: r.agent_url, touchedAt: activityTs(r.touchedAt),
          });
        }
      }
      return [...out.values()].sort((a, b) => b.touchedAt - a.touchedAt || `${a.serverId}:${a.project}`.localeCompare(`${b.serverId}:${b.project}`));
    }

    function renderProjectRow(p) {
      const gitHint = p.git_has_remote === false ? ' <span class="badge git" title="No git remote on server">no git</span>' : '';
      const showCursor = cursorEnabled();
      const rowCursor = cursorEnabledFor(p.serverId);
      const status = p.running
        ? (p.ready ? '<span class="badge ok">connected</span>' : '<span class="badge run">running</span>')
        : '<span class="badge">idle</span>';
      const folder = folderFor(p.serverId, p.project) || {
        name: p.project,
        running: p.running,
        agent_url: p.agent_url,
      };
      const btn = renderProjectActions(p.serverId, folder);
      return `<tr class="project-row">
        <td>
          <div class="project-cell">
            ${btn ? `<span class="btn-group">${btn}</span>` : ''}
            <span class="project-cell-name"><strong>${esc(p.project)}</strong>${gitHint}</span>
          </div>
          <div class="project-sub">${esc(p.serverName)} · ${relTime(p.touchedAt)}</div>
        </td>
        ${showCursor ? `<td>${rowCursor ? status : '—'}</td>` : ''}
      </tr>`;
    }
    function esc(s) { const d = document.createElement('div'); d.textContent = s ?? ''; return d.innerHTML; }
    function actionKey(kind, serverId, project) {
      return `${kind}:${serverId}:${decodeURIComponent(project)}`;
    }
    function isLoading(key) { return loadingActions.has(key); }
    function setLoading(key, on) {
      if (on) loadingActions.add(key);
      else loadingActions.delete(key);
      refreshActionButtons();
    }
    function loadingBtn(label, cls = 'btn-ghost') {
      return `<button class="btn ${cls} btn-sm loading" type="button" disabled>${esc(label)}…</button>`;
    }
    async function withButtonLoading(btn, fn) {
      if (!btn || btn.disabled) return;
      const orig = btn.textContent;
      btn.disabled = true;
      btn.classList.add('loading');
      btn.textContent = orig + '…';
      try { return await fn(); }
      finally {
        btn.disabled = false;
        btn.classList.remove('loading');
        btn.textContent = orig;
      }
    }
