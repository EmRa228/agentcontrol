
    const CACHE_KEY = 'agentcontrol_fleet_snapshot';
    const THEME_KEY = 'agentcontrol_fleet_theme';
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

    function loadTheme() {
      const saved = localStorage.getItem(THEME_KEY) || 'midnight';
      document.documentElement.setAttribute('data-theme', saved);
      const sel = document.getElementById('theme-select');
      if (sel) sel.value = saved;
    }
    function setTheme(name) {
      document.documentElement.setAttribute('data-theme', name);
      localStorage.setItem(THEME_KEY, name);
    }
    loadTheme();

    function activityTs(ts) {
      if (!ts) return 0;
      return ts < 1e12 ? ts * 1000 : ts;
    }

    function collectAllProjects(data) {
      const out = [];
      for (const s of data.servers || []) {
        if (s.paused) continue;
        for (const f of s.folders || []) {
          out.push({
            serverId: s.id,
            serverName: s.name,
            project: f.name,
            running: f.running,
            ready: f.ready,
            git_has_remote: f.git_has_remote,
            agent_url: f.agent_url || (f.worker_id ? `https://cursor.com/agents#workerId=${f.worker_id}` : undefined),
            touchedAt: activityTs(f.touched_at || f.mtime),
          });
        }
      }
      return out.sort((a, b) => b.touchedAt - a.touchedAt);
    }

    function renderProjectRow(p) {
      const gitHint = p.git_has_remote === false ? ' <span class="badge git" title="No git remote on server">no git</span>' : '';
      const status = p.running
        ? (p.ready ? '<span class="badge ok">connected</span>' : '<span class="badge run">running</span>')
        : '<span class="badge">idle</span>';
      const folder = folderFor(p.serverId, p.project) || {
        name: p.project,
        running: p.running,
        agent_url: p.agent_url,
      };
      const btn = renderProjectActions(p.serverId, folder);
      return `<tr>
        <td>
          <div class="project-cell">
            <span class="btn-group">${btn}</span>
            <span class="project-cell-name">${esc(p.project)}${gitHint}</span>
          </div>
        </td>
        <td>${esc(p.serverName)}</td>
        <td>${relTime(p.touchedAt)}</td>
        <td>${status}</td>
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
