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

    function openStartModal(title) {
      document.getElementById('start-title').textContent = title;
      document.getElementById('start-msg').textContent = '';
      document.getElementById('start-close').classList.add('hidden');
      document.querySelectorAll('#start-steps li').forEach(li => li.classList.remove('active', 'done', 'error'));
      document.getElementById('start-modal').classList.remove('hidden');
      setStartStep('request', 'active');
    }
    function closeStartModal() { document.getElementById('start-modal').classList.add('hidden'); pendingAgentUrl = null; }
    async function touchProjectActivity(serverId, project) {
      try {
        await api(`/api/fleet/${serverId}/touch/${project}`, { method: 'POST', body: JSON.stringify({ purpose: 'cursor' }) });
        if (lastSnapshot) renderRecentProjects(lastSnapshot);
      } catch (_) {}
    }
    function openCursor(url) {
      const target = url || pendingAgentUrl;
      if (!target || !cursorEnabled()) return;
      try {
        const opened = window.open(target, '_blank', 'noopener');
        if (!opened) window.location.assign(target);
      } catch (_) {
        window.location.assign(target);
      }
    }
    async function openCursorWithActivity(serverId, project, url) {
      if (!cursorEnabledFor(serverId)) return;
      const projectName = decodeURIComponent(project);
      const folder = folderFor(serverId, projectName);
      if (folder?.running) {
        await touchProjectActivity(serverId, project);
        openCursor(url || projectAgentUrl(serverId, projectName) || folder.agent_url);
        return;
      }
      await startWorker(serverId, project);
    }

    async function waitReady(serverId, project) {
      const start = Date.now();
      while (Date.now() - start < 60000) {
        if (!cursorEnabledFor(serverId)) throw Error('Cursor disabled');
        const res = await api(`/api/fleet/${serverId}/ready/${project}`);
        const data = await res.json();
        if (!data.running) throw new Error('stopped');
        if (data.has_errors && !data.ready) throw new Error((data.log_errors || []).join('\n') || 'Worker error');
        if (data.ready) return data;
        if (data.readyz && data.readyz.connected) return data;
        await new Promise(r => setTimeout(r, 1500));
      }
      throw new Error('timeout');
    }

    async function startWorker(serverId, project) {
      if (busy) {
        const msg = document.getElementById('start-msg');
        if (msg) msg.textContent = 'Another action is running — try again.';
        return;
      }
      const startKey = actionKey('start', serverId, project);
      const projectName = decodeURIComponent(project);
      busy = true;
      setLoading(startKey, true);
      openStartModal('Starting ' + projectName);
      const msgEl = document.getElementById('start-msg');
      try {
        setStartStep('request', 'active');
        const res = await api(`/api/fleet/${serverId}/start/${project}`, { method: 'POST' });
        const data = await res.json();
        if (!res.ok) {
          setStartStep('request', 'error');
          throw new Error(data.error || 'Start failed');
        }
        setStartStep('request', 'done');
        setStartStep('launch', 'done');
        setStartStep('connect', 'active');
        msgEl.textContent = 'Waiting for Cursor connection…';
        const ready = await waitReady(serverId, project);
        setStartStep('connect', 'done');
        setStartStep('redirect', 'active');
        if(!cursorEnabledFor(serverId)||field('start-modal').classList.contains('hidden'))return;
        pendingAgentUrl = ready.agent_url || data.agent_url;
        msgEl.textContent = 'Worker connected — opening Cursor…';
        setStartStep('redirect', 'done');
        document.getElementById('start-close').classList.remove('hidden');
        await refreshServer(serverId, false);
        if (pendingAgentUrl) {
          const url=pendingAgentUrl;setTimeout(()=>{if(cursorEnabledFor(serverId)&&pendingAgentUrl===url)openCursor(url);},600);
        }
      } catch (e) {
        if (e.message === 'stopped') {
          setStartStep('connect', 'error');
          msgEl.textContent = 'Worker stopped unexpectedly.';
        } else if (e.message === 'timeout') {
          setStartStep('connect', 'error');
          msgEl.textContent = 'Timed out — check server logs before retrying.';
        } else {
          const lines = (e.message || '').split('\n').filter(Boolean);
          setStartStep(lines.length > 1 ? 'launch' : 'connect', 'error');
          msgEl.textContent = lines.length > 1
            ? 'Worker error — fix before opening Cursor:\n' + lines.join('\n')
            : (e.message || 'Start failed');
        }
        document.getElementById('start-close').classList.remove('hidden');
      } finally {
        busy = false;
        setLoading(startKey, false);
      }
    }

    async function restartWorker(serverId, project) {
      if (busy) return;
      const restartKey = actionKey('restart', serverId, project);
      const projectName = decodeURIComponent(project);
      busy = true;
      setLoading(restartKey, true);
      openStartModal('Restarting ' + projectName);
      const msgEl = document.getElementById('start-msg');
      try {
        const res = await api(`/api/fleet/${serverId}/restart/${project}`, { method: 'POST' });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Restart failed');
        setStartStep('request', 'done');
        setStartStep('launch', 'done');
        setStartStep('connect', 'active');
        const ready = await waitReady(serverId, project);
        if(!cursorEnabledFor(serverId)||field('start-modal').classList.contains('hidden'))return;
        pendingAgentUrl = ready.agent_url || data.agent_url;
        setStartStep('connect', 'done');
        setStartStep('redirect', 'done');
        msgEl.textContent = 'Worker connected.';
        document.getElementById('start-close').classList.remove('hidden');
        await refreshServer(serverId, false);
      } catch (e) {
        setStartStep('connect', 'error');
        msgEl.textContent = e.message || 'Restart failed';
        document.getElementById('start-close').classList.remove('hidden');
      } finally {
        busy = false;
        setLoading(restartKey, false);
      }
    }

    async function stopWorker(serverId, project) {
      const stopKey = actionKey('stop', serverId, project);
      setLoading(stopKey, true);
      try {
        await api(`/api/fleet/${serverId}/stop/${project}`, { method: 'POST' });
        await refreshNow();
      } catch (_) {} finally { setLoading(stopKey, false); }
    }

    function updateFleetTitle() {
      const host = window.location.hostname || 'fleet';
      document.title = `${host} | Fleet AgentControl`;
    }
