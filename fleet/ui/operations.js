    let jobTimer = null;
    let jobSeq = 0;
    let jobRendering = null;
    let rolloutState = { readiness: null, loading: false };

    function rolloutRequestId() {
      if (crypto.randomUUID) return crypto.randomUUID().replaceAll('-', '');
      return Array.from(crypto.getRandomValues(new Uint8Array(16))).map(b => b.toString(16).padStart(2, '0')).join('');
    }
    function jobServerName(id) {
      return lastSnapshot?.servers?.find(s => s.id === id)?.name || id;
    }
    function safeText(value, max = 120) {
      return String(value == null ? '' : value).replace(/[\u0000-\u001f]/g, ' ').slice(0, max);
    }

    async function jobHistory() {
      const out = document.getElementById('panel-update-results');
      out.classList.remove('hidden');
      out.textContent = 'Loading…';
      try {
        const r = await api('/api/fleet/jobs');
        const data = await r.json();
        const results = data.results || [];
        out.textContent = results.length ? 'Operation history' : 'No jobs available';
        for (const job of results) {
          const b = document.createElement('button');
          b.className = 'btn btn-ghost btn-sm';
          b.textContent = `${new Date(job.created_at).toLocaleString()} · ${job.kind} · ${job.stage}`;
          b.onclick = () => watchRollout(job.id);
          out.append(b);
        }
      } catch (e) {
        out.textContent = 'Could not load operation history.';
      }
    }

    function renderJob(job, output, seq) {
      const results = Array.isArray(job.results) ? job.results : [];
      const activeStages = new Set(['queued','running','requested','verifying']);
      const successStages = new Set(['verified','applied','already_current']);
      const failedStages = new Set(['failed','rolled_back','unknown','skipped','partial','review_required']);
      const terminal = results.filter(t => !activeStages.has(t.stage)).length;
      const successes = results.filter(t => successStages.has(t.stage)).length;
      const failed = results.filter(t => failedStages.has(t.stage)).length;
      output.textContent = `${job.kind} · ${job.stage} · release ${String(job.target || '').slice(0, 8)} · ${terminal}/${results.length} completed · ${successes} succeeded${failed ? ` · ${failed} need attention` : ''}`;
      for (const target of results) {
        const row = document.createElement('div');
        row.className = 'job-target';
        const name = document.createElement('strong');
        name.textContent = jobServerName(target.server_id);
        const status = document.createElement('span');
        status.textContent = `${safeText(target.stage, 40)}${target.step ? ` · ${safeText(target.step, 40)}` : ''}${target.reason ? ` · ${safeText(target.reason, 40)}` : ''}`;
        row.append(name, status);
        output.append(row);
      }
      if (['queued','running'].includes(job.stage)) {
        const button = document.createElement('button');
        button.className = 'btn btn-ghost btn-sm';
        button.type = 'button';
        button.textContent = 'Cancel pending';
        button.onclick = () => watchRollout(job.id, true);
        output.append(button);
        jobTimer = setTimeout(() => { if (seq === jobSeq) watchRollout(job.id); }, 15000);
      } else {
        if (getRolloutId() === job.id) setRolloutId('');
        const retryable = results.filter(t => ['failed','rolled_back'].includes(t.stage)).map(t => t.server_id);
        if (job.kind === 'rollout' && retryable.length) {
          const retry = document.createElement('button');
          retry.className = 'btn btn-ghost btn-sm';
          retry.type = 'button';
          retry.textContent = 'Retry confirmed failures';
          retry.onclick = async () => {
            if (!confirm(`Retry ${retryable.length} confirmed failed/rolled-back target(s) on the same release?`)) return;
            retry.disabled = true;
            retry.textContent = 'Starting retry…';
            const payload = {
              request_id: rolloutRequestId(),
              retry: job.id,
              servers: retryable,
              canary: retryable[0],
            };
            if (job.target) payload.target = job.target;
            try {
              const r = await api('/api/fleet/update-all', { method: 'POST', body: JSON.stringify(payload) });
              const data = await r.json().catch(() => ({}));
              if (!r.ok || data.error) throw new Error(data.error || 'Retry failed');
              setRolloutId(data.id);
              watchRollout(data.id);
            } catch (e) {
              output.textContent = e.message || 'Retry failed';
            }
          };
          output.append(retry);
        }
      }
    }

    async function watchRollout(id, cancel = false) {
      clearTimeout(jobTimer);
      jobTimer = null;
      const seq = ++jobSeq;
      const output = document.getElementById('panel-update-results');
      output.classList.remove('hidden');
      if (jobRendering !== id) { output.textContent = 'Loading operation…'; jobRendering = id; }
      try {
        const r = await api('/api/fleet/jobs/' + encodeURIComponent(id), { method: cancel ? 'DELETE' : 'GET' });
        const job = await r.json().catch(() => ({}));
        if (seq !== jobSeq) return;
        if (!r.ok) {
          if (r.status === 404) {
            if (getRolloutId() === id) setRolloutId('');
            output.textContent = 'This operation was not found or has expired.';
            const retry = document.createElement('button');
            retry.className = 'btn btn-ghost btn-sm';
            retry.type = 'button';
            retry.textContent = 'Check again';
            retry.onclick = () => watchRollout(id);
            output.append(cancel ? document.createElement('span') : retry);
            return;
          }
          throw new Error(job.error || 'Could not load operation');
        }
        output.textContent = '';
        renderJob(job, output, seq);
      } catch (e) {
        if (seq !== jobSeq) return;
        jobRendering = null;
        output.textContent = 'Could not load operation status.';
        const retry = document.createElement('button');
        retry.className = 'btn btn-ghost btn-sm';
        retry.type = 'button';
        retry.textContent = 'Retry';
        retry.onclick = () => watchRollout(id, cancel);
        output.append(retry);
      }
    }

    function closeRolloutModal() {
      document.getElementById('rollout-modal').querySelector('.modal-close-x')?.removeAttribute('disabled');
      document.getElementById('rollout-modal').classList.add('hidden');
    }

    function renderRolloutReadiness() {
      const state = rolloutState;
      const readiness = state.readiness || {};
      const targets = readiness.servers || [];
      const eligible = targets.filter(s => s.eligible);
      const active = Boolean(getRolloutId());
      const info = document.getElementById('rollout-readiness');
      const prereqs = document.getElementById('rollout-prereqs');
      const list = document.getElementById('rollout-targets');
      const canary = document.getElementById('rollout-canary');
      const startBtn = document.getElementById('rollout-start-btn');
      if (state.loading) {
        info.textContent = 'Checking rollout readiness…';
        prereqs.innerHTML = '';
        list.innerHTML = '';
        canary.innerHTML = '';
        startBtn.disabled = true;
        startBtn.textContent = 'Starting update…';
        return;
      }
      info.textContent = readiness.release
        ? `Release v${readiness.release.version} · ${readiness.release.sha.slice(0, 12)} · ${eligible.length} eligible of ${targets.length} · migrations ${readiness.storage?.migrations || 'missing'}`
        : '';
      const issues = [];
      for (const blocker of readiness.blockers || []) issues.push(`<div class="alert error">${esc(blocker.replaceAll('_', ' '))}</div>`);
      for (const advisory of readiness.advisories || []) issues.push(`<div class="alert warn">${esc(advisory.replaceAll('_', ' '))}</div>`);
      if (active) issues.push('<div class="alert warn">An operation is already active in this browser. Check its status below.</div>');
      if (!state.readiness) issues.push('<div class="alert error">Rollout readiness is unavailable.</div>');
      if (state.readiness && !eligible.length) issues.push('<div class="alert warn">No eligible servers. Resolve blocked reasons before updating.</div>');
      prereqs.innerHTML = issues.join('');
      if (!state.readiness) {
        list.innerHTML = '';
        canary.innerHTML = '';
        startBtn.disabled = true;
        startBtn.textContent = 'Start update';
        return;
      }
      const eligibleIds = new Set(eligible.map(s => s.id));
      if (!(state.selected instanceof Set)) state.selected = new Set(eligibleIds);
      else state.selected = new Set([...state.selected].filter(id => eligibleIds.has(id)));
      list.innerHTML = targets.map(s => {
        const checked = state.selected.has(s.id);
        const reasonList = s.reasons || [];
        const reason = s.eligible ? 'Ready' : reasonList.map(r => r.replaceAll('_', ' ')).join(', ');
        const legacy = reasonList.includes('protocol_unsupported') || reasonList.includes('isolation_unavailable');
        return `<div class="rollout-target-row">
          <input type="checkbox" data-rollout-target value="${esc(s.id)}" ${checked ? 'checked' : ''} ${s.eligible && !active ? '' : 'disabled'} onchange="toggleRolloutTarget(this.value, this.checked)">
          <span><strong>${esc(s.name)}</strong> <span class="sub">${esc(reason || 'Not eligible')}</span>${legacy && !active ? ` <button class="btn-version-update" type="button" data-legacy-repair="${esc(s.id)}">Repair panel</button>` : ''}</span>
        </div>`;
      }).join('') || '<span class="sub">No servers registered.</span>';
      list.querySelectorAll('[data-legacy-repair]').forEach(btn => {
        btn.addEventListener('click', () => { closeRolloutModal(); bootstrapLegacyPanel(btn.dataset.legacyRepair); });
      });
      const selected = eligible.filter(s => state.selected.has(s.id));
      canary.innerHTML = selected.map(s => `<option value="${esc(s.id)}">${esc(s.name)}${s.runtimeSha && readiness.release && s.runtimeSha === readiness.release.sha ? ' (current)' : ''}</option>`).join('');
      if (state.canary && selected.some(s => s.id === state.canary)) canary.value = state.canary;
      else if (state.canary && !selected.some(s => s.id === state.canary)) canary.value = selected[0]?.id || '';
      state.canary = canary.value;
      startBtn.textContent = 'Start update';
      startBtn.disabled = Boolean(active || (readiness.blockers || []).length || !selected.length || !readiness.release);
    }

    function toggleRolloutTarget(id, checked) {
      if (!rolloutState.selected) rolloutState.selected = new Set();
      if (checked) rolloutState.selected.add(id); else rolloutState.selected.delete(id);
      const canary = document.getElementById('rollout-canary');
      rolloutState.canary = canary?.value || '';
      renderRolloutReadiness();
    }

    async function openRolloutModal(focusId = '') {
      rolloutState = { readiness: null, loading: false, selected: focusId ? new Set([focusId]) : null, canary: focusId || '' };
      document.getElementById('rollout-err').textContent = '';
      document.getElementById('rollout-modal').classList.remove('hidden');
      renderRolloutReadiness();
      try {
        const res = await api('/api/fleet/rollout/readiness');
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || 'Readiness check failed');
        rolloutState.readiness = data;
      } catch (e) {
        rolloutState.readiness = null;
        document.getElementById('rollout-err').textContent = e.message || 'Readiness check failed';
      }
      renderRolloutReadiness();
      if (getRolloutId()) watchRollout(getRolloutId());
    }

    async function updateAllPanels() {
      await openRolloutModal();
    }

    async function bootstrapLegacyPanel(id) {
      const s = (lastSnapshot?.servers || []).find(x => x.id === id);
      if (!s) return;
      if (!confirm(`Repair and upgrade ${s.name} (v${s.version || 'legacy'})? This runs a one-time migration, backs up panel databases and restarts the panel. Active sessions on that server may be interrupted.`)) return;
      const msg = document.getElementById('msg');
      if (msg) msg.textContent = `Starting legacy migration on ${s.name}…`;
      try {
        const res = await api(`/api/fleet/${encodeURIComponent(id)}/legacy-bootstrap`, { method: 'POST', body: '{}' });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || 'Legacy migration could not start');
        if (msg) msg.textContent = `${s.name}: migration started. The panel reconnects automatically when installation finishes.`;
        setTimeout(() => { if (typeof refreshNow === 'function') refreshNow(); }, 12000);
      } catch (e) {
        if (msg) msg.textContent = e.message || 'Legacy migration failed to start';
      }
    }

    async function submitRollout() {
      const state = rolloutState;
      if (state.loading) return;
      const err = document.getElementById('rollout-err');
      err.textContent = '';
      if (!state.readiness || !state.readiness.release) { err.textContent = 'Rollout readiness is unavailable.'; return; }
      const selected = [...(state.selected || [])].filter(id => document.querySelector(`[data-rollout-target][value="${CSS.escape(id)}"]`)?.checked);
      const canary = document.getElementById('rollout-canary').value;
      if (!selected.length) { err.textContent = 'Select at least one eligible server.'; return; }
      if (!canary || !selected.includes(canary)) { err.textContent = 'Choose an eligible canary from the selected targets.'; return; }
      state.loading = true;
      renderRolloutReadiness();
      (document.getElementById('rollout-modal').querySelector('.modal-close-x'))?.setAttribute('disabled', 'disabled');
      try {
        const res = await api('/api/fleet/update-all', {
          method: 'POST',
          body: JSON.stringify({ request_id: rolloutRequestId(), target: state.readiness.release.sha, servers: selected, canary }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.error) throw new Error(data.error || 'Could not start rollout');
        setRolloutId(data.id);
        state.loading = false;
        closeRolloutModal();
        document.getElementById('rollout-modal').querySelector('.modal-close-x')?.removeAttribute('disabled');
        watchRollout(data.id);
      } catch (e) {
        state.loading = false;
        err.textContent = e.message || 'Could not start rollout';
        renderRolloutReadiness();
        document.getElementById('rollout-modal').querySelector('.modal-close-x')?.removeAttribute('disabled');
      }
    }
    async function checkFleetUpdate(manual = false) {
      const banner = document.getElementById('update-banner');
      const btn = document.getElementById('fleet-update-btn');
      try {
        const res = await api('/api/update/check');
        const data = await res.json();
        const localV = data.local?.version || '?';
        const remoteV = data.remote?.version || '';
        if (btn) {
          btn.textContent = data.update_available
            ? `Update UI v${localV}→${remoteV}`
            : `Fleet UI v${localV}`;
        }
        document.getElementById('app-version').textContent = 'v' + localV;
        if (data.error) {
          banner.classList.remove('hidden');
          banner.textContent = `Update check failed: ${data.error}`;
          return;
        }
        if (!data.update_available) {
          if (manual) {
            banner.classList.remove('hidden');
            banner.textContent = `Fleet UI is up to date (v${localV}).`;
            setTimeout(() => banner.classList.add('hidden'), 4000);
          } else {
            banner.classList.add('hidden');
          }
          return;
        }
        banner.classList.remove('hidden');
        if (!manual) {
          banner.innerHTML = `Fleet UI v${localV} → v${remoteV} available. <button class="btn btn-sm btn-primary" type="button" onclick="checkFleetUpdate(true)">Update now</button>`;
          return;
        }
        banner.textContent = `Downloading fleet UI v${remoteV}…`;
        await api('/api/update/apply', { method: 'POST' });
        const start = Date.now();
        while (Date.now() - start < 120000) {
          await new Promise(r => setTimeout(r, 2000));
          const verRes = await api('/api/version');
          const ver = await verRes.json();
          if (ver.version === remoteV) {
            banner.textContent = `Updated to v${remoteV} — reloading…`;
            location.reload();
            return;
          }
        }
        banner.textContent = 'Fleet update is taking longer than expected — try again';
      } catch (e) {
        banner.classList.remove('hidden');
        banner.textContent = 'Update check failed: ' + (e.message || 'unknown');
      }
    }

    async function applyFleetUpdate() {
      await checkFleetUpdate(true);
    }
