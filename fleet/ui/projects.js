    let fleetConfig = { cursorEnabled: false };
    let fleetMultiUser = false;
    let currentUser = null;
    async function loadCurrentUser() {
      try {
        const res = await api('/api/me');
        if (!res.ok) { currentUser = null; updateSettingsVisibility(); return false; }
        currentUser = await res.json();
        updateActorStorageKeys();
        updateSettingsVisibility();
        return true;
      } catch (_) { currentUser = null; updateActorStorageKeys(); updateSettingsVisibility(); return false; }
    }
    function updateSettingsVisibility() {
      const owner = Boolean(currentUser && currentUser.role === 'owner');
      const usersBtn = document.getElementById('users-settings-btn');
      const auditBtn = document.getElementById('audit-settings-btn');
      const accountBtn = document.getElementById('account-settings-btn');
      if (usersBtn) usersBtn.classList.toggle('hidden', !(fleetMultiUser && owner));
      if (auditBtn) auditBtn.classList.toggle('hidden', !(fleetMultiUser && owner));
      if (accountBtn) accountBtn.classList.toggle('hidden', !fleetMultiUser);
      const cursorToggle = document.getElementById('fleet-cursor-enabled');
      if (cursorToggle) cursorToggle.closest('label')?.classList.toggle('hidden', Boolean(currentUser && currentUser.role !== 'owner'));
    }
    function toggleLoginRecovery() {
      const use = document.getElementById('login-use-recovery')?.checked;
      document.getElementById('login-recovery-row')?.classList.toggle('hidden', !use);
      const totp = document.getElementById('login-totp');
      if (totp) totp.parentElement.querySelector('input')?.focus?.();
    }
    async function loadFleetConfig() {
      try {
        const res = await api('/api/fleet/config');
        if (!res.ok) return;
        const data = await res.json().catch(() => ({}));
        const config = data?.config || data || {};
        fleetConfig = { cursorEnabled: config?.cursorEnabled === true };
      } catch (_) { fleetConfig = { cursorEnabled: false }; }
      const toggle = document.getElementById('fleet-cursor-enabled');
      if (toggle) toggle.checked = fleetConfig.cursorEnabled;
    }
    function cursorEnabled() { return fleetConfig.cursorEnabled === true && (!currentUser || currentUser.role === 'owner'); }
    function cursorEnabledFor(serverId) {
      const s = (lastSnapshot?.servers || []).find(x => x.id === serverId);
      return cursorEnabled() && s?.online && !s.paused && s.features?.cursor_enabled !== false;
    }
    async function toggleFleetCursor(enabled) {
      const toggle = document.getElementById('fleet-cursor-enabled');
      try {
        const res = await api('/api/fleet/config', { method: 'POST', body: JSON.stringify({ cursorEnabled: Boolean(enabled) }) });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || 'Could not save Fleet settings');
        const config = data.config || data;
        fleetConfig = { cursorEnabled: config?.cursorEnabled === true };
        if (toggle) toggle.checked = fleetConfig.cursorEnabled;
        if (lastSnapshot) renderSnapshot(lastSnapshot);
      } catch (e) {
        if (toggle) toggle.checked = !Boolean(enabled);
        const msg = document.getElementById('msg');
        if (msg) msg.textContent = e.message || 'Could not save Fleet settings';
      }
    }
    function folderFor(serverId, project) {
      const s = (lastSnapshot?.servers || []).find(x => x.id === serverId);
      return (s?.folders || []).find(f => f.name === project) || null;
    }
    function projectAgentUrl(serverId, project) {
      const folder = folderFor(serverId, project);
      if (folder?.agent_url) return folder.agent_url;
      if (folder?.worker_id) return `https://cursor.com/agents#workerId=${encodeURIComponent(folder.worker_id)}`;
      return null;
    }
    function cursorBtn(serverId, project, agentUrl) {
      const encUrl = encodeURIComponent(agentUrl || '');
      const encProj = encodeURIComponent(project).replace(/'/g, '%27');
      return `<button class="btn btn-primary btn-sm" type="button" onclick="openCursorWithActivity('${esc(serverId)}','${encProj}',decodeURIComponent('${encUrl}'))">Cursor</button>`;
    }
    function fleetOpencodeUrl(serverId, folder) {
      const s = (lastSnapshot?.servers || []).find(x => x.id === serverId);
      if (!s?.url || !folder?.opencode_path) return null;
      return s.url.replace(/\/$/, '') + folder.opencode_path;
    }
    const OPENCODE_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="3"/><path d="m7 9 3 3-3 3M13 15h4"/></svg>';
    function opencodeBtn(serverId, project, folder) {
      const encProj = encodeURIComponent(project).replace(/'/g, '%27');
      const key = actionKey('opencode', serverId, project);
      if (isLoading(key)) return `<button class="btn btn-opencode btn-sm loading" type="button" disabled aria-busy="true">${OPENCODE_ICON}<span>Opening…</span></button>`;
      return `<button class="btn btn-opencode btn-sm" type="button" onclick="openOpencodeWorker('${esc(serverId)}','${encProj}')">${OPENCODE_ICON}<span>OpenCode</span></button>`;
    }
    async function openOpencodeWorker(serverId, project) {
      if (busy||!enabled(serverId,'opencode')) return;
      const key = actionKey('opencode', serverId, decodeURIComponent(project));
      if (isLoading(key)) return;
      busy = true;
      setLoading(key, true);
      try {
        let res = await api(`/api/fleet/${serverId}/opencode/${project}`, { method: 'POST' });
        let data = await res.json();
        if (data.status === 'install_required') {
          const target = data.version ? `OpenCode ${data.version}` : 'OpenCode';
          if (!confirm(`Install ${target} on this server? This downloads the official release and can take several minutes. Existing chats and settings are kept.`)) {
            return;
          }
          const installUrl = `/api/fleet/${serverId}/opencode-install`;
          const start = await api(installUrl, { method: 'POST' });
          let installation = await start.json();
          if (!start.ok && installation.status !== 'installing') {
            throw new Error(installation.error || 'Could not start OpenCode installation.');
          }
          while (installation.status === 'installing') {
            await new Promise(resolve => setTimeout(resolve, 3000));
            installation = await (await api(installUrl)).json();
          }
          if (installation.status !== 'ready') {
            throw new Error(installation.error || 'OpenCode installation failed.');
          }
          res = await api(`/api/fleet/${serverId}/opencode/${project}`, { method: 'POST' });
          data = await res.json();
        }
        if (!res.ok) {
          if (data.fleet_panel_url) {
            location.assign(data.fleet_panel_url);
            return;
          }
          throw new Error(data.error || 'OpenCode failed');
        }
        if(!enabled(serverId,'opencode'))return;
        const url = data.fleet_opencode_url || data.opencode_url;
        if (url) location.assign(url);
        else if (data.fleet_panel_url) location.assign(data.fleet_panel_url);
      } catch (e) {
        alert(e.message || 'OpenCode failed');
      } finally {
        setLoading(key, false);
        busy = false;
        refreshActionButtons();
      }
    }
    window.addEventListener('pageshow', () => { if (!busy && loadingActions.size) { loadingActions.clear(); refreshActionButtons(); } });
    function enabled(id, name) {
      const s = lastSnapshot?.servers?.find(x => x.id === id);
      return s?.online && !s.paused && (!s.features || s.features[name+'_enabled'] === true);
    }
    function renderProjectActions(serverId, folder) {
      const parts = [];
      const folderName = folder?.name || '';
      if (cursorEnabledFor(serverId)) {
        const agentUrl = folder?.agent_url || projectAgentUrl(serverId, folderName);
        parts.push(cursorBtn(serverId, folderName, agentUrl));
      }
      if (enabled(serverId, 'opencode')) parts.push(opencodeBtn(serverId, folderName, folder));
      return parts.length ? `<span class="btn-group">${parts.filter(Boolean).join('')}</span>` : '';
    }
    function refreshActionButtons() {
      if (!lastSnapshot) return;
      renderRecentProjects(lastSnapshot);
      renderServersTable(lastSnapshot.servers || []);
      if (modalServer) {
        const s = (lastSnapshot.servers || []).find(x => x.id === modalServer.id);
        if (s) renderServerModalProjects(s);
      }
    }
    function relTime(ts) {
      if (!ts) return '—';
      const sec = Math.floor((Date.now() - ts * (ts < 1e12 ? 1000 : 1)) / 1000);
      if (sec < 0) return 'just now';
      if (sec < 60) return sec + 's ago';
      if (sec < 3600) return Math.floor(sec/60) + 'm ago';
      if (sec < 86400) return Math.floor(sec/3600) + 'h ago';
      return Math.floor(sec/86400) + 'd ago';
    }
    function normalizeSearch(value) { return (value || '').trim().toLowerCase(); }
    function matchesProjectSearch(name, serverName, query) {
      const q = normalizeSearch(query);
      if (!q) return true;
      const hay = `${name || ''} ${serverName || ''}`.toLowerCase();
      return hay.includes(q);
    }
    function onProjectSearchInput() {
      projectSearch = document.getElementById('project-search').value;
      if (lastSnapshot) renderRecentProjects(lastSnapshot);
    }

    async function api(path, opts = {}) {
      opts.headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
      opts.credentials = opts.credentials || 'same-origin';
      let res = await fetch(path, opts);
      if (res.status === 401 && !path.startsWith('/api/auth/device/refresh') && typeof window.refreshFleetSession === 'function') {
        const refreshed = await window.refreshFleetSession();
        if (refreshed) res = await fetch(path, opts);
      }
      if (res.status === 401) { showLogin(); throw new Error('unauthorized'); }
      return res;
    }

    function showSetup() {
      document.getElementById('setup').classList.remove('hidden');
      document.getElementById('login').classList.add('hidden');
      document.getElementById('app').classList.add('hidden');
      stopPoll();
      if (typeof stopInbox === 'function') stopInbox();
    }
    function showLogin() {
      document.getElementById('login').classList.remove('hidden');
      document.getElementById('setup').classList.add('hidden');
      document.getElementById('app').classList.add('hidden');
      const userRow = document.getElementById('login-username-row');
      if (userRow) userRow.classList.toggle('hidden', !fleetMultiUser);
      const rememberRow = document.getElementById('login-remember-row');
      if (rememberRow) rememberRow.classList.toggle('hidden', fleetMultiUser);
      const subtitle = document.getElementById('login-subtitle');
      if (subtitle) subtitle.textContent = fleetMultiUser ? 'Sign in with your account. Password and authenticator code are both required.' : 'Enter the fleet password. The session is stored in a secure cookie on this device.';
      const passwordLabel = document.getElementById('login-password-label');
      if (passwordLabel) passwordLabel.textContent = fleetMultiUser ? 'Password' : 'Fleet password';
      stopPoll();
      if (typeof stopInbox === 'function') stopInbox();
      if (typeof window.setFleetBadge === 'function') window.setFleetBadge(0);
    }
    function showApp(options = {}) {
      document.getElementById('login').classList.add('hidden');
      document.getElementById('setup').classList.add('hidden');
      document.getElementById('app').classList.remove('hidden');
      updateSettingsVisibility();
      startPoll();
      if (typeof initPwa === 'function') initPwa();
      if (typeof initInbox === 'function') initInbox();
      if (typeof window.autoEnableInboxPush === 'function') {
        window.autoEnableInboxPush({ force: Boolean(options.justLoggedIn), welcome: Boolean(options.justLoggedIn) });
      }
    }
    function stopPoll() { if (pollTimer) clearTimeout(pollTimer); pollTimer = null; }
    function startPoll() {
      stopPoll();
      if (document.hidden) return;
      pollTimer = setTimeout(pollFleet, POLL_MS);
    }

    document.addEventListener('visibilitychange', () => {
      const live = document.getElementById('live');
      if (document.hidden) {
        stopPoll();
        if (live && !document.getElementById('app').classList.contains('hidden')) {
          live.textContent = '○ paused';
        }
      } else if (!document.getElementById('app').classList.contains('hidden')) {
        pollFleet();
      }
    });

    let pendingLoginToken = '';
    async function doLogin() {
      const btn = document.getElementById('login-btn');
      const p = document.getElementById('login-pw').value;
      const username = document.getElementById('login-username')?.value.trim() || '';
      const totpEl = document.getElementById('login-totp');
      const totpRow = document.getElementById('login-totp-row');
      const recoveryEl = document.getElementById('login-recovery');
      const useRecovery = Boolean(document.getElementById('login-use-recovery')?.checked);
      document.getElementById('login-err').textContent = '';
      await withButtonLoading(btn, async () => {
        try {
          const body = {};
          const rememberEl = document.getElementById('login-remember');
          const deviceLabelEl = document.getElementById('login-device-label');
          const rememberDevice = !fleetMultiUser && Boolean(rememberEl && rememberEl.checked);
          const deviceLabel = deviceLabelEl ? deviceLabelEl.value.trim() : '';
          if (pendingLoginToken) {
            body.login_token = pendingLoginToken;
            body.remember_device = rememberDevice;
            body.device_label = deviceLabel;
            if (useRecovery) body.recovery_code = recoveryEl ? recoveryEl.value.trim() : '';
            else body.totp = totpEl.value.trim();
          } else {
            body.password = p;
            if (fleetMultiUser) body.username = username;
            body.remember_device = rememberDevice;
            body.device_label = deviceLabel;
          }
          const res = await fetch(pendingLoginToken ? '/api/login/totp' : '/api/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          });
          const data = await res.json().catch(() => ({}));
          if (data.totp_required && data.login_token && !pendingLoginToken) {
            pendingLoginToken = data.login_token;
            totpRow.classList.remove('hidden');
            totpEl.focus();
            document.getElementById('login-err').textContent = data.error || 'Enter the authenticator code';
            return;
          }
          if (!res.ok) {
            if (data.totp_required && pendingLoginToken) {
              document.getElementById('login-err').textContent = data.error || 'Invalid authenticator code';
              return;
            }
            if (!data.totp_required) {
              pendingLoginToken = '';
              totpRow.classList.add('hidden');
            }
            document.getElementById('login-err').textContent = data.error || (fleetMultiUser ? 'Invalid credentials' : 'Wrong password');
            return;
          }
          pendingLoginToken = '';
          if (totpEl) totpEl.value = '';
          if (recoveryEl) recoveryEl.value = '';
          totpRow.classList.add('hidden');
          document.getElementById('login-pw').value = '';
          if (fleetMultiUser) await loadCurrentUser();
          if (data.remembered && typeof showInboxToast === 'function') showInboxToast('Trusted device', 'This device will stay signed in until you sign out or revoke it.');
          showApp({ justLoggedIn: true });
          await checkFleetUpdate(false);
          await pollFleet();
        } catch (e) { document.getElementById('login-err').textContent = e.message; }
      });
    }
    async function logout() {
      try { await api('/api/logout', { method: 'POST' }); } catch (_) {}
      try { localStorage.removeItem(CACHE_KEY); } catch (_) {}
      currentUser = null;
      updateActorStorageKeys();
      if ('caches' in window) {
        try { for (const key of await caches.keys()) if (key.startsWith('fleet-')) await caches.delete(key); } catch (_) {}
      }
      if ('serviceWorker' in navigator && navigator.serviceWorker.controller) {
        try { navigator.serviceWorker.controller.postMessage({ type: 'CLEAR_NOTIFICATIONS' }); } catch (_) {}
      }
      showLogin();
    }

    async function submitSetup() {
      const btn = document.getElementById('setup-btn');
      const p1 = document.getElementById('setup-pw').value;
      const p2 = document.getElementById('setup-pw2').value;
      const errEl = document.getElementById('setup-err');
      errEl.textContent = '';
      if (!p1 || p1.length < 8) { errEl.textContent = 'Password must be at least 8 characters'; return; }
      if (p1 !== p2) { errEl.textContent = 'Passwords do not match'; return; }
      await withButtonLoading(btn, async () => {
        try {
          const res = await fetch('/api/setup', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ password: p1 }),
          });
          const data = await res.json();
          if (!res.ok) { errEl.textContent = data.error || 'Setup failed'; return; }
          showApp();
          await checkFleetUpdate(false);
          await pollFleet();
          setInterval(() => { if (!document.hidden) checkFleetUpdate(false); }, 1800000);
        } catch (e) { errEl.textContent = e.message; }
      });
    }

    async function loadVersionLabel() {
      try {
        const res = await fetch('/api/version');
        const v = await res.json();
        document.getElementById('app-version').textContent = 'v' + (v.version || '?');
      } catch (_) {}
    }

    async function touchServer(serverId) {
      try { await api('/api/servers/touch', { method: 'POST', body: JSON.stringify({ serverId }) }); } catch (_) {}
    }
