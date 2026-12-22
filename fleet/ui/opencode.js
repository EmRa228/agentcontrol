// Central OpenCode update launcher. Server-side panel release service does all
// verification/apply work; this UI only reads sanitized status and requests an
// explicit selection. No automatic installation is started here.
(function () {
  'use strict';
  let ocUpdateState = { loading: false, servers: [], selected: new Set(), timer: null, scheduled: null };

  function render() {
    const summary = document.getElementById('opencode-update-summary');
    const list = document.getElementById('opencode-update-list');
    const submit = document.getElementById('opencode-update-submit');
    if (!summary || !list || !submit) return;
    const eligible = ocUpdateState.servers.filter(s => s.eligible && s.data?.update_available && s.data?.verified);
    const canary = document.getElementById('opencode-update-canary');
    if (canary) {
      const previous = canary.value;
      canary.innerHTML = eligible.map(s => `<option value="${esc(s.id)}">${esc(s.name)}</option>`).join('');
      if (eligible.some(s => s.id === previous)) canary.value = previous;
      canary.disabled = !eligible.length || ocUpdateState.loading;
    }
    summary.textContent = ocUpdateState.loading ? 'Checking servers…'
      : `Official OpenCode release status · ${eligible.length} ready, ${ocUpdateState.servers.length} server${ocUpdateState.servers.length === 1 ? '' : 's'} checked`;
    if (!ocUpdateState.loading && !ocUpdateState.servers.length) {
      list.innerHTML = '<p class="sub">No servers are registered.</p>';
    } else if (!ocUpdateState.loading) {
      list.innerHTML = ocUpdateState.servers.map(s => {
        const d = s.data || {};
        const ready = s.eligible && d.update_available && d.verified;
        const reason = ready ? 'Ready to prepare when idle' : (s.eligible ? (d.update_available ? 'Compatible build not verified yet' : 'Already current') : (s.reason === 'already_current' ? 'Already current' : String(s.reason || 'unavailable').replaceAll('_', ' ')));
        const meta = [d.running && `running ${d.running}`, d.latest && `latest ${d.latest}`, d.verified && `verified ${d.verified}`].filter(Boolean).join(' · ');
        const job = d.job?.stage ? ` · ${String(d.job.stage).replaceAll('_', ' ')}${d.job.error_code ? ` (${d.job.error_code})` : ''}` : '';
        const checked = ocUpdateState.selected.has(s.id) && ready;
        return `<label class="rollout-target-row" style="margin-bottom:8px">
          <input type="checkbox" data-opencode-target value="${esc(s.id)}" ${checked ? 'checked' : ''} ${ready && !ocUpdateState.loading ? '' : 'disabled'} onchange="toggleOpencodeTarget(this.value,this.checked)">
          <span><strong>${esc(s.name)}</strong> <span class="sub">${esc(reason)}</span><div class="sub">${esc(meta + job)}</div></span>
        </label>`;
      }).join('');
    }
    submit.textContent = ocUpdateState.loading ? 'Checking…' : (ocUpdateState.scheduled ? 'Scheduled' : 'Prepare selected');
    submit.disabled = ocUpdateState.loading || Boolean(ocUpdateState.scheduled) || ![...ocUpdateState.selected].some(id => eligible.some(s => s.id === id));
  }

  async function refresh() {
    ocUpdateState.loading = true; render();
    try {
      const res = await api('/api/fleet/opencode/readiness');
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Could not check OpenCode updates');
      ocUpdateState.servers = data.servers || [];
      const ids = new Set(ocUpdateState.servers.map(s => s.id));
      ocUpdateState.selected = new Set([...ocUpdateState.selected].filter(id => ids.has(id)));
      const ready = ocUpdateState.servers.filter(s => s.eligible && s.data?.update_available && s.data?.verified).map(s => s.id);
      for (const id of ready) ocUpdateState.selected.add(id);
    } catch (e) {
      document.getElementById('opencode-update-err').textContent = e.message || 'Could not check updates';
    } finally { ocUpdateState.loading = false; render(); }
  }

  window.openOpencodeUpdates = async function (focusId) {
    clearTimeout(ocUpdateState.timer); ocUpdateState.scheduled = null;
    document.getElementById('opencode-update-modal').classList.remove('hidden');
    document.getElementById('opencode-update-err').textContent = '';
    document.getElementById('opencode-update-when').value = 'now';
    ocUpdateState.selected = new Set();
    if (focusId) ocUpdateState.selected.add(focusId);
    await refresh();
  };
  window.closeOpencodeUpdates = function () {
    clearTimeout(ocUpdateState.timer); ocUpdateState.timer = null;
    document.getElementById('opencode-update-modal').classList.add('hidden');
  };
  window.toggleOpencodeTarget = function (id, checked) {
    if (checked) ocUpdateState.selected.add(id); else ocUpdateState.selected.delete(id);
    render();
  };
  window.submitOpencodeUpdates = async function () {
    const err = document.getElementById('opencode-update-err');
    const when = document.getElementById('opencode-update-when').value;
    const canaryId = document.getElementById('opencode-update-canary')?.value || '';
    const btn = document.getElementById('opencode-update-submit');
    err.textContent = '';
    const servers = ocUpdateState.servers.filter(s => ocUpdateState.selected.has(s.id) && s.eligible && s.data?.update_available && s.data?.verified);
    if (!servers.length) { err.textContent = 'Select at least one verified server.'; return; }
    const versions = [...new Set(servers.map(s => s.data.verified))];
    if (versions.length !== 1) { err.textContent = 'Selected servers must share one verified version.'; return; }
    if (!servers.some(s => s.id === canaryId)) { err.textContent = 'Select a canary from the verified targets.'; return; }
    const now = new Date(); let due = now;
    if (when === '0200') {
      due = new Date(now); due.setHours(2, 0, 0, 0);
      if (due.getTime() <= now.getTime() + 5000) due.setDate(due.getDate() + 1);
    }
    btn.disabled = true;
    try {
      const requestId = crypto.randomUUID().replaceAll('-', '');
      const res = await api('/api/fleet/opencode/schedule', {
        method: 'POST',
        body: JSON.stringify({
          request_id: requestId, version: versions[0],
          servers: servers.map(s => s.id), canary: canaryId,
          due_at: Math.floor(due.getTime() / 1000),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        err.textContent = data.code === 'd1_missing' || data.code === 'plan_active'
          ? (data.error || 'Orchestrated canary schedule is unavailable')
          : (data.error || 'Could not schedule update');
        return;
      }
      ocUpdateState.scheduled = data.id;
      err.textContent = `Canary plan queued for ${due.toLocaleString()} local time: ${servers.find(s => s.id === canaryId).name} first, then remaining servers one at a time. Busy servers wait for idle without interrupting active agents.`;
      await refresh();
    } finally { btn.disabled = false; render(); }
  };
  window.addEventListener('online', () => { if (!document.getElementById('opencode-update-modal')?.classList.contains('hidden') && ocUpdateState.servers.length) refresh(); });

  window.maybeShowOpencodeUpdate = async function () {
    const notice = document.getElementById('opencode-notice');
    if (!notice || (currentUser && currentUser.role !== 'owner')) return;
    try {
      const checkedAt = Number(localStorage.getItem('fleet-opencode-notice-checked-at') || 0);
      if (Date.now() - checkedAt < 24 * 3600 * 1000) return;
      localStorage.setItem('fleet-opencode-notice-checked-at', String(Date.now()));
      const res = await api('/api/fleet/opencode/readiness');
      if (!res.ok) return;
      const data = await res.json().catch(() => ({}));
      const count = Number(data.update_count || 0);
      if (!res.ok || count <= 0) return;
      const versions = [...new Set((data.servers || []).filter(s => s.data?.verified && s.data?.update_available).map(s => `v${s.data.verified}`))].join(', ');
      if (localStorage.getItem('fleet-opencode-notice-version') === versions + ':' + count) return;
      notice.dataset.key = versions + ':' + count;
      notice.classList.remove('hidden');
      notice.innerHTML = `OpenCode update ${esc(versions)} is verified for ${count} server${count === 1 ? '' : 's'}. Manual confirmation is required before installation. <button class="btn btn-primary btn-sm" type="button" onclick="openOpencodeUpdates()">Review update</button> <button class="btn btn-ghost btn-sm" type="button" onclick="dismissOpencodeNotice()">Remind me later</button>`;
    } catch (_) {}
  };
  window.dismissOpencodeNotice = function () {
    document.getElementById('opencode-notice')?.classList.add('hidden');
    try { const p = document.getElementById('opencode-notice'); localStorage.setItem('fleet-opencode-notice-version', (p?.dataset.key || '')); } catch (_) {}
  };
})();
