    const SHARED_COMPONENT_LABELS = {
      opencode_secrets: 'Panel OpenCode API keys + default model',
      opencode_json: 'OpenCode config (opencode.json)',
      model_store: 'Model favorites / model store',
    };
    const SHARED_SECRET_FIELDS = {
      anthropic_api_key: 'Anthropic API key',
      openai_api_key: 'OpenAI API key',
      opencode_go_key: 'OpenCode Go key',
      default_model: 'Default model',
      remote_enabled: 'Remote enabled',
      remote_public_url: 'Remote URL',
    };
    const SHARED_ERROR_TEXT = {
      paused: 'Paused — resume target',
      offline: 'Offline — check connection',
      auth_required: 'Sign in required — reconnect this server',
      insufficient_role: 'Insufficient role — use a panel admin account',
      unsupported: 'Unsupported — update the panel',
      disabled: 'Disabled — check panel status',
      maintenance: 'Maintenance — retry shortly',
      unavailable: 'Unavailable — retry later',
      throttled: 'Rate limited — retry shortly',
      timeout: 'Timed out — retry check',
      invalid_response: 'Invalid response — check panel version',
      unsupported_version: 'Unsupported version — update the panel',
      integration_disabled: 'OpenCode integration disabled — enable it in panel settings',
      unknown_outcome: 'Unknown outcome — verify before retry',
      failed: 'Check destination',
      partial: 'Partially applied',
      pending: 'Pending…',
      ok: 'Ready',
    };

    function sharedErr(msg, ok) {
      const el = document.getElementById('shared-err');
      el.textContent = msg || '';
      el.style.color = ok ? 'var(--green)' : 'var(--red)';
    }

    function sharedAttr(value) {
      return String(value ?? '').replace(/[&<>"']/g, ch => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
      })[ch]);
    }

    function sharedCredentialLabel(c) {
      const type = c.type === 'oauth'
        ? `OAuth${c.methodID ? ' · ' + c.methodID : ''}`
        : c.type === 'key' ? 'API key' : (c.type || 'credential');
      return `${esc(c.integrationID)} — ${esc(c.label || 'default')} <span class="sub">(${esc(type)}${c.active ? ', active' : ''})</span>`;
    }

    function renderSharedItems(containerId, summary, prefix) {
      const el = document.getElementById(containerId);
      if (!el) return;
      if (!summary) {
        el.innerHTML = '<span class="sub">Source metadata unavailable. Refresh the source.</span>';
        syncSharedMaster();
        return;
      }
      const parts = [];
      const comps = Array.isArray(summary.components) ? summary.components : [];
      if (comps.includes('opencode_secrets')) {
        const fields = (summary.secrets_fields || []).map(f => SHARED_SECRET_FIELDS[f] || f).join(', ');
        parts.push(`<label class="shared-server-row"><input type="checkbox" class="${prefix}-item" data-component="opencode_secrets" data-mode="merge" checked style="width:auto"> ${esc(SHARED_COMPONENT_LABELS.opencode_secrets)} <span class="badge">Merge</span>${fields ? ` <span class="sub">(${esc(fields)})</span>` : ''}</label>`);
      }
      if (comps.includes('opencode_json')) {
        parts.push(`<label class="shared-server-row"><input type="checkbox" class="${prefix}-item" data-component="opencode_json" data-mode="replace" checked style="width:auto"> ${esc(SHARED_COMPONENT_LABELS.opencode_json)} <span class="badge pause">Replace</span></label>`);
      }
      if (comps.includes('model_store')) {
        parts.push(`<label class="shared-server-row"><input type="checkbox" class="${prefix}-item" data-component="model_store" data-mode="replace" checked style="width:auto"> ${esc(SHARED_COMPONENT_LABELS.model_store)} <span class="badge pause">Replace</span></label>`);
      }
      const creds = Array.isArray(summary.credentials) ? summary.credentials : [];
      for (const c of creds) {
        if (!c || !c.id) continue;
        parts.push(`<label class="shared-server-row"><input type="checkbox" class="${prefix}-cred" data-credential-id="${sharedAttr(c.id)}" data-mode="merge" checked style="width:auto"> ${sharedCredentialLabel(c)} <span class="badge">Merge</span></label>`);
      }
      el.innerHTML = parts.length ? parts.join('') : '<span class="sub">No OpenCode settings or credentials available from this source.</span>';
      syncSharedMaster();
    }

    function syncSharedMaster() {
      const master = field('shared-source-master');
      const items = Array.from(document.querySelectorAll('#shared-source-items input[type="checkbox"]'));
      const checked = items.filter(i => i.checked).length;
      const all = items.length;
      if (master) {
        master.disabled = all === 0;
        master.checked = all > 0 && checked === all;
        master.indeterminate = checked > 0 && checked < all;
      }
      const count = field('shared-source-count');
      if (count) count.textContent = `${checked} of ${all} selected`;
    }

    function sharedToggleAllItems(on) {
      document.querySelectorAll('#shared-source-items input[type="checkbox"]').forEach(input => { input.checked = Boolean(on); });
      reviewCopy();
    }
    window.sharedToggleAllItems = sharedToggleAllItems;
    function collectSharedSelection(containerId, prefix) {
      const el = document.getElementById(containerId);
      if (!el || !el.querySelector('input[type="checkbox"]')) return undefined;
      const components = [];
      const credentialIds = [];
      el.querySelectorAll(`input.${prefix}-item:checked`).forEach(i => {
        if (i.dataset.component) components.push(i.dataset.component);
      });
      el.querySelectorAll(`input.${prefix}-cred:checked`).forEach(i => {
        if (i.dataset.credentialId) credentialIds.push(i.dataset.credentialId);
      });
      if (credentialIds.length) components.push('opencode_credentials');
      return { components, credential_ids: credentialIds };
    }

    const field = id => document.getElementById(id);
    let previewRequest, copying = false, lastTransfer = null;
    const copyState = {
      previewSeq: 0,
      previewReady: false,
      preflightSeq: 0,
      preflightAbort: null,
      checks: new Map(),
      results: new Map(),
      copyServers: [],
    };

    function copyRequestId() {
      if (globalThis.crypto?.randomUUID) return crypto.randomUUID().replaceAll('-', '');
      const bytes = new Uint8Array(16);
      if (globalThis.crypto?.getRandomValues) crypto.getRandomValues(bytes);
      else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
      return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
    }

    function copyErrorText(code, status) {
      const text = SHARED_ERROR_TEXT[code] || 'Check destination';
      return status ? `${text} (HTTP ${status})` : text;
    }

    function copyServer(id) {
      return (lastSnapshot?.servers || []).find(s => s.id === id) || null;
    }

    function copyServerName(id) {
      const server = copyServer(id);
      return server?.name || id;
    }

    function copyTargetRow(id) {
      return Array.from(document.querySelectorAll('#shared-target-servers .shared-target-row'))
        .find(row => row.dataset.serverId === id) || null;
    }

    function targetStatusHtml(id) {
      const result = copyState.results.get(id);
      const check = copyState.checks.get(id);
      const server = copyServer(id);
      if (result?.state === 'pending') return '<span class="badge run">Pending…</span>';
      if (check?.state === 'pending') return '<span class="badge run">Checking…</span>';
      const actions = (state, item) => {
        const buttons = [];
        if (item && typeof item === 'object') {
          if (item.code === 'auth_required') {
            buttons.push(`<button type="button" class="btn btn-ghost btn-sm" data-shared-action="reauth" data-id="${sharedAttr(id)}">Reconnect</button>`);
          }
          if (['integration_disabled', 'disabled', 'insufficient_role'].includes(item.code) && server?.url) {
            buttons.push(`<a class="btn btn-ghost btn-sm" href="${sharedAttr(server.url.replace(/\/$/, '') + '/#settings/integrations')}" target="_blank" rel="noopener">Open settings</a>`);
          }
          if (state === 'error' || state === 'failed' || state === 'partial' || state === 'unknown') {
            buttons.push(`<button type="button" class="btn btn-ghost btn-sm" data-shared-action="check" data-id="${sharedAttr(id)}">${state === 'unknown' ? 'Verify' : 'Check again'}</button>`);
          }
        }
        return buttons.join(' ');
      };
      if (check?.state === 'error') {
        return `<span class="shared-target-error">${esc(copyErrorText(check.code, check.status))}</span> <span class="shared-target-actions">${actions('error', check)}</span>`;
      }
      if (check?.state === 'ok' && result?.state === 'unknown') {
        return '<span class="badge ok">Ready</span> <span class="sub">verified — select to retry</span>';
      }
      if (result) {
        const state = result.state;
        if (state === 'applied') return '<span class="badge ok">Applied</span>';
        if (state === 'partial') {
          const extra = Array.isArray(result.applied) && result.applied.length ? ` (${esc(result.applied.join(', '))} applied)` : '';
          return `<span class="badge pause">Partial</span> <span class="shared-target-error">${esc(copyErrorText('partial', result.status))}${extra}</span> <span class="shared-target-actions">${actions(state, result)}</span>`;
        }
        if (state === 'unknown') {
          return `<span class="badge bad">Unknown</span> <span class="shared-target-error">${esc(copyErrorText('unknown_outcome', result.status))}</span> <span class="shared-target-actions">${actions(state, result)}</span>`;
        }
        if (state === 'failed') {
          const extra = Array.isArray(result.applied) && result.applied.length ? ` (${esc(result.applied.join(', '))} applied)` : '';
          return `<span class="badge bad">Failed</span> <span class="shared-target-error">${esc(copyErrorText(result.code || 'failed', result.status))}${extra}</span> <span class="shared-target-actions">${actions(state, result)}</span>`;
        }
      }
      if (check?.state === 'ok') {
        return `<span class="badge ok">Ready</span>${check.version ? ` <span class="sub">v${esc(check.version)}</span>` : ''}`;
      }
      if (server) {
        const reason = server.paused ? 'Paused'
          : server.features?.opencode_enabled === false ? 'Enable OpenCode'
            : server.auth_required ? 'Sign in required'
              : !server.online ? 'Offline' : '';
        if (reason) {
          const buttons = [];
          if (server.auth_required) {
            buttons.push(`<button type="button" class="btn btn-ghost btn-sm" data-shared-action="reauth" data-id="${sharedAttr(id)}">Reconnect</button>`);
          }
          if (server.features?.opencode_enabled === false && server.url) {
            buttons.push(`<a class="btn btn-ghost btn-sm" href="${sharedAttr(server.url.replace(/\/$/, '') + '/#settings/integrations')}" target="_blank" rel="noopener">Open settings</a>`);
          }
          return `<span class="sub">${esc(reason)}</span>${buttons.length ? ` <span class="shared-target-actions">${buttons.join(' ')}</span>` : ''}`;
        }
      }
      return '<span class="sub">Not checked</span>';
    }

    function renderTargetStatus(id) {
      const row = copyTargetRow(id);
      const el = row?.querySelector('[data-target-status]');
      if (el) el.innerHTML = targetStatusHtml(id);
    }

    function renderSharedTargets(containerId, sourceId, preserveSelection = false) {
      const container = field(containerId);
      if (!container) return;
      const previous = new Map();
      if (preserveSelection) {
        container.querySelectorAll('input[type="checkbox"]').forEach(input => previous.set(input.value, input.checked));
      }
      const servers = (lastSnapshot?.servers || []).filter(s => s.id !== sourceId);
      container.replaceChildren();
      for (const s of servers) {
        const reason = s.paused ? 'Paused'
          : containerId === 'shared-target-servers' && s.features?.opencode_enabled === false ? 'Enable OpenCode'
            : s.auth_required ? 'Sign in required'
              : !s.online ? 'Offline' : '';
        const row = document.createElement('div');
        row.className = 'shared-target-row';
        row.dataset.serverId = s.id;
        row.dataset.search = `${s.name || ''} ${s.id || ''}`.toLowerCase();
        const label = document.createElement('label');
        label.className = 'shared-server-row';
        const input = document.createElement('input');
        input.type = 'checkbox';
        input.value = s.id;
        input.style.width = 'auto';
        input.disabled = Boolean(reason);
        if (preserveSelection && previous.get(s.id)) input.checked = true;
        label.append(input, document.createTextNode(` ${s.name || s.id}${reason ? ` · ${reason}` : ''}`));
        const status = document.createElement('div');
        status.className = 'shared-target-status';
        status.dataset.targetStatus = s.id;
        row.append(label, status);
        container.append(row);
      }
      for (const s of servers) renderTargetStatus(s.id);
      reviewCopy();
    }

    const targets = () => Array.from(document.querySelectorAll('#shared-target-servers input[type="checkbox"]'));
    const selectedTargetIds = () => targets().filter(t => t.checked).map(t => t.value);

    function sharedCheckTarget(id) {
      const source = field('shared-source-server').value;
      if (!source) return;
      const ids = Array.from(new Set([...selectedTargetIds(), id]));
      validateTargets(source, ids);
    }

    async function validateTargets(source, ids) {
      if (copyState.preflightAbort) copyState.preflightAbort.abort();
      const seq = ++copyState.preflightSeq;
      if (!source || !ids.length) {
        copyState.preflightAbort = null;
        for (const [id, check] of copyState.checks) {
          if (check.state === 'pending' && !ids.includes(id)) copyState.checks.delete(id);
          renderTargetStatus(id);
        }
        reviewCopy();
        return;
      }
      for (const [id, check] of copyState.checks) {
        if (check.state === 'pending' && !ids.includes(id)) {
          copyState.checks.delete(id);
          renderTargetStatus(id);
        }
      }
      const controller = new AbortController();
      copyState.preflightAbort = controller;
      ids.forEach(id => {
        copyState.checks.set(id, { state: 'pending' });
        renderTargetStatus(id);
      });
      reviewCopy();
      try {
        const res = await api('/api/fleet/settings/preflight', {
          method: 'POST',
          signal: controller.signal,
          body: JSON.stringify({ source, servers: ids }),
        });
        const data = await res.json().catch(() => null);
        if (controller.signal.aborted || seq !== copyState.preflightSeq) return;
        if (!res.ok || !data || !Array.isArray(data.results)) {
          const message = data?.error || `Could not check destinations (HTTP ${res.status})`;
          for (const id of ids) copyState.checks.set(id, { state: 'error', ok: false, code: 'unavailable', status: res.status, retryable: true });
          sharedErr(message);
          return;
        }
        const byId = new Map(data.results.filter(r => r && typeof r.id === 'string').map(r => [r.id, r]));
        for (const id of ids) {
          const result = byId.get(id);
          if (!result) copyState.checks.set(id, { state: 'error', ok: false, code: 'invalid_response', retryable: false });
          else copyState.checks.set(id, { ...result, state: result.ok ? 'ok' : 'error' });
        }
      } catch (e) {
        if (controller.signal.aborted || e?.name === 'AbortError' || seq !== copyState.preflightSeq) return;
        for (const id of ids) copyState.checks.set(id, { state: 'error', ok: false, code: 'offline', retryable: true });
        sharedErr(e?.message || 'Could not check destinations');
      } finally {
        if (seq === copyState.preflightSeq) {
          copyState.preflightAbort = null;
          ids.forEach(renderTargetStatus);
          reviewCopy();
        }
      }
    }

    function sharedTargetSelectionChanged() {
      const source = field('shared-source-server').value;
      const ids = selectedTargetIds();
      validateTargets(source, ids);
      reviewCopy();
    }

    function selectTargets(on) {
      targets().forEach(t => {
        if (on) {
          const row = t.closest('.shared-target-row');
          if (!t.disabled && row && !row.hidden) t.checked = true;
        } else {
          t.checked = false;
        }
      });
      if (on) {
        sharedTargetSelectionChanged();
      } else {
        if (copyState.preflightAbort) copyState.preflightAbort.abort();
        copyState.preflightSeq += 1;
        copyState.preflightAbort = null;
        for (const [id, check] of copyState.checks) {
          if (check.state === 'pending') {
            copyState.checks.delete(id);
            renderTargetStatus(id);
          }
        }
        reviewCopy();
      }
    }

    function resultLabel(result) {
      if (!result) return 'Pending…';
      if (result.state === 'pending') return 'Pending…';
      if (result.state === 'applied') return 'Applied';
      if (result.state === 'partial') {
        const extra = Array.isArray(result.applied) && result.applied.length ? ` (${result.applied.join(', ')} applied)` : '';
        return `Partial${extra}`;
      }
      if (result.state === 'unknown') return 'Unknown outcome — verify before retry';
      return `Failed — ${result.error || copyErrorText(result.code || 'failed', result.status)}`;
    }

    function renderCopyProgress(ids) {
      const out = field('copy-results');
      const total = ids.length;
      const completed = ids.filter(id => copyState.results.get(id)?.state && copyState.results.get(id).state !== 'pending').length;
      const applied = ids.filter(id => copyState.results.get(id)?.state === 'applied').length;
      if (completed === 0) {
        const div = document.createElement('div');
        div.className = 'copy-progress';
        div.setAttribute('role', 'status');
        div.innerHTML = `<span class="copy-spinner" aria-hidden="true"></span> Copying… <span class="sub">0 of ${total} completed</span>`;
        out.replaceChildren(div);
        return;
      }
      const head = document.createElement('div');
      head.className = 'copy-progress';
      head.textContent = `Completed ${completed} of ${total}${applied ? ` · ${applied} applied` : ''}`;
      out.replaceChildren(head);
      for (const id of ids) {
        const result = copyState.results.get(id);
        if (!result) continue;
        const row = document.createElement('p');
        row.dataset.copyResult = id;
        row.textContent = `${result.server || copyServerName(id)} · ${resultLabel(result)}`;
        out.append(row);
      }
    }

    function resultState(result) {
      if (!result) return 'unknown';
      if (result.state) return result.state;
      if (result.ok) return 'applied';
      if (result.code === 'partial' || result.status === 207 || result.error === 'Partially applied') return 'partial';
      if (result.code === 'unknown_outcome' || (typeof result.error === 'string' && result.error.startsWith('Unknown'))) return 'unknown';
      return 'failed';
    }

    function clearCopyState() {
      if (copyState.preflightAbort) copyState.preflightAbort.abort();
      copyState.preflightSeq += 1;
      copyState.preflightAbort = null;
      copyState.checks.clear();
      copyState.results.clear();
      copyState.copyServers = [];
      copyState.previewReady = false;
      lastTransfer = null;
    }

    function reviewCopy() {
      const sourceInput = field('shared-source-server');
      const searchEl = field('copy-search');
      if (!sourceInput || !searchEl) return;
      const search = searchEl.value.toLowerCase();
      document.querySelectorAll('#shared-target-servers .shared-target-row').forEach(row => {
        row.hidden = Boolean(search) && !(row.dataset.search || '').includes(search);
      });
      const selected = selectedTargetIds();
      const names = selected.map(id => copyServerName(id));
      const count = document.querySelectorAll('#shared-source-items input:checked').length;
      const selectedInputs = Array.from(document.querySelectorAll('#shared-source-items input:checked'));
      const totalItems = document.querySelectorAll('#shared-source-items input[type="checkbox"]').length;
      const hasReplace = selectedInputs.some(i => i.dataset.mode === 'replace' || i.dataset.component === 'opencode_json' || i.dataset.component === 'model_store');
      const risk = selectedInputs.length ? (hasReplace ? 'Replace risk: config/model files are overwritten' : 'Merge only: keys and accounts are merged') : '';
      const pending = selected.some(id => copyState.checks.get(id)?.state === 'pending');
      const invalid = selected.some(id => copyState.checks.get(id)?.state !== 'ok');
      const ready = Boolean(sourceInput.value) && copyState.previewReady;
      syncSharedMaster();
      let summary = `${count} of ${totalItems} item${totalItems === 1 ? '' : 's'} · Restart ${field('shared-copy-restart').checked ? 'on' : 'off'}`;
      if (risk) summary += ` · ${risk}`;
      if (selected.length) summary += ` · To: ${names.join(', ')}`;
      if (selected.length && pending) summary += ' · Checking destinations…';
      else if (selected.length && invalid) summary += ' · Resolve destination checks first';
      else if (!selected.length) summary += ' · Select at least one destination';
      field('copy-review').textContent = summary;
      field('copy-go').textContent = `Copy to ${selected.length} server${selected.length === 1 ? '' : 's'}`;
      field('copy-go').disabled = copying || !ready || !selected.length || !count || pending || invalid;
    }

    function openSharedModal(source = '') {
      if (previewRequest) previewRequest.abort();
      clearCopyState();
      const eligible = (lastSnapshot?.servers || []).filter(s => s.online && !s.paused && s.features?.opencode_enabled !== false);
      field('shared-source-server').innerHTML = '<option value="">Choose a server</option>' + eligible.map(s => `<option value="${sharedAttr(s.id)}">${esc(s.name)}</option>`).join('');
      field('shared-source-server').value = source || (eligible.length === 1 ? eligible[0].id : '');
      field('shared-copy-restart').checked = false;
      field('copy-search').value = '';
      field('copy-results').textContent = '';
      field('shared-source-items').textContent = 'Choose a source first';
      syncSharedMaster();
      sharedErr('');
      field('shared-modal').classList.remove('hidden');
      sharedLoadSource();
    }

    function closeSharedModal() {
      if (copying) return;
      if (previewRequest) previewRequest.abort();
      copyState.previewSeq += 1;
      if (copyState.preflightAbort) copyState.preflightAbort.abort();
      copyState.preflightSeq += 1;
      field('shared-modal').classList.add('hidden');
    }

    async function sharedLoadSource() {
      if (previewRequest) previewRequest.abort();
      clearCopyState();
      copyState.previewSeq += 1;
      const seq = copyState.previewSeq;
      const controller = new AbortController();
      previewRequest = controller;
      const source = field('shared-source-server').value;
      sharedErr('');
      field('copy-search').value = '';
      field('copy-results').textContent = '';
      field('shared-copy-restart').checked = false;
      field('shared-source-items').textContent = source ? 'Loading…' : 'Choose a source first';
      syncSharedMaster();
      renderSharedTargets('shared-target-servers', source, false);
      reviewCopy();
      if (!source) return;
      try {
        const r = await api('/api/fleet/settings/preview?server=' + encodeURIComponent(source), { signal: controller.signal });
        const data = await r.json().catch(() => null);
        if (controller.signal.aborted || seq !== copyState.previewSeq) return;
        if (!r.ok || !data?.summary) throw Error(data?.error || 'Check source');
        copyState.previewReady = true;
        renderSharedItems('shared-source-items', data.summary, 'copy');
        sharedErr(data.warning || '');
      } catch (e) {
        if (controller.signal.aborted || seq !== copyState.previewSeq) return;
        copyState.previewReady = false;
        field('shared-source-items').innerHTML = '<button class="btn" type="button" onclick="sharedLoadSource()">Source unavailable · Retry</button>';
      } finally {
        if (seq === copyState.previewSeq) {
          previewRequest = null;
          reviewCopy();
        }
      }
    }

    async function sharedCopy() {
      if (copying) return;
      const server = field('shared-source-server').value;
      const servers = selectedTargetIds();
      const items = collectSharedSelection('shared-source-items', 'copy');
      if (!server || !servers.length || !items?.components.length) return;
      if (servers.some(id => copyState.checks.get(id)?.state !== 'ok')) {
        sharedErr('Check all selected destinations before copying.');
        return;
      }
      copying = true;
      field('copy-form').disabled = true;
      copyState.copyServers = servers.slice();
      copyState.results.clear();
      servers.forEach(id => {
        copyState.results.set(id, { state: 'pending', server: copyServerName(id) });
        renderTargetStatus(id);
      });
      renderCopyProgress(servers);
      reviewCopy();
      sharedErr('');
      const restart = field('shared-copy-restart').checked;
      const signature = JSON.stringify({ server, items, restart });
      const reuse = lastTransfer && lastTransfer.signature === signature && servers.every(id => lastTransfer.attempted.has(id));
      const requestId = reuse ? lastTransfer.id : copyRequestId();
      try {
        const res = await api('/api/fleet/settings/transfer', { method: 'POST', body: JSON.stringify({ server, servers, items, request_id: requestId, restart_serve: restart }) });
        const data = await res.json().catch(() => null);
        if (res.status === 202 && data?.id) {
          lastTransfer = null;
          setRolloutId(data.id);
          targets().forEach(t => { t.checked = false; });
          field('shared-modal').classList.add('hidden');
          watchRollout(data.id);
          return;
        }
        if (!res.ok || !data || !Array.isArray(data.results)) {
          if (res.status >= 500) throw new Error(data?.error || `Copy failed (HTTP ${res.status})`);
          const message = data?.error || `Copy failed (HTTP ${res.status})`;
          for (const id of servers) {
            copyState.results.set(id, { state: 'failed', code: 'failed', status: res.status, server: copyServerName(id), error: message });
            renderTargetStatus(id);
          }
          renderCopyProgress(servers);
          sharedErr(message);
          return;
        }
        const resultById = new Map(data.results.filter(r => r && typeof r.id === 'string').map(r => [r.id, r]));
        for (const id of servers) {
          const raw = resultById.get(id);
          if (!raw) {
            copyState.results.set(id, { id, server: copyServerName(id), state: 'unknown', code: 'unknown_outcome' });
            copyState.checks.delete(id);
            continue;
          }
          const state = resultState(raw);
          copyState.results.set(id, { ...raw, server: raw.server || copyServerName(id), state });
          if (state === 'unknown') copyState.checks.delete(id);
        }
        for (const id of servers) {
          if (copyState.results.get(id)?.state === 'unknown') copyState.checks.delete(id);
        }
        targets().forEach(t => {
          if (!servers.includes(t.value)) return;
          const result = copyState.results.get(t.value);
          t.checked = result?.state === 'failed' || result?.state === 'partial';
        });
        if (data.ok) {
          lastTransfer = null;
        } else {
          const attempted = new Set(reuse && lastTransfer ? lastTransfer.attempted : []);
          servers.forEach(id => attempted.add(id));
          lastTransfer = { id: requestId, signature, attempted };
        }
        for (const id of servers) renderTargetStatus(id);
        renderCopyProgress(servers);
        if (!data.ok) sharedErr('Review failures. Only confirmed failures remain selected for retry; verify unknown outcomes first.');
      } catch (e) {
        const attempted = new Set(reuse && lastTransfer ? lastTransfer.attempted : []);
        servers.forEach(id => attempted.add(id));
        lastTransfer = { id: requestId, signature, attempted };
        for (const id of servers) {
          copyState.results.set(id, { id, server: copyServerName(id), state: 'unknown', code: 'unknown_outcome', error: e?.message || '' });
          copyState.checks.delete(id);
        }
        targets().forEach(t => { if (servers.includes(t.value)) t.checked = false; });
        for (const id of servers) renderTargetStatus(id);
        renderCopyProgress(servers);
        sharedErr(e?.message || 'Unknown outcome — verify destinations before retry');
      } finally {
        copying = false;
        field('copy-form').disabled = false;
        reviewCopy();
      }
    }

    function sharedReauthComplete(id) {
      if (field('shared-modal')?.classList.contains('hidden')) return;
      if (lastSnapshot) renderSharedTargets('shared-target-servers', field('shared-source-server').value, true);
      const ids = selectedTargetIds();
      if (ids.includes(id)) validateTargets(field('shared-source-server').value, ids);
      else sharedCheckTarget(id);
    }

    function sharedMetadataChanged() {
      if (field('shared-modal')?.classList.contains('hidden')) return;
      if (copying) return;
      renderSharedTargets('shared-target-servers', field('shared-source-server').value, true);
    }

    function initCopyUi() {
      const targetBox = document.getElementById('shared-target-servers');
      if (targetBox) {
        targetBox.addEventListener('click', event => {
          const button = event.target.closest('[data-shared-action]');
          if (!button) return;
          const id = button.dataset.id;
          if (!id) return;
          if (button.dataset.sharedAction === 'reauth') {
            event.preventDefault();
            openReauthModal(id);
          } else if (button.dataset.sharedAction === 'check') {
            event.preventDefault();
            sharedCheckTarget(id);
          }
        });
        targetBox.addEventListener('change', event => {
          if (event.target.matches('input[type="checkbox"]')) sharedTargetSelectionChanged();
        });
      }
    }
    initCopyUi();
