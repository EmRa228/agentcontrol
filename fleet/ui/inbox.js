// Fleet Agent Inbox UI, smart notification settings, PWA push and source pairing.
(function () {
  'use strict';
  const inboxState = {
    initialized: false,
    loading: false,
    view: 'open',
    expanded: false,
    filtersOpen: false,
    items: [],
    projects: [],
    counts: {},
    requestSeq: 0,
    lastQuery: '',
    nextCursor: null,
    changeCursor: 0,
    serverFilter: '',
    projectFilter: '',
    stateFilter: '',
    search: '',
    searchTimer: null,
    caps: null,
    ws: null,
    wsTimer: null,
    wsBackoff: 1000,
    pollTimer: null,
    presenceTimer: null,
    presenceLast: { at: 0, key: '' },
    reconcileTimer: null,
    lastInteraction: Date.now(),
    detailsId: null,
    settings: null,
    servers: [],
    toastTimers: new Set(),
    toastSeen: new Set(),
    toastRecent: new Map(),
    syncing: false,
    syncPending: false,
    baseline: false,
    error: '',
    bulkBusy: false,
  };

  const stateLabels = {
    ready: 'Ready', failed: 'Failed', interrupted: 'Interrupted', permission: 'Permission needed',
    question: 'Question', stalled: 'Stalled', unknown: 'Needs review', running: 'Running',
    retrying: 'Retrying', stopped: 'Stopped', offline: 'Service offline', online: 'Service back online',
  };

  function inboxEsc(value) {
    return String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  }
  function inboxUuid() {
    if (crypto.randomUUID) return crypto.randomUUID().replaceAll('-', '');
    return Array.from(crypto.getRandomValues(new Uint8Array(16))).map(b => b.toString(16).padStart(2, '0')).join('');
  }
  function inboxDate(ms) {
    if (!ms) return '—';
    try { return new Date(ms).toLocaleString(); } catch (_) { return String(ms); }
  }
  function inboxRel(ms) {
    if (!ms) return '—';
    const diff = Date.now() - Number(ms);
    if (diff < 0) return inboxDate(ms);
    if (diff < 60000) return 'just now';
    if (diff < 3600000) return `${Math.floor(diff / 60000)}m ago`;
    if (diff < 86400000) return `${Math.floor(diff / 3600000)}h ago`;
    return `${Math.floor(diff / 86400000)}d ago`;
  }
  function inboxDuration(item) {
    const start = item.startedAt || item.changedAt;
    if (!start) return '';
    const end = (item.state === 'running' || item.state === 'retrying') ? Date.now() : (item.changedAt || Date.now());
    const sec = Math.max(0, Math.round((end - start) / 1000));
    if (sec < 60) return `${sec}s`;
    const min = Math.floor(sec / 60);
    if (min < 60) return `${min}m ${sec % 60}s`;
    return `${Math.floor(min / 60)}h ${min % 60}m`;
  }
  function inboxIsRunning() {
    return !document.getElementById('app')?.classList.contains('hidden') && !document.hidden;
  }

  function inboxShowError(message) {
    const el = document.getElementById('inbox-msg');
    if (el) el.textContent = message || '';
  }

  function renderInboxFilters() {
    const el = document.getElementById('inbox-filters');
    if (!el) return;
    const counts = inboxState.counts || {};
    const defs = [
      ['open', 'Open', counts.open || 0],
      ['unread', 'Unread', counts.unread || 0],
      ['running', 'Running', counts.running || 0],
      ['snoozed', 'Snoozed', counts.snoozed || 0],
      ['done', 'Done', counts.done || 0],
      ['all', 'All', ''],
    ];
    el.innerHTML = defs.map(([value, label, count]) =>
      `<button type="button" class="inbox-tab ${inboxState.view === value ? 'active' : ''}" data-inbox-view="${value}" role="tab" aria-selected="${inboxState.view === value}">${inboxEsc(label)}${count !== '' ? ` <span>${inboxEsc(count)}</span>` : ''}</button>`
    ).join('');
    el.querySelectorAll('[data-inbox-view]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const value = btn.dataset.inboxView;
        inboxState.view = value;
        inboxState.expanded = value !== 'open';
        inboxState.nextCursor = null;
        refreshInbox();
      });
    });
    renderInboxFilterControls();
  }

  function renderInboxFilterControls() {
    const panel = document.getElementById('inbox-filter-panel');
    const toggle = document.getElementById('inbox-filter-toggle');
    const countEl = document.getElementById('inbox-filter-count');
    const show = inboxState.expanded || inboxState.filtersOpen;
    if (panel) panel.classList.toggle('hidden', !show);
    if (toggle) toggle.setAttribute('aria-expanded', show ? 'true' : 'false');
    const active = [inboxState.search, inboxState.serverFilter, inboxState.projectFilter, inboxState.stateFilter].filter(Boolean).length;
    if (countEl) {
      countEl.textContent = String(active);
      countEl.classList.toggle('hidden', active === 0);
    }
    const search = document.getElementById('inbox-search');
    if (search && document.activeElement !== search && search.value !== inboxState.search) search.value = inboxState.search;
    const state = document.getElementById('inbox-state-filter');
    if (state && state.value !== inboxState.stateFilter) state.value = inboxState.stateFilter;
  }

  function renderInboxProjectFilter() {
    const select = document.getElementById('inbox-project-filter');
    if (!select) return;
    const names = new Set();
    const serverId = inboxState.serverFilter;
    for (const ref of (inboxState.projects || [])) if (ref) names.add(ref);
    for (const item of (inboxState.items || [])) if (item.projectRef && (!serverId || item.serverId === serverId)) names.add(item.projectRef);
    const opts = ['<option value="">All projects</option>'];
    for (const name of [...names].sort()) opts.push(`<option value="${inboxEsc(name)}">${inboxEsc(name)}</option>`);
    select.innerHTML = opts.join('');
    select.value = names.has(inboxState.projectFilter) || !inboxState.projectFilter ? inboxState.projectFilter : '';
    if (!names.has(inboxState.projectFilter) && inboxState.projectFilter) {
      select.insertAdjacentHTML('beforeend', `<option value="${inboxEsc(inboxState.projectFilter)}">${inboxEsc(inboxState.projectFilter)}</option>`);
      select.value = inboxState.projectFilter;
    }
  }

  function inboxServerName(serverId) {
    const found = (inboxState.servers || []).find((s) => (s.id || s.serverId) === serverId)
      || (lastSnapshot?.servers || []).find((s) => s.id === serverId);
    return found?.name || found?.serverName || serverId || 'server';
  }

  function renderInboxExpandButton() {
    const expand = document.getElementById('inbox-expand-btn');
    if (!expand) return;
    const total = Number(inboxState.counts?.open || 0);
    const compact = inboxState.view === 'open' && !inboxState.expanded;
    const more = inboxState.expanded ? true : (total > 2 || inboxState.items.length > 2 || Boolean(inboxState.nextCursor));
    expand.classList.toggle('hidden', Boolean(inboxState.error) || !(inboxState.view === 'open' && more));
    expand.textContent = inboxState.expanded ? 'Show less' : `Show all ${total || inboxState.items.length || 0} tasks`;
    const moreBtn = document.getElementById('inbox-more-btn');
    if (moreBtn) moreBtn.classList.toggle('hidden', compact || !inboxState.nextCursor);
  }

  function renderInboxBulkActions() {
    const counts = inboxState.counts || {};
    const readBtn = document.getElementById('inbox-read-all-btn');
    const doneBtn = document.getElementById('inbox-done-all-btn');
    const reopenBtn = document.getElementById('inbox-reopen-all-btn');
    const unread = Number(counts.unread || 0);
    const open = Number(counts.open || 0);
    const done = Number(counts.done || 0);
    const filtered = Boolean(inboxState.search || inboxState.serverFilter || inboxState.projectFilter || inboxState.stateFilter);
    if (readBtn) {
      readBtn.textContent = unread && !filtered ? `Mark all read (${unread})` : 'Mark all read';
      readBtn.classList.toggle('hidden', unread <= 0 && inboxState.view !== 'unread');
      readBtn.disabled = inboxState.bulkBusy || unread <= 0;
    }
    if (doneBtn) {
      doneBtn.textContent = open && !filtered ? `Mark all done (${open})` : 'Mark all done';
      doneBtn.classList.toggle('hidden', inboxState.view === 'done' || open <= 0);
      doneBtn.disabled = inboxState.bulkBusy || open <= 0;
    }
    if (reopenBtn) {
      reopenBtn.textContent = done && !filtered ? `Reopen all (${done})` : 'Reopen all';
      reopenBtn.classList.toggle('hidden', inboxState.view !== 'done' || done <= 0);
      reopenBtn.disabled = inboxState.bulkBusy || done <= 0;
    }
  }

  function renderInboxCards() {
    const list = document.getElementById('inbox-list');
    if (!list) return;
    if (inboxState.error) {
      list.innerHTML = `<div class="inbox-empty inbox-error" role="alert"><strong>Could not load tasks</strong><div class="sub">${inboxEsc(inboxState.error)}</div><button class="btn btn-ghost btn-sm" type="button" onclick="refreshInbox()">Retry</button></div>`;
      renderInboxExpandButton();
      return;
    }
    if (!inboxState.items.length) {
      list.innerHTML = inboxState.loading
        ? '<div class="inbox-empty">Loading tasks…</div>'
        : '<div class="inbox-empty">No tasks in this view. Try another filter or refresh.</div>';
      renderInboxExpandButton();
      return;
    }
    list.innerHTML = inboxState.items.map((item) => {
      const state = item.state || 'unknown';
      const stateLabel = stateLabels[state] || state;
      const badges = [];
      if (item.unread) badges.push('<span class="badge run">unread</span>');
      if (item.pinned) badges.push('<span class="badge pause">pinned</span>');
      if (item.snoozed) badges.push('<span class="badge">snoozed</span>');
      if (item.muted) badges.push('<span class="badge">muted</span>');
      if (item.done) badges.push('<span class="badge ok">done</span>');
      const reason = item.reason ? `<div class="inbox-meta">${inboxEsc(item.reason)}</div>` : '';
      const actions = [];
      actions.push(`<button class="btn btn-primary" type="button" data-inbox-action="open" data-id="${inboxEsc(item.id)}" data-rev="${inboxEsc(item.attentionRev)}">Open</button>`);
      actions.push(`<button class="btn btn-ghost" type="button" data-inbox-action="details" data-id="${inboxEsc(item.id)}">Details</button>`);
      if (item.done) actions.push(`<button class="btn btn-ghost" type="button" data-inbox-action="reopen" data-id="${inboxEsc(item.id)}">Reopen</button>`);
      else if (item.attentionRev > 0) actions.push(`<button class="btn btn-ghost" type="button" data-inbox-action="done" data-id="${inboxEsc(item.id)}">Done</button>`);
      if (item.unread) actions.push(`<button class="btn btn-ghost" type="button" data-inbox-action="read" data-id="${inboxEsc(item.id)}">Mark read</button>`);
      else actions.push(`<button class="btn btn-ghost" type="button" data-inbox-action="unread" data-id="${inboxEsc(item.id)}">Unread</button>`);
      if (item.snoozed) actions.push(`<button class="btn btn-ghost" type="button" data-inbox-action="unsnooze" data-id="${inboxEsc(item.id)}">Unsnooze</button>`);
      else if (!item.done && item.attentionRev > 0) actions.push(`<button class="btn btn-ghost" type="button" data-inbox-action="snooze" data-id="${inboxEsc(item.id)}">Snooze</button>`);
      actions.push(`<button class="btn btn-ghost" type="button" data-inbox-action="${item.pinned ? 'unpin' : 'pin'}" data-id="${inboxEsc(item.id)}">${item.pinned ? 'Unpin' : 'Pin'}</button>`);
      actions.push(`<button class="btn btn-ghost" type="button" data-inbox-action="${item.muted ? 'unmute' : 'mute'}" data-id="${inboxEsc(item.id)}">${item.muted ? 'Unmute' : 'Mute'}</button>`);
      actions.push(`<button class="btn btn-ghost" type="button" data-inbox-action="session" data-id="${inboxEsc(item.id)}">Session settings</button>`);
      return `<article class="inbox-card ${item.unread ? 'unread' : ''} ${item.pinned ? 'pinned' : ''} ${item.done ? 'done' : ''}" data-inbox-id="${inboxEsc(item.id)}">
        <div class="inbox-card-top">
          <div class="inbox-title">${inboxEsc(item.title || item.sessionId || 'Untitled session')}</div>
          <span class="inbox-state ${inboxEsc(state)}">${inboxEsc(stateLabel)}</span>
        </div>
        <div class="inbox-meta">
          <span>${inboxEsc(item.serverName || inboxServerName(item.serverId))}</span>
          <span>${inboxEsc(item.provider || 'agent')}</span>
          <span>${inboxEsc(item.projectRef || '')}</span>
          <span>${inboxEsc(inboxRel(item.changedAt || item.updatedAt))}</span>
          <span>${inboxEsc(inboxDuration(item))}</span>
          ${badges.join(' ')}
        </div>
        ${reason}
        <div class="inbox-actions">${actions.join('')}</div>
      </article>`;
    }).join('');
    renderInboxExpandButton();
  }

  function updateInboxBadgeMetrics() {
    const counts = inboxState.counts || {};
    const nav = document.getElementById('inbox-nav-count');
    if (nav) {
      const n = Number(counts.open || 0);
      nav.textContent = String(n);
      nav.classList.toggle('hidden', n <= 0);
    }
    const running = Number(counts.running || 0);
    const open = Number(counts.open || 0);
    const base = window.fleetOriginalTitle || 'Fleet AgentControl';
    if (running > 0) document.title = `⏳ (${running}) ${base}`;
    else if (open > 0) document.title = `✅ (${open}) ${base}`;
    else document.title = base;
    window.setFleetBadge(open || 0);
  }

  window.setFleetBadge = function (count) {
    if (navigator.setAppBadge) {
      (count > 0 ? navigator.setAppBadge(count) : navigator.clearAppBadge()).catch(() => {});
    }
  };

  function renderInboxServerFilter() {
    const select = document.getElementById('inbox-server-filter');
    if (!select) return;
    const current = inboxState.serverFilter;
    const servers = inboxState.servers.length ? inboxState.servers : (lastSnapshot?.servers || []);
    const opts = ['<option value="">All servers</option>'];
    for (const s of servers) {
      const id = s.id || s.serverId;
      if (!id) continue;
      if (!opts.some(o => o.includes(`value="${inboxEsc(id)}"`))) {
        opts.push(`<option value="${inboxEsc(id)}">${inboxEsc(s.name || s.serverName || id)}</option>`);
      }
    }
    if (current && !opts.some(o => o.includes(`value="${inboxEsc(current)}"`))) {
      opts.push(`<option value="${inboxEsc(current)}">${inboxEsc(current)}</option>`);
    }
    select.innerHTML = opts.join('');
    select.value = current || '';
    renderInboxProjectFilter();
    renderInboxFilterControls();
  }

  function inboxQueryParams() {
    const compact = inboxState.view === 'open' && !inboxState.expanded;
    const params = new URLSearchParams();
    params.set('view', inboxState.view);
    params.set('limit', compact ? '2' : '50');
    params.set('compact', compact ? '1' : '0');
    if (inboxState.serverFilter) params.set('server', inboxState.serverFilter);
    if (inboxState.projectFilter) params.set('project', inboxState.projectFilter);
    if (inboxState.stateFilter) params.set('state', inboxState.stateFilter);
    if (inboxState.search) params.set('q', inboxState.search);
    return params;
  }

  async function refreshInbox() {
    if (!inboxIsRunning()) return;
    const seq = ++inboxState.requestSeq;
    const params = inboxQueryParams();
    inboxState.lastQuery = params.toString();
    inboxState.loading = true;
    inboxShowError('');
    try {
      const res = await api('/api/fleet/inbox/tasks?' + params.toString());
      const data = await res.json().catch(() => ({}));
      if (seq !== inboxState.requestSeq) return;
      if (!res.ok) throw new Error(data.error || 'Inbox unavailable');
      inboxState.error = '';
      inboxState.loading = false;
      inboxState.items = data.items || [];
      inboxState.counts = data.counts || {};
      inboxState.projects = data.projects || inboxState.projects || [];
      inboxState.nextCursor = data.nextCursor || null;
      inboxState.changeCursor = data.changeCursor || 0;
      inboxState.baseline = true;
      renderInboxFilters();
      renderInboxServerFilter();
      renderInboxProjectFilter();
      renderInboxCards();
      renderInboxFilterControls();
      updateInboxBadgeMetrics();
      renderInboxBulkActions();
      if (data.serverTime) updateInboxServerTime(data.serverTime);
    } catch (e) {
      if (seq === inboxState.requestSeq && e.message !== 'unauthorized') {
        inboxState.error = e.message || 'Could not load inbox';
        inboxShowError(inboxState.error);
        renderInboxCards();
      }
    } finally {
      if (seq === inboxState.requestSeq) inboxState.loading = false;
    }
  }

  function updateInboxServerTime() { /* reserved for clock skew display */ }

  async function loadMoreInbox() {
    if (!inboxState.nextCursor || inboxState.loading) return;
    const seq = ++inboxState.requestSeq;
    inboxState.loading = true;
    try {
      const params = new URLSearchParams(inboxState.lastQuery || inboxQueryParams().toString());
      params.set('cursor', inboxState.nextCursor);
      const res = await api('/api/fleet/inbox/tasks?' + params.toString());
      const data = await res.json().catch(() => ({}));
      if (seq !== inboxState.requestSeq) return;
      if (!res.ok) throw new Error(data.error || 'Inbox unavailable');
      const seen = new Set(inboxState.items.map((i) => i.id));
      inboxState.items.push(...(data.items || []).filter((i) => !seen.has(i.id)));
      inboxState.nextCursor = data.nextCursor || null;
      inboxState.counts = data.counts || inboxState.counts;
      renderInboxCards();
      renderInboxFilters();
      renderInboxFilterControls();
      updateInboxBadgeMetrics();
    } catch (e) { if (seq === inboxState.requestSeq) inboxShowError(e.message); }
    finally { if (seq === inboxState.requestSeq) inboxState.loading = false; }
  }

  window.toggleInboxExpanded = function () {
    inboxState.expanded = !inboxState.expanded;
    inboxState.nextCursor = null;
    refreshInbox();
  };

  window.toggleInboxFilters = function () {
    inboxState.filtersOpen = !inboxState.filtersOpen;
    renderInboxFilterControls();
  };

  window.clearInboxFilters = function () {
    inboxState.search = '';
    inboxState.serverFilter = '';
    inboxState.projectFilter = '';
    inboxState.stateFilter = '';
    const search = document.getElementById('inbox-search');
    if (search) search.value = '';
    const state = document.getElementById('inbox-state-filter');
    if (state) state.value = '';
    renderInboxFilterControls();
    refreshInbox();
  };

  window.markAllInbox = async function (action) {
    if (inboxState.bulkBusy) return;
    const counts = inboxState.counts || {};
    if (action === 'done' && Number(counts.open || 0) > 1
        && !confirm(`Mark all ${counts.open} matching open tasks as done?`)) return;
    if (action === 'reopen' && Number(counts.done || 0) > 1
        && !confirm(`Reopen all ${counts.done} matching done tasks?`)) return;
    inboxState.bulkBusy = true;
    renderInboxBulkActions();
    try {
      const filters = {
        view: inboxState.view,
        server: inboxState.serverFilter,
        project: inboxState.projectFilter,
        state: inboxState.stateFilter,
        q: inboxState.search,
      };
      const res = await api('/api/fleet/inbox/tasks/bulk', {
        method: 'POST',
        body: JSON.stringify({ action, filters, requestId: inboxUuid() }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Could not update tasks');
      const n = Number(data.affected || 0);
      const title = action === 'read' ? 'Marked all read' : action === 'done' ? 'Marked all done' : action === 'reopen' ? 'Reopened tasks' : 'Marked all unread';
      showInboxToast(title, n ? `${n} task${n === 1 ? '' : 's'} updated.` : 'No matching tasks needed changes.', {
        dedupeKey: `bulk:${action}:${Date.now()}`,
      });
      await refreshInbox();
    } catch (e) {
      showInboxToast('Bulk action failed', e.message || 'Could not update tasks');
    } finally {
      inboxState.bulkBusy = false;
      renderInboxBulkActions();
    }
  };

  window.onInboxSearch = function () {
    const el = document.getElementById('inbox-search');
    inboxState.search = el ? el.value.trim() : '';
    renderInboxFilterControls();
    clearTimeout(inboxState.searchTimer);
    inboxState.searchTimer = setTimeout(() => refreshInbox(), 280);
  };

  window.onInboxServerFilter = function () {
    const el = document.getElementById('inbox-server-filter');
    inboxState.serverFilter = el ? el.value : '';
    inboxState.projectFilter = '';
    renderInboxProjectFilter();
    renderInboxFilterControls();
    refreshInbox();
  };

  window.onInboxProjectFilter = function () {
    const el = document.getElementById('inbox-project-filter');
    inboxState.projectFilter = el ? el.value : '';
    renderInboxFilterControls();
    refreshInbox();
  };

  window.onInboxStateFilter = function () {
    const el = document.getElementById('inbox-state-filter');
    inboxState.stateFilter = el ? el.value : '';
    renderInboxFilterControls();
    refreshInbox();
  };

  function findInboxItem(id) { return inboxState.items.find((i) => i.id === id); }

  async function openInboxTask(id, rev) {
    const item = findInboxItem(id);
    const body = { requestId: inboxUuid() };
    if (rev !== undefined && rev !== null && Number(rev) > 0) body.expectedAttentionRev = Number(rev);
    else if (item && item.attentionRev > 0) body.expectedAttentionRev = item.attentionRev;
    try {
      const res = await api(`/api/fleet/inbox/tasks/${encodeURIComponent(id)}/open`, {
        method: 'POST', body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (res.status === 401 && data.code === 'server_auth_required') {
        window.__pendingInboxOpen = { id, rev: rev || (item?.attentionRev || 0) };
        showInboxToast('Server sign-in required', 'Sign in to this server again; Fleet will continue opening the same session.', { serverId: data.serverId });
        if (data.serverId && typeof openReauthModal === 'function') openReauthModal(data.serverId);
        return;
      }
      if (!res.ok || !data.url) {
        showInboxToast('Could not open session', data.error || 'The server could not open this session.');
        if (res.status === 409) refreshInbox();
        return;
      }
      window.location.assign(data.url);
    } catch (e) {
      showInboxToast('Could not open session', e.message || 'Network error');
    }
  }
  window.openInboxTask = openInboxTask;

  async function inboxAction(id, action, extra = {}) {
    const item = findInboxItem(id);
    const body = {
      action, requestId: inboxUuid(),
      ...(item ? { expectedRevision: item.revision, expectedAttentionRev: item.attentionRev } : {}),
      ...extra,
    };
    try {
      const res = await api(`/api/fleet/inbox/tasks/${encodeURIComponent(id)}/action`, {
        method: 'POST', body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (res.status === 409) {
        showInboxToast('Task changed', 'The task was updated on another device; refreshing.');
        await refreshInbox();
        return null;
      }
      if (!res.ok) { showInboxToast('Action failed', data.error || 'Could not update task'); return null; }
      if (action === 'done') {
        const task = data.task;
        showInboxToast('Marked done', task?.title || 'Task completed', {
          actions: [{ label: 'Undo', run: () => inboxAction(id, 'reopen') }],
        });
      }
      await refreshInbox();
      return data;
    } catch (e) { showInboxToast('Action failed', e.message || 'Network error'); return null; }
  }

  function openInboxSnooze(id) {
    const existing = document.getElementById('inbox-snooze-modal');
    if (existing) existing.remove();
    const wrap = document.createElement('div');
    wrap.id = 'inbox-snooze-modal';
    wrap.className = 'modal-overlay';
    wrap.innerHTML = `<div class="modal" style="max-width:420px">
      <div class="modal-header"><h2>Snooze task</h2><button type="button" class="modal-close-x" aria-label="Close">×</button></div>
      <div class="btn-group" style="margin:10px 0">
        <button class="btn btn-ghost btn-sm" data-snooze="15">15 minutes</button>
        <button class="btn btn-ghost btn-sm" data-snooze="60">1 hour</button>
        <button class="btn btn-ghost btn-sm" data-snooze="tonight">Tonight 20:00</button>
        <button class="btn btn-ghost btn-sm" data-snooze="morning">Tomorrow 09:00</button>
      </div>
      <label>Or choose a time</label>
      <input id="inbox-snooze-custom" type="datetime-local">
      <div class="modal-actions">
        <button class="btn btn-ghost btn-sm" type="button" data-snooze-cancel>Cancel</button>
        <button class="btn btn-primary btn-sm" type="button" data-snooze-custom-apply>Save</button>
      </div>
    </div>`;
    document.body.appendChild(wrap);
    const close = () => wrap.remove();
    wrap.querySelector('.modal-close-x').addEventListener('click', close);
    wrap.querySelector('[data-snooze-cancel]').addEventListener('click', close);
    wrap.addEventListener('click', (e) => { if (e.target === wrap) close(); });
    const choose = async (until) => { close(); await inboxAction(id, 'snooze', { until }); };
    wrap.querySelectorAll('[data-snooze]').forEach((btn) => btn.addEventListener('click', () => {
      const key = btn.dataset.snooze;
      const now = new Date();
      let until = now.getTime();
      if (key === 'tonight') {
        const d = new Date(now); d.setHours(20, 0, 0, 0);
        if (d.getTime() <= now.getTime()) d.setDate(d.getDate() + 1);
        until = d.getTime();
      } else if (key === 'morning') {
        const d = new Date(now); d.setDate(d.getDate() + 1); d.setHours(9, 0, 0, 0);
        until = d.getTime();
      } else {
        until = now.getTime() + Number(key) * 60000;
      }
      choose(until);
    }));
    wrap.querySelector('[data-snooze-custom-apply]').addEventListener('click', () => {
      const value = document.getElementById('inbox-snooze-custom').value;
      if (!value) return;
      const until = new Date(value).getTime();
      if (!Number.isFinite(until) || until <= Date.now()) { showInboxToast('Invalid time', 'Choose a future time.'); return; }
      choose(until);
    });
  }

  async function openInboxDetails(id) {
    try {
      const res = await api(`/api/fleet/inbox/tasks/${encodeURIComponent(id)}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Could not load task');
      const task = data.task;
      const runs = (data.runs || []).map((r) => `<tr><td>${inboxEsc(inboxDate(r.changed_at ? r.changed_at * (r.changed_at < 1e12 ? 1000 : 1) : null))}</td><td>${inboxEsc(r.state)}</td><td>${inboxEsc(r.reason || '')}</td></tr>`).join('');
      const events = (data.events || []).map((e) => `<tr><td>${inboxEsc(inboxDate(e.occurred_at < 1e12 ? e.occurred_at * 1000 : e.occurred_at))}</td><td>${inboxEsc(e.kind)}</td><td>${inboxEsc(e.run_id || '')}</td></tr>`).join('');
      const wrap = document.createElement('div');
      wrap.id = 'inbox-details-modal';
      wrap.className = 'modal-overlay';
      wrap.innerHTML = `<div class="modal modal-wide">
        <div class="modal-header"><h2>${inboxEsc(task.title || task.sessionId || 'Task')}</h2><button class="modal-close-x" aria-label="Close">×</button></div>
        <p class="sub">${inboxEsc(task.serverId)} · ${inboxEsc(task.provider)} · ${inboxEsc(task.state)} · ${inboxEsc(task.sessionId)}</p>
        <p class="sub">${inboxEsc(task.reason || 'No additional reason')}</p>
        <div class="modal-actions" style="justify-content:flex-start">
          <button class="btn btn-primary btn-sm" data-detail-open>Open session</button>
          <button class="btn btn-ghost btn-sm" data-detail-done>${task.done ? 'Reopen' : 'Done'}</button>
          <button class="btn btn-ghost btn-sm" data-detail-snooze>Snooze</button>
        </div>
        <div class="section-title" style="margin-top:14px">Runs</div>
        <div class="table-wrap"><table class="projects-table"><thead><tr><th>When</th><th>State</th><th>Reason</th></tr></thead><tbody>${runs || '<tr><td colspan="3" class="sub">No runs</td></tr>'}</tbody></table></div>
        <div class="section-title" style="margin-top:14px">Recent events</div>
        <div class="table-wrap"><table class="projects-table"><thead><tr><th>When</th><th>Kind</th><th>Run</th></tr></thead><tbody>${events || '<tr><td colspan="3" class="sub">No events</td></tr>'}</tbody></table></div>
        <div class="modal-actions"><button class="btn btn-ghost btn-sm" data-detail-close>Close</button></div>
      </div>`;
      document.body.appendChild(wrap);
      const close = () => wrap.remove();
      wrap.querySelector('.modal-close-x').addEventListener('click', close);
      wrap.querySelector('[data-detail-close]').addEventListener('click', close);
      wrap.addEventListener('click', (e) => { if (e.target === wrap) close(); });
      wrap.querySelector('[data-detail-open]').addEventListener('click', () => { close(); openInboxTask(id, task.attentionRev); });
      wrap.querySelector('[data-detail-done]').addEventListener('click', async () => { close(); await inboxAction(id, task.done ? 'reopen' : 'done'); });
      wrap.querySelector('[data-detail-snooze]').addEventListener('click', () => { close(); openInboxSnooze(id); });
      // Explicitly opening the detail page counts as reading the current attention.
      if (task.unread) inboxAction(id, 'read');
    } catch (e) { showInboxToast('Could not load details', e.message); }
  }

  window.showInboxToast = function (title, body, options = {}) {
    const container = document.getElementById('inbox-toasts');
    if (!container) {
      if (options.taskId) window.openInboxTask && openInboxTask(options.taskId, options.rev || 0);
      return;
    }
    const now = Date.now();
    const taskKey = options.taskId && options.rev ? `task:${options.taskId}:${options.rev}` : '';
    const dedupeKey = options.dedupeKey || taskKey || `${title || ''}|${body || ''}`;
    if (taskKey) {
      if (inboxState.toastSeen.has(dedupeKey)) return;
      inboxState.toastSeen.add(dedupeKey);
      if (inboxState.toastSeen.size > 500) {
        const first = inboxState.toastSeen.values().next().value;
        inboxState.toastSeen.delete(first);
      }
    } else {
      const last = inboxState.toastRecent.get(dedupeKey) || 0;
      if (now - last < (Number(options.dedupeWindowMs) || 2500)) return;
      inboxState.toastRecent.set(dedupeKey, now);
      if (inboxState.toastRecent.size > 200) {
        for (const [key, at] of inboxState.toastRecent) {
          if (now - at > 60000) inboxState.toastRecent.delete(key);
        }
      }
    }
    const duration = Math.max(1000, Number(options.duration ?? 8000));
    if (options.taskId) {
      for (const old of [...container.querySelectorAll('.inbox-toast')]) {
        if (old.dataset.taskId === String(options.taskId)) old.remove();
      }
    }
    const el = document.createElement('div');
    el.className = 'inbox-toast';
    el.dataset.toastKey = dedupeKey;
    if (options.taskId) el.dataset.taskId = String(options.taskId);
    el.style.touchAction = 'pan-y';
    const content = document.createElement('div');
    const strong = document.createElement('strong');
    strong.textContent = title || 'AgentControl Fleet';
    const p = document.createElement('div');
    p.style.whiteSpace = 'pre-line';
    p.textContent = body || '';
    content.append(strong, p);
    const dismissToast = () => {
      clearTimeout(timer);
      inboxState.toastTimers.delete(timer);
      el.remove();
    };
    if (options.taskId) {
      content.style.cursor = 'pointer';
      content.addEventListener('click', () => { dismissToast(); window.openInboxTask(options.taskId, options.rev || 0); });
    }
    el.appendChild(content);
    const btnRow = document.createElement('div');
    if (options.taskId) {
      const open = document.createElement('button');
      open.className = 'btn btn-primary btn-sm';
      open.textContent = 'Open chat';
      open.addEventListener('click', (event) => { event.stopPropagation(); dismissToast(); window.openInboxTask(options.taskId, options.rev || 0); });
      btnRow.appendChild(open);
      const fleet = document.createElement('button');
      fleet.className = 'btn btn-ghost btn-sm';
      fleet.textContent = 'Fleet';
      fleet.addEventListener('click', (event) => { event.stopPropagation(); dismissToast(); if (window.focusInboxTask) window.focusInboxTask(options.taskId, options.rev || 0); else focusInbox(); });
      btnRow.appendChild(fleet);
    }
    for (const action of (options.actions || [])) {
      const b = document.createElement('button');
      b.className = 'btn btn-ghost btn-sm';
      b.textContent = action.label;
      b.addEventListener('click', (event) => { event.stopPropagation(); dismissToast(); action.run(); });
      btnRow.appendChild(b);
    }
    const dismiss = document.createElement('button');
    dismiss.className = 'btn btn-ghost btn-sm';
    dismiss.textContent = 'Dismiss';
    dismiss.addEventListener('click', (event) => { event.stopPropagation(); dismissToast(); });
    btnRow.appendChild(dismiss);
    el.appendChild(btnRow);
    const progress = document.createElement('div');
    progress.className = 'inbox-toast-progress';
    progress.setAttribute('aria-hidden', 'true');
    const bar = document.createElement('i');
    bar.style.animationDuration = `${duration}ms`;
    progress.appendChild(bar);
    el.appendChild(progress);
    // Swipe left to dismiss the in-app notification (does not mark the task done).
    let startX = 0, startY = 0, swiping = false;
    el.addEventListener('pointerdown', (event) => {
      if (event.target.closest('button')) return;
      startX = event.clientX; startY = event.clientY; swiping = true;
    });
    el.addEventListener('pointermove', (event) => {
      if (!swiping) return;
      const dx = event.clientX - startX;
      const dy = event.clientY - startY;
      if (dx < 0 && Math.abs(dx) > Math.abs(dy)) {
        el.style.transform = `translateX(${Math.max(dx, -110)}px)`;
        el.style.opacity = String(Math.max(0.35, 1 + dx / 180));
      }
    });
    const endSwipe = (event) => {
      if (!swiping) return;
      swiping = false;
      const dx = event.clientX - startX;
      el.style.transform = '';
      el.style.opacity = '';
      if (dx < -55) dismissToast();
    };
    el.addEventListener('pointerup', endSwipe);
    el.addEventListener('pointercancel', endSwipe);
    container.appendChild(el);
    while (container.children.length > 4) {
      const oldest = container.firstElementChild;
      if (oldest) oldest.remove();
    }
    const timer = setTimeout(dismissToast, duration);
    inboxState.toastTimers.add(timer);
    if (options.serverId && typeof openReauthModal === 'function') { /* link handled by caller */ }
    if (options.playSound !== false) playInboxSound(options.urgent);
  };

  let inboxAudioContext = null;
  function playInboxSound(urgent) {
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      inboxAudioContext = inboxAudioContext || new Ctx();
      if (inboxAudioContext.state === 'suspended') return; // requires a user gesture
      const osc = inboxAudioContext.createOscillator();
      const gain = inboxAudioContext.createGain();
      osc.type = 'sine';
      osc.frequency.value = urgent ? 880 : 660;
      gain.gain.setValueAtTime(0.0001, inboxAudioContext.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.08, inboxAudioContext.currentTime + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, inboxAudioContext.currentTime + (urgent ? 0.35 : 0.22));
      osc.connect(gain).connect(inboxAudioContext.destination);
      osc.start();
      osc.stop(inboxAudioContext.currentTime + (urgent ? 0.36 : 0.24));
    } catch (_) {}
  }

  // ---- realtime invalidation + smart presence ------------------------------
  async function syncInboxChanges() {
    if (!inboxIsRunning()) return;
    if (inboxState.syncing) { inboxState.syncPending = true; return; }
    if (!inboxState.baseline) { await refreshInbox(); return; }
    inboxState.syncing = true;
    try {
      const res = await api(`/api/fleet/inbox/changes?after=${encodeURIComponent(inboxState.changeCursor || 0)}`);
      if (!res.ok) return;
      const data = await res.json();
      if (data.reset) {
        inboxState.changeCursor = Number(data.cursor || 0);
        if (data.counts) inboxState.counts = data.counts;
        await refreshInbox();
        return;
      }
      const changed = Array.isArray(data.changed) ? data.changed : [];
      const cursor = Number(data.cursor || inboxState.changeCursor || 0);
      if (cursor > (inboxState.changeCursor || 0)) inboxState.changeCursor = cursor;
      if (changed.length) {
        await refreshInbox();
        // Surface only the latest event per task as one in-app toast, never auto-mark it done.
        const unique = new Map();
        for (const item of changed) if (item && item.id) unique.set(item.id, item);
        for (const item of unique.values()) {
          if (!item.unread || !(Number(item.attentionRev || 0) > 0)) continue;
          const key = `task:${item.id}:${item.attentionRev}`;
          if (inboxState.toastSeen.has(key)) continue;
          const stateText = stateLabels[item.state] || item.state || 'Update';
          const reason = item.reason ? ` — ${String(item.reason).slice(0, 120)}` : '';
          const meta = [inboxServerName(item.serverId), item.projectRef].filter(Boolean).join(' · ');
          showInboxToast(`${stateText} · ${item.title || item.sessionId || 'Task'}`, `${meta}${reason}`, {
            taskId: item.id,
            rev: item.attentionRev,
            urgent: ['permission', 'question', 'failed', 'interrupted'].includes(item.state),
            playSound: true,
            dedupeKey: key,
          });
        }
      }
      if (data.counts) {
        inboxState.counts = data.counts;
        updateInboxBadgeMetrics();
        renderInboxFilters();
        renderInboxBulkActions();
      }
      if (data.serverTime) updateInboxServerTime(data.serverTime);
    } catch (_) {} finally {
      inboxState.syncing = false;
      if (inboxState.syncPending) {
        inboxState.syncPending = false;
        setTimeout(syncInboxChanges, 0);
      }
    }
  }

  function connectInboxWs() {
    if (!inboxState.caps || !inboxState.caps.realtime || !('WebSocket' in window) || !inboxIsRunning()) return;
    if (inboxState.ws && (inboxState.ws.readyState === WebSocket.OPEN || inboxState.ws.readyState === WebSocket.CONNECTING)) return;
    try {
      const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
      const ws = new WebSocket(`${proto}//${location.host}/api/fleet/inbox/ws`);
      inboxState.ws = ws;
      ws.onopen = () => { inboxState.wsBackoff = 1000; scheduleInboxReconcile(); try { ws.send('ping'); } catch (_) {} };
      ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(event.data);
          if (msg.type === 'invalidate' || msg.type === 'hello') syncInboxChanges();
        } catch (_) {}
      };
      ws.onclose = () => {
        inboxState.ws = null;
        if (!inboxIsRunning()) return;
        clearTimeout(inboxState.wsTimer);
        const delay = inboxState.wsBackoff + Math.floor(Math.random() * 400);
        inboxState.wsBackoff = Math.min(60000, inboxState.wsBackoff * 2);
        inboxState.wsTimer = setTimeout(connectInboxWs, delay);
      };
      ws.onerror = () => { try { ws.close(); } catch (_) {} };
    } catch (_) {}
  }

  function sendInboxPresence(force = false) {
    if (!inboxIsRunning()) return;
    const focused = document.hasFocus ? document.hasFocus() : false;
    const key = `${document.visibilityState === 'visible'}:${focused}`;
    const now = Date.now();
    if (!force && key === inboxState.presenceLast.key && now - inboxState.presenceLast.at < 30000) return;
    if (!force && key === inboxState.presenceLast.key && inboxState.presenceLast.at && now - inboxState.presenceLast.at < 1000) return;
    inboxState.presenceLast = { at: now, key };
    fetch('/api/fleet/inbox/presence', {
      method: 'POST', credentials: 'same-origin', keepalive: true,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ taskId: '', visible: document.visibilityState === 'visible', focused, lastInteractionAt: inboxState.lastInteraction }),
    }).catch(() => {});
  }
  function bindInboxPresence() {
    const interact = () => {
      inboxState.lastInteraction = Date.now();
      if (inboxState.presenceLast.key !== `${document.visibilityState === 'visible'}:${Boolean(document.hasFocus && document.hasFocus())}`) sendInboxPresence(false);
    };
    ['pointerdown', 'keydown', 'touchstart'].forEach((name) => window.addEventListener(name, interact, { passive: true }));
    ['focus', 'visibilitychange', 'pageshow'].forEach((name) => window.addEventListener(name, () => {
      inboxState.lastInteraction = Date.now();
      sendInboxPresence(name === 'visibilitychange');
      if (name === 'visibilitychange' && !document.hidden) { syncInboxChanges(); if (inboxState.caps?.realtime) connectInboxWs(); }
    }, { passive: true }));
  }

  async function loadInboxCaps() {
    try {
      const res = await api('/api/fleet/inbox/capabilities');
      if (!res.ok) return;
      inboxState.caps = await res.json();
      try {
        const sres = await api('/api/servers');
        if (sres.ok) {
          const list = await sres.json();
          inboxState.servers = list.servers || [];
          renderInboxServerFilter();
          renderInboxCards();
        }
      } catch (_) {}
      connectInboxWs();
    } catch (_) {}
  }

  async function focusInboxTask(id, rev) {
    focusInbox();
    if (id && rev) {
      // Opening the Fleet inbox action is a reaction to the Fleet notification,
      // so cancel any delayed Telegram/ntfy fallback without marking the task done.
      try { await inboxAction(id, 'read', { expectedAttentionRev: rev }); } catch (_) {}
    }
    let card = Array.from(document.querySelectorAll('.inbox-card')).find((el) => el.dataset.inboxId === id);
    if (!card) {
      inboxState.expanded = true;
      await refreshInbox();
      card = Array.from(document.querySelectorAll('.inbox-card')).find((el) => el.dataset.inboxId === id);
    }
    if (card) {
      card.scrollIntoView({ behavior: 'smooth', block: 'center' });
      card.classList.add('highlight');
      setTimeout(() => card.classList.remove('highlight'), 3000);
    }
  }
  window.focusInboxTask = focusInboxTask;

  async function consumeInboxDeepLink() {
    const url = new URL(location.href);
    const id = url.searchParams.get('inboxTask');
    if (!id) return;
    const rev = Number(url.searchParams.get('rev') || 0);
    const intent = url.searchParams.get('intent') || '';
    const action = url.searchParams.get('action') || '';
    const minutes = Number(url.searchParams.get('minutes') || 60);
    url.searchParams.delete('inboxTask'); url.searchParams.delete('rev'); url.searchParams.delete('intent');
    url.searchParams.delete('action'); url.searchParams.delete('minutes');
    try { history.replaceState(history.state, '', url.pathname + url.search + url.hash); } catch (_) {}
    if (intent === 'confirm' && action) {
      if (action === 'done') await inboxAction(id, 'done', { expectedAttentionRev: rev || undefined });
      else if (action === 'snooze') await inboxAction(id, 'snooze', { until: Date.now() + Math.max(1, minutes) * 60000 });
      return;
    }
    if (intent === 'open') await openInboxTask(id, rev);
    else await focusInboxTask(id, rev);
  }

  function scheduleInboxReconcile() {
    clearTimeout(inboxState.reconcileTimer);
    const healthy = inboxState.caps?.realtime && inboxState.ws && inboxState.ws.readyState === WebSocket.OPEN;
    const delay = healthy ? 600000 : 180000;
    inboxState.reconcileTimer = setTimeout(async () => {
      if (!inboxIsRunning()) return;
      try { await syncInboxChanges(); if (!healthy) await refreshInbox(); } finally { scheduleInboxReconcile(); }
    }, delay);
  }

  window.initInbox = async function () {
    if (!inboxState.initialized) {
      inboxState.initialized = true;
      const list = document.getElementById('inbox-list');
      if (list) {
        list.addEventListener('click', (event) => {
          const btn = event.target.closest('[data-inbox-action]');
          if (!btn) return;
          const id = btn.dataset.id;
          const action = btn.dataset.inboxAction;
          if (action === 'open') openInboxTask(id, btn.dataset.rev);
          else if (action === 'details') openInboxDetails(id);
          else if (action === 'snooze') openInboxSnooze(id);
          else if (action === 'session') openSessionSettings(id);
          else inboxAction(id, action);
        });
      }
      const more = document.getElementById('inbox-more-btn');
      if (more) more.addEventListener('click', loadMoreInbox);
      bindInboxPresence();
      sendInboxPresence(true);
      loadInboxCaps().then(() => {
        if (!inboxState.initialized) return;
        if (inboxState.caps?.realtime) connectInboxWs();
        scheduleInboxReconcile();
      });
    }
    renderInboxFilters();
    renderInboxServerFilter();
    renderInboxFilterControls();
    await refreshInbox();
    await consumeInboxDeepLink();
  };

  window.stopInbox = function () {
    clearTimeout(inboxState.wsTimer);
    clearTimeout(inboxState.searchTimer);
    clearInterval(inboxState.pollTimer);
    clearInterval(inboxState.presenceTimer);
    clearTimeout(inboxState.reconcileTimer);
    inboxState.reconcileTimer = null;
    inboxState.pollTimer = null;
    inboxState.presenceTimer = null;
    if (inboxState.ws) { try { inboxState.ws.close(); } catch (_) {} inboxState.ws = null; }
    for (const timer of inboxState.toastTimers) clearTimeout(timer);
    inboxState.toastTimers.clear();
    inboxState.toastSeen.clear();
    inboxState.toastRecent.clear();
    inboxState.items = [];
    inboxState.counts = {};
    inboxState.projects = [];
    inboxState.nextCursor = null;
    inboxState.changeCursor = 0;
    inboxState.baseline = false;
    inboxState.syncing = false;
    inboxState.syncPending = false;
    inboxState.error = '';
    inboxState.requestSeq += 1;
    const list = document.getElementById('inbox-list');
    if (list) list.innerHTML = '';
    const toasts = document.getElementById('inbox-toasts');
    if (toasts) toasts.innerHTML = '';
    inboxState.initialized = false;
  };

  window.focusInbox = function () {
    document.getElementById('inbox-section')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  // ---- settings modal -------------------------------------------------------
  function settingsModal() { return document.getElementById('inbox-settings-modal'); }

  window.openInboxSettings = async function () {
    closeInboxSettings();
    const wrap = document.createElement('div');
    wrap.id = 'inbox-settings-modal';
    wrap.className = 'modal-overlay';
    wrap.innerHTML = `<div class="modal modal-wide">
      <div class="modal-header"><h2>Inbox settings</h2><button class="modal-close-x" aria-label="Close">×</button></div>
      <div id="inbox-settings-body"><p class="sub">Loading…</p></div>
      <div class="modal-actions"><button class="btn btn-ghost btn-sm" type="button" data-inbox-settings-close>Close</button></div>
    </div>`;
    document.body.appendChild(wrap);
    wrap.querySelector('.modal-close-x').addEventListener('click', closeInboxSettings);
    wrap.querySelector('[data-inbox-settings-close]').addEventListener('click', closeInboxSettings);
    wrap.addEventListener('click', (e) => { if (e.target === wrap) closeInboxSettings(); });
    await loadInboxSettings();
  };
  function closeInboxSettings() { settingsModal()?.remove(); }
  window.closeInboxSettings = closeInboxSettings;

  async function loadInboxSettings() {
    const body = document.getElementById('inbox-settings-body');
    if (!body) return;
    body.innerHTML = '<p class="sub">Loading…</p>';
    try {
      const [capsRes, channelsRes, devicesRes, prefsRes, sourcesRes, serversRes, deviceStatus, diagRes] = await Promise.all([
        api('/api/fleet/inbox/capabilities'),
        api('/api/fleet/inbox/channels'),
        api('/api/fleet/inbox/devices'),
        api('/api/fleet/inbox/preferences?scope=global&scopeId='),
        api('/api/fleet/inbox/sources'),
        api('/api/servers'),
        window.fleetDeviceStatus ? window.fleetDeviceStatus() : Promise.resolve({ device: false }),
        api('/api/fleet/inbox/diagnostics'),
      ]);
      const caps = await capsRes.json().catch(() => ({}));
      const channels = await channelsRes.json().catch(() => ({}));
      const devices = await devicesRes.json().catch(() => ({}));
      const prefsData = await prefsRes.json().catch(() => ({}));
      const sources = await sourcesRes.json().catch(() => ({}));
      const servers = await serversRes.json().catch(() => ({}));
      const diag = await diagRes.json().catch(() => ({}));
      const pref = (prefsData.preferences || []).find((p) => p.scope === 'global' && p.scopeId === '' && p.channel === 'global')?.settings || {};
      inboxState.servers = servers.servers || [];
      const sourceMap = new Map((sources.sources || []).map((s) => [s.serverId, s]));
      const ch = channels.channels || {};
      const prefJson = JSON.stringify(pref, null, 2);
      const fmtWhen = (ms) => ms ? new Date(Number(ms)).toLocaleString() : '—';
      const diagRows = (diag.recent || []).slice(0, 20).map((row) => {
        const server = (inboxState.servers.find((s) => s.id === row.server_id) || {}).name || row.server_id || '';
        return `<div class="shared-row"><span><strong>${inboxEsc(row.channel)} · ${inboxEsc(row.purpose)} · ${inboxEsc(row.state)}</strong>
          <small class="sub">${inboxEsc(row.title || row.task_id || '')} · ${inboxEsc(server)} · due ${inboxEsc(fmtWhen(row.due_at))}${row.sent_at ? ` · sent ${inboxEsc(fmtWhen(row.sent_at))}` : ''}${row.last_error_code ? ` · ${inboxEsc(row.last_error_code)}` : ''}</small></span></div>`;
      }).join('');
      const alarm = diag.alarm || {};
      const diagSummary = (diag.summary || []).map((row) => `${row.channel}/${row.purpose}/${row.state}: ${row.n}`).join(' · ');
      const channelsDiag = diag.channels || {};
      const diagHtml = `<div class="section-title" style="margin-top:18px">Delivery diagnostics</div>
        <p class="sub">ntfy enabled: ${channelsDiag.ntfy?.enabled ? 'yes' : 'no'} · topic set: ${channelsDiag.ntfy?.topic_set ? 'yes' : 'no'} · ${inboxEsc(channelsDiag.ntfy?.url || '')}<br>
        Next scheduler alarm: ${inboxEsc(alarm.alarm ? fmtWhen(alarm.alarm) : 'none')} · server time ${inboxEsc(fmtWhen(diag.serverTime))}<br>
        ${inboxEsc(diagSummary || 'No deliveries recorded yet.')}</p>
        <div id="inbox-diagnostics-list">${diagRows || '<p class="sub">No delivery attempts recorded yet.</p>'}</div>`;
      body.innerHTML = `
        <div class="section-title">Install / PWA</div>
        <p class="sub" id="pwa-settings-status"></p>
        <div class="btn-group"><button class="btn btn-primary btn-sm" type="button" id="pwa-install-settings">Install app</button>
        <button class="btn btn-ghost btn-sm" type="button" id="pwa-test-push">Enable push on this device</button>
        <button class="btn btn-ghost btn-sm" type="button" id="pwa-test-notify">Send test notification</button></div>
        <p class="sub" id="pwa-push-status"></p>

        <div class="section-title" style="margin-top:16px">Notification rules</div>
        <div class="modal-grid">
          <div><label>Mode</label><select id="inbox-pref-mode"><option value="smart">Smart (respect focus/presence)</option><option value="always">Always notify every device</option><option value="action_only">Only needs attention / errors</option><option value="inbox_only">Inbox only (no push)</option></select></div>
          <div><label>Notification detail</label><select id="inbox-pref-privacy"><option value="chat">Server + chat title + result (default)</option><option value="minimal">Status only (privacy)</option><option value="summary">Short summary (opt-in)</option></select></div>
          <div><label>Delay while an active device is focused (seconds)</label><input id="inbox-pref-delay" type="number" min="0" max="3600" value="${inboxEsc(pref.delaySeconds ?? 30)}"></div>
          <div><label>Group normal updates (seconds)</label><input id="inbox-pref-group" type="number" min="0" max="120" value="${inboxEsc(pref.groupingSeconds ?? 10)}"></div>
          <div><label>Minimum task duration before notification (seconds)</label><input id="inbox-pref-min" type="number" min="0" max="86400" value="${inboxEsc(pref.minDurationSec ?? 0)}"></div>
        </div>
        <label class="inbox-check"><input type="checkbox" id="inbox-pref-sound" ${pref.sound !== false ? 'checked' : ''}> Sound on this device</label>
        <div class="modal-grid">
          <div><label>Quiet hours</label><label class="inbox-check"><input type="checkbox" id="inbox-pref-quiet" ${pref.quietHours?.enabled ? 'checked' : ''}> Enable quiet hours</label></div>
          <div><label>Quiet start / end (24h)</label><div class="btn-group"><input id="inbox-pref-quiet-start" style="width:90px" value="${inboxEsc(pref.quietHours?.start || '22:00')}"><input id="inbox-pref-quiet-end" style="width:90px" value="${inboxEsc(pref.quietHours?.end || '07:00')}"></div></div>
          <div><label>Time zone (IANA)</label><input id="inbox-pref-tz" value="${inboxEsc(pref.quietHours?.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC')}"></div>
          <div><label>Reminder after (minutes)</label><input id="inbox-pref-reminder" type="number" min="5" max="10080" value="${inboxEsc(pref.reminders?.afterMinutes ?? 120)}"></div>
        </div>
        <label class="inbox-check"><input type="checkbox" id="inbox-pref-reminders" ${pref.reminders?.enabled !== false ? 'checked' : ''}> Remind about pending tasks that are read but not done</label>
        <div class="btn-group" style="margin-top:8px"><button class="btn btn-primary btn-sm" type="button" id="inbox-save-prefs">Save notification rules</button></div>
        <p class="sub">Advanced raw preference (for automation):</p><details><summary class="sub">Raw JSON</summary><textarea id="inbox-pref-raw" rows="6">${inboxEsc(prefJson)}</textarea></details>

        <div class="section-title" style="margin-top:18px">Channels</div>
        <div class="modal-grid">
          <div><label class="inbox-check"><input type="checkbox" id="inbox-tg-enabled" ${ch.telegram?.enabled ? 'checked' : ''}> Telegram</label>
            <input id="inbox-tg-token" type="password" placeholder="${ch.telegram?.bot_token_set ? 'Token saved (leave blank to keep)' : 'Bot token'}">
            <input id="inbox-tg-chat" placeholder="Chat ID" value="${inboxEsc(ch.telegram?.chat_id || '')}">
            <div class="btn-group" style="margin-top:6px"><button class="btn btn-ghost btn-sm" type="button" id="inbox-tg-test">Test Telegram</button></div>
          </div>
          <div><label class="inbox-check"><input type="checkbox" id="inbox-ntfy-enabled" ${ch.ntfy?.enabled ? 'checked' : ''}> ntfy</label>
            <input id="inbox-ntfy-url" placeholder="https://ntfy.sh" value="${inboxEsc(ch.ntfy?.url || 'https://ntfy.sh')}">
            <input id="inbox-ntfy-topic" placeholder="Private topic" value="${inboxEsc(ch.ntfy?.topic || '')}">
            <input id="inbox-ntfy-token" type="password" placeholder="${ch.ntfy?.token_set ? 'Token saved (leave blank to keep)' : 'Access token (optional)'}">
            <div class="btn-group" style="margin-top:6px"><button class="btn btn-ghost btn-sm" type="button" id="inbox-ntfy-test">Test ntfy</button></div>
          </div>
        </div>
        <div class="btn-group" style="margin-top:8px"><button class="btn btn-primary btn-sm" type="button" id="inbox-save-channels">Save channels</button></div>
        <p class="sub" id="inbox-channels-msg"></p>

        <div class="section-title" style="margin-top:18px">Trusted devices</div>
        <p class="sub">${deviceStatus?.device ? 'This device is remembered. Its login rotates automatically and can be revoked below.' : 'This device is using the normal 30-day browser session. Sign out and sign in with “Remember this device” to enable Web Push and 365-day revocable login.'}</p>
        <div id="inbox-devices-list">${(devices.devices || []).length ? (devices.devices || []).map((d) => `<div class="shared-row"><span>${inboxEsc(d.label || d.id)} <small class="sub">· last used ${inboxEsc(inboxRel(d.last_used))}${d.revoked_at ? ' · revoked' : ''}</small></span>${d.revoked_at ? '' : `<button class="btn btn-danger btn-sm" type="button" data-device-revoke="${inboxEsc(d.id)}">Revoke</button>`}</div>`).join('') : '<p class="sub">No trusted devices yet.</p>'}</div>

        <div class="section-title" style="margin-top:18px">Server sources</div>
        <p class="sub">Enable Agent Inbox on each server. Re-pairing an old server requires the updated panel.</p>
        <div class="btn-group" style="margin:6px 0"><button class="btn btn-primary btn-sm" type="button" id="inbox-pair-all">Enable on all eligible servers</button></div>
        <div id="inbox-sources-list">${(servers.servers || []).map((s) => {
          const src = sourceMap.get(s.id);
          return `<div class="shared-row"><span><strong>${inboxEsc(s.name)}</strong> <small class="sub">${src ? `paired · seq ${src.lastSeq || 0} · ${src.paused ? 'paused' : (src.lastError || 'ok')}` : 'not paired'}</small></span><span class="btn-group">
            ${src ? `<button class="btn btn-ghost btn-sm" type="button" data-source-action="test" data-server="${inboxEsc(s.id)}">Test</button>
              <button class="btn btn-ghost btn-sm" type="button" data-source-action="pause" data-server="${inboxEsc(s.id)}">${src.paused ? 'Resume' : 'Pause'}</button>
              <button class="btn btn-ghost btn-sm" type="button" data-source-action="rotate" data-server="${inboxEsc(s.id)}">Rotate key</button>
              <button class="btn btn-ghost btn-sm" type="button" data-source-action="resync" data-server="${inboxEsc(s.id)}">Resync</button>
              <button class="btn btn-danger btn-sm" type="button" data-source-action="revoke" data-server="${inboxEsc(s.id)}">Revoke</button>` : `<button class="btn btn-primary btn-sm" type="button" data-source-action="pair" data-server="${inboxEsc(s.id)}">Pair</button>`}
          </span></div>`;
        }).join('') || '<p class="sub">No servers registered.</p>'}</div>
        ${diagHtml}`;
      const modal = settingsModal();
      modal.querySelector('#pwa-install-settings')?.addEventListener('click', () => promptPwaInstall());
      modal.querySelector('#pwa-test-push')?.addEventListener('click', () => window.enableInboxPush());
      modal.querySelector('#pwa-test-notify')?.addEventListener('click', () => window.testInboxPush());
      modal.querySelector('#inbox-save-prefs')?.addEventListener('click', saveInboxPrefs);
      modal.querySelector('#inbox-save-channels')?.addEventListener('click', saveInboxChannels);
      modal.querySelector('#inbox-tg-test')?.addEventListener('click', () => testInboxChannel('telegram'));
      modal.querySelector('#inbox-ntfy-test')?.addEventListener('click', () => testInboxChannel('ntfy'));
      modal.querySelector('#inbox-pair-all')?.addEventListener('click', pairAllInboxSources);
      modal.querySelectorAll('[data-source-action]').forEach((btn) => btn.addEventListener('click', () => sourceAction(btn.dataset.server, btn.dataset.sourceAction)));
      modal.querySelectorAll('[data-device-revoke]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          if (!confirm('Revoke this device? Its login and push notifications will stop immediately.')) return;
          const res = await api(`/api/fleet/inbox/devices/${encodeURIComponent(btn.dataset.deviceRevoke)}/revoke`, { method: 'POST', body: '{}' });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) showInboxToast('Could not revoke device', data.error || 'Request failed');
          loadInboxSettings();
        });
      });
      const modeSel = modal.querySelector('#inbox-pref-mode');
      if (modeSel) modeSel.value = pref.mode || 'smart';
      const privSel = modal.querySelector('#inbox-pref-privacy');
      if (privSel) {
        const storedPrivacy = pref.privacy || 'chat';
        privSel.value = (storedPrivacy === 'status' || storedPrivacy === 'project') ? 'chat' : storedPrivacy;
      }
      if (typeof renderPwaSettings === 'function') renderPwaSettings();
    } catch (e) {
      body.innerHTML = `<p class="err">${inboxEsc(e.message || 'Could not load settings')}</p>`;
    }
  }

  window.renderPwaSettings = function () {
    const status = document.getElementById('pwa-settings-status');
    if (status) {
      const p = window.fleetPwa || {};
      const perm = p.notificationPermission || 'unsupported';
      status.textContent = `Installed: ${p.installed ? 'yes' : 'no'} · Notification permission: ${perm}${p.installAvailable ? ' · install prompt available' : ''}. On iPhone/iPad use Share → Add to Home Screen (iOS 16.4+).`;
    }
    const push = document.getElementById('pwa-push-status');
    if (push) {
      const cfg = inboxState.caps?.push;
      push.textContent = cfg ? 'Web Push is configured on the server.' : 'Web Push is not configured on the server yet (set VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY secrets).';
    }
  };

  window.refreshInbox = refreshInbox;
  window.loadMoreInbox = loadMoreInbox;
  window.openInboxDetails = openInboxDetails;
  window.inboxAction = inboxAction;
  window.saveInboxPrefs = async function () {
    const rawEl = document.getElementById('inbox-pref-raw');
    let settings;
    try {
      settings = rawEl && rawEl.value.trim() ? JSON.parse(rawEl.value) : {};
    } catch (_) { showInboxToast('Invalid JSON', 'Raw preferences must be valid JSON.'); return; }
    settings = {
      ...settings,
      mode: document.getElementById('inbox-pref-mode').value,
      privacy: document.getElementById('inbox-pref-privacy').value,
      sound: document.getElementById('inbox-pref-sound').checked,
      delaySeconds: Number(document.getElementById('inbox-pref-delay').value || 0),
      groupingSeconds: Number(document.getElementById('inbox-pref-group').value || 0),
      minDurationSec: Number(document.getElementById('inbox-pref-min').value || 0),
      quietHours: {
        enabled: document.getElementById('inbox-pref-quiet').checked,
        start: document.getElementById('inbox-pref-quiet-start').value || '22:00',
        end: document.getElementById('inbox-pref-quiet-end').value || '07:00',
        timezone: document.getElementById('inbox-pref-tz').value || 'UTC',
      },
      reminders: {
        enabled: document.getElementById('inbox-pref-reminders').checked,
        afterMinutes: Number(document.getElementById('inbox-pref-reminder').value || 120),
      },
    };
    const res = await api('/api/fleet/inbox/preferences', {
      method: 'PUT', body: JSON.stringify({ scope: 'global', scopeId: '', channel: 'global', settings }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) { showInboxToast('Could not save', data.error || 'Failed'); return; }
    showInboxToast('Saved', 'Notification rules updated.');
  };

  window.saveInboxChannels = async function () {
    const body = {
      telegram: {
        enabled: document.getElementById('inbox-tg-enabled').checked,
        chat_id: document.getElementById('inbox-tg-chat').value.trim(),
      },
      ntfy: {
        enabled: document.getElementById('inbox-ntfy-enabled').checked,
        url: document.getElementById('inbox-ntfy-url').value.trim() || 'https://ntfy.sh',
        topic: document.getElementById('inbox-ntfy-topic').value.trim(),
      },
    };
    const token = document.getElementById('inbox-tg-token').value.trim();
    if (token) body.telegram.bot_token = token;
    const ntoken = document.getElementById('inbox-ntfy-token').value.trim();
    if (ntoken) body.ntfy.token = ntoken;
    const res = await api('/api/fleet/inbox/channels', { method: 'PUT', body: JSON.stringify(body) });
    const data = await res.json().catch(() => ({}));
    const msg = document.getElementById('inbox-channels-msg');
    if (!res.ok) { if (msg) msg.textContent = data.error || 'Could not save channels'; return; }
    if (msg) msg.textContent = 'Saved.';
    loadInboxSettings();
  };

  window.testInboxChannel = async function (channel) {
    const res = await api('/api/fleet/inbox/channels/test', { method: 'POST', body: JSON.stringify({ channel }) });
    const data = await res.json().catch(() => ({}));
    showInboxToast(data.ok ? 'Test sent' : 'Test failed', data.ok ? `${channel} accepted the test.` : (data.result?.detail || data.result?.code || data.error || 'Channel failed'));
  };

  function pushSupported() {
    return ('serviceWorker' in navigator) && ('PushManager' in window) && ('Notification' in window);
  }

  async function inboxPushConfigured() {
    if (!inboxState.caps) {
      try {
        const res = await api('/api/fleet/inbox/capabilities');
        if (!res.ok) return false;
        inboxState.caps = await res.json().catch(() => ({}));
      } catch (_) { return false; }
    }
    return Boolean(inboxState.caps?.push) && inboxState.caps?.vapid?.configured !== false;
  }

  async function sendInboxPushTest(silent = false) {
    const res = await api('/api/fleet/inbox/push/test', { method: 'POST', body: '{}' });
    const data = await res.json().catch(() => ({}));
    if (!silent) {
      showInboxToast(data.ok ? 'Test sent' : 'Test failed', data.ok ? 'Check this device notification.' : (data.result?.detail || data.result?.status || data.error || 'Push failed'));
    }
    return data;
  }

  let pushGestureRetryBound = false;
  function bindPushGestureRetry(opts) {
    if (pushGestureRetryBound) return;
    pushGestureRetryBound = true;
    const handler = () => {
      document.removeEventListener('pointerdown', handler, true);
      document.removeEventListener('keydown', handler, true);
      pushGestureRetryBound = false;
      window.autoEnableInboxPush(opts).catch(() => {});
    };
    document.addEventListener('pointerdown', handler, { capture: true });
    document.addEventListener('keydown', handler, { capture: true });
  }

  async function enablePush(opts = {}) {
    const auto = opts.auto === true;
    const force = opts.force === true;
    const welcome = opts.welcome === true;
    if (!pushSupported()) {
      if (!auto) showInboxToast('Push not supported', 'This browser does not support Web Push. Install the PWA or use Telegram/ntfy.');
      return 'unsupported';
    }
    if (Notification.permission === 'denied') {
      if (!auto) showInboxToast('Notifications blocked', 'Allow notifications for this site in browser settings, then try again.');
      return 'denied';
    }
    if (Notification.permission !== 'granted') {
      if (auto && navigator.userActivation && !navigator.userActivation.isActive) return 'gesture_required';
      let permission = 'default';
      try { permission = await Notification.requestPermission(); } catch (_) {}
      if (permission !== 'granted') {
        if (!auto) showInboxToast('Permission not granted', 'Push was not enabled.');
        return permission === 'default' ? 'gesture_required' : 'denied';
      }
    }
    try {
      const registration = await navigator.serviceWorker.ready;
      let subscription = await registration.pushManager.getSubscription();
      let created = false;
      if (!subscription) {
        const keyRes = await api('/api/fleet/inbox/push/vapid-public-key');
        const keyData = await keyRes.json().catch(() => ({}));
        if (!keyRes.ok) {
          if (!auto) showInboxToast('Push unavailable', keyData.error || 'Server has no VAPID key.');
          return 'unavailable';
        }
        subscription = await registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(keyData.publicKey),
        });
        created = true;
      }
      const endpoint = subscription.endpoint;
      let stored = '';
      try { stored = localStorage.getItem('fleet-push-endpoint') || ''; } catch (_) {}
      if (!force && stored === endpoint) return 'already';
      const res = await api('/api/fleet/inbox/push/subscribe', {
        method: 'POST', body: JSON.stringify({ subscription: subscription.toJSON() }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (data.code === 'device_required') {
          if (!auto) showInboxToast('Remember this device first', 'Sign out, then sign in again with “Remember this device” checked. This creates a revocable long-lived device login required for Push.');
          return 'device_required';
        }
        if (!auto) showInboxToast('Push failed', data.error || 'Could not register subscription');
        return 'failed';
      }
      try { localStorage.setItem('fleet-push-endpoint', endpoint); } catch (_) {}
      showInboxToast('Push enabled', 'Push notifications are enabled. You can now receive Agent Inbox notifications on this device.');
      if (welcome || created) {
        try { await sendInboxPushTest(true); } catch (_) {}
      }
      return 'enabled';
    } catch (e) {
      if (!auto) showInboxToast('Push failed', e.message || 'Could not subscribe');
      return 'failed';
    }
  }

  window.enableInboxPush = function () { return enablePush({ force: true }); };
  window.testInboxPush = function () { return sendInboxPushTest(false); };

  window.autoEnableInboxPush = async function (opts = {}) {
    if (!pushSupported()) return 'unsupported';
    if (Notification.permission === 'denied') return 'denied';
    if (!(await inboxPushConfigured())) return 'unavailable';
    const result = await enablePush({ auto: true, force: Boolean(opts.force), welcome: Boolean(opts.welcome) });
    if (result === 'gesture_required') {
      bindPushGestureRetry({ force: Boolean(opts.force), welcome: Boolean(opts.welcome) });
    } else if (result === 'device_required' && opts.force) {
      showInboxToast('Push needs remembered device', 'Sign out and sign in again with “Remember this device” checked, then allow notifications.');
    }
    return result;
  };

  function tmpUuid() { return inboxUuid(); }
  async function sourceAction(serverId, action) {
    if (action === 'test') {
      const res = await api(`/api/fleet/inbox/sources/${encodeURIComponent(serverId)}/test`, { method: 'POST', body: '{}' });
      const data = await res.json().catch(() => ({}));
      showInboxToast(data.ok ? 'Source connected' : 'Source test failed', data.ok ? 'Panel is paired and reachable.' : (data.code || data.error || 'Check panel update/log in.'));
      return;
    }
    if (action === 'revoke' && !confirm('Revoke Agent Inbox for this server? Existing history stays; new events and opens stop until paired again.')) return;
    if (action === 'resync' && !confirm('Resync this source? Its local sequence resets and current state is re-sent; history and read/done state are preserved.')) return;
    if (action === 'pause') {
      // Determine target from current list; toggle via pause action.
      const res = await api(`/api/fleet/inbox/sources/${encodeURIComponent(serverId)}/pause`, { method: 'POST', body: '{}' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) showInboxToast('Failed', data.error || 'Could not pause source');
    } else {
      const res = await api(`/api/fleet/inbox/sources/${encodeURIComponent(serverId)}/${action}`, { method: 'POST', body: '{}' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) showInboxToast('Pairing failed', data.code === 'upgrade_required' ? 'This panel is older than Agent Inbox. Update it first.' : (data.error || 'Could not complete'));
      else showInboxToast('Source updated', action === 'pair' ? 'Agent Inbox enabled on this server.' : 'Done.');
    }
    loadInboxSettings();
  }
  window.sourceAction = sourceAction;

  window.pairAllInboxSources = async function () {
    const servers = inboxState.servers || [];
    if (!servers.length) return;
    showInboxToast('Pairing', `Enabling Agent Inbox on ${servers.length} server(s)…`);
    for (const s of servers) {
      try {
        const res = await api('/api/fleet/inbox/sources', {});
        if (!res.ok) break;
        const list = await res.json();
        if ((list.sources || []).some((x) => x.serverId === s.id && x.enabled)) continue;
        const pair = await api(`/api/fleet/inbox/sources/${encodeURIComponent(s.id)}/pair`, { method: 'POST', body: '{}' });
        if (!pair.ok) await pair.json().catch(() => ({}));
      } catch (_) {}
    }
    showInboxToast('Pairing complete', 'Check server source statuses.');
    loadInboxSettings();
  };

  function openSessionSettings(id) {
    // Session-level preferences are stored by server/provider/session scope.
    const item = inboxState.items.find((i) => i.id === id);
    if (!item) return;
    const wrap = document.createElement('div');
    wrap.id = 'inbox-session-settings';
    wrap.className = 'modal-overlay';
    wrap.innerHTML = `<div class="modal" style="max-width:520px">
      <div class="modal-header"><h2>Session notification settings</h2><button class="modal-close-x" aria-label="Close">×</button></div>
      <p class="sub">${inboxEsc(item.title || item.sessionId)} · ${inboxEsc(item.serverId)}</p>
      <label class="inbox-check"><input type="checkbox" id="inbox-session-mute" ${item.muted ? 'checked' : ''}> Mute notifications for this session</label>
      <label class="inbox-check"><input type="checkbox" id="inbox-session-sound" checked> Play sound for this session</label>
      <div class="modal-actions"><button class="btn btn-ghost btn-sm" type="button" data-session-cancel>Cancel</button><button class="btn btn-primary btn-sm" type="button" data-session-save>Save</button></div>
    </div>`;
    document.body.appendChild(wrap);
    const scopeId = `${item.serverId}:${item.provider}:${item.sessionId}`;
    const soundEl = wrap.querySelector('#inbox-session-sound');
    api(`/api/fleet/inbox/preferences?scope=session&scopeId=${encodeURIComponent(scopeId)}`)
      .then((r) => r.ok ? r.json() : {})
      .then((data) => {
        const pref = (data.preferences || []).find((p) => p.scope === 'session' && p.scopeId === scopeId)?.settings || {};
        if (typeof pref.sound === 'boolean') soundEl.checked = pref.sound;
      })
      .catch(() => {});
    const close = () => wrap.remove();
    wrap.querySelector('.modal-close-x').addEventListener('click', close);
    wrap.querySelector('[data-session-cancel]').addEventListener('click', close);
    wrap.addEventListener('click', (e) => { if (e.target === wrap) close(); });
    wrap.querySelector('[data-session-save]').addEventListener('click', async () => {
      const mute = wrap.querySelector('#inbox-session-mute').checked;
      const sound = soundEl.checked;
      const res = await api('/api/fleet/inbox/preferences', {
        method: 'PUT', body: JSON.stringify({ scope: 'session', scopeId, channel: 'global', settings: { sound, events: {} } }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        showInboxToast('Could not save session settings', data.error || 'Request failed');
        return;
      }
      close();
      if (mute !== Boolean(item.muted)) await inboxAction(id, mute ? 'mute' : 'unmute');
      else await refreshInbox();
    });
  }
  window.openSessionSettings = openSessionSettings;

  window.testInboxStorage = async function () { /* reserved for diagnostics */ };
})();
