// Multi-user account, Owner user management and audit UI.
(function () {
  'use strict';
  let lastRoleFocus = null;
  function modalEl(id) { return document.getElementById(id); }
  function closeModal(id) { modalEl(id)?.remove(); }
  function h(value) { return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
  function stamp(ts) { try { return new Date(Number(ts)).toLocaleString(); } catch (_) { return String(ts || ''); } }
  function appendModal(id, html) {
    closeModal(id);
    const wrap = document.createElement('div');
    wrap.id = id;
    wrap.className = 'modal-overlay';
    wrap.innerHTML = html;
    document.body.appendChild(wrap);
    wrap.addEventListener('click', (event) => { if (event.target === wrap) wrap.remove(); });
    wrap.querySelectorAll('.modal-close-x').forEach((btn) => btn.addEventListener('click', () => wrap.remove()));
    return wrap;
  }

  window.openRoleGuide = function (currentRole, trigger) {
    lastRoleFocus = trigger || document.activeElement;
    const data = window.__fleetRoleGuide || { roles: [{ id: 'owner', label: 'Owner' }, { id: 'member', label: 'Member' }], rows: [] };
    const wrap = appendModal('role-guide-modal', `<div class="modal modal-wide" role="dialog" aria-modal="true" aria-labelledby="role-guide-title">
      <div class="modal-header"><h2 id="role-guide-title">Role comparison</h2><button type="button" class="modal-close-x" aria-label="Close role comparison">×</button></div>
      <p class="sub">These are Fleet roles, separate from internal panel roles. Members only see granted servers/projects; personal Inbox, devices and security are always private, even from the Owner.</p>
      <div class="table-wrap"><table class="projects-table role-guide-table"><thead><tr><th>Action</th><th class="${currentRole === 'owner' ? 'role-current' : ''}">Owner</th><th class="${currentRole === 'member' ? 'role-current' : ''}">Member</th></tr></thead><tbody>${(data.rows || []).map((row) => `<tr><td>${h(row.description)}<div class="sub">${h(row.scope || '')}</div></td><td class="${currentRole === 'owner' ? 'role-current' : ''}">${h(row.owner)}</td><td class="${currentRole === 'member' ? 'role-current' : ''}">${h(row.member)}</td></tr>`).join('')}</tbody></table></div>
      <div class="modal-actions"><button type="button" class="btn btn-primary btn-sm" data-role-guide-close>Close</button></div>
    </div>`);
    const close = () => { wrap.remove(); document.removeEventListener('keydown', onKey); if (lastRoleFocus && typeof lastRoleFocus.focus === 'function') lastRoleFocus.focus(); };
    const onKey = (event) => { if (event.key === 'Escape') { event.preventDefault(); close(); } };
    document.addEventListener('keydown', onKey);
    wrap.querySelectorAll('.modal-close-x,[data-role-guide-close]').forEach((btn) => btn.addEventListener('click', close));
    const closeBtn = wrap.querySelector('[data-role-guide-close]') || wrap.querySelector('.modal-close-x');
    if (closeBtn) closeBtn.focus();
  };

  window.openAccountModal = async function () {
    let me = null, sessions = [];
    try {
      const [meRes, sessRes] = await Promise.all([api('/api/me'), api('/api/me/sessions')]);
      me = await meRes.json().catch(() => ({}));
      sessions = (await sessRes.json().catch(() => ({}))).sessions || [];
    } catch (e) { showInboxToast('Account unavailable', e.message || 'Could not load account'); return; }
    const user = me.user || me;
    const wrap = appendModal('account-modal', `<div class="modal modal-wide" role="dialog" aria-modal="true">
      <div class="modal-header"><h2>My account</h2><button type="button" class="modal-close-x" aria-label="Close account">×</button></div>
      <p class="sub"><strong>${h(user.displayName || user.login || '')}</strong> · ${h(user.login || '')} · Role: ${h(me.role || user.role || '')}</p>
      <div class="section-title">Password</div>
      <div class="modal-grid"><div><label>Current password</label><input id="acct-current" type="password" autocomplete="current-password"></div><div><label>New password</label><input id="acct-new" type="password" autocomplete="new-password"></div><div><label>Confirm new password</label><input id="acct-new2" type="password" autocomplete="new-password"></div><div><label>Authenticator code</label><input id="acct-totp" inputmode="numeric" maxlength="6" autocomplete="one-time-code"></div></div>
      <div class="modal-actions" style="justify-content:flex-start"><button class="btn btn-primary btn-sm" type="button" id="acct-password-btn">Change password</button></div>
      <div class="section-title" style="margin-top:16px">Authenticator (mandatory)</div>
      <p class="sub" id="acct-totp-status">${user.totpEnabled ? 'Authenticator is enabled.' : 'Authenticator enrollment is required.'}${me.recovery_required ? ' Recovery was used; re-enrollment is required.' : ''}</p>
      <div id="acct-totp-pending" class="hidden"><p class="sub">Save this secret in your authenticator, then enter the 6-digit code:</p><div class="table-wrap"><code id="acct-totp-secret"></code></div><input id="acct-totp-code" inputmode="numeric" maxlength="6" placeholder="6-digit code"></div>
      <div class="modal-actions" style="justify-content:flex-start"><button class="btn btn-ghost btn-sm" type="button" id="acct-totp-begin">${user.totpEnabled ? 'Re-enroll authenticator' : 'Set up authenticator'}</button><button class="btn btn-primary btn-sm hidden" type="button" id="acct-totp-enable">Verify and enable</button></div>
      <div id="acct-recovery" class="sub" style="margin-top:8px"></div>
      <div class="section-title" style="margin-top:16px">Active sessions</div>
      <div id="acct-sessions">${sessions.length ? sessions.map((s) => `<div class="shared-row"><span>${s.current ? '<strong>Current session</strong>' : 'Session'} · ${h(stamp(s.createdAt))} · ${h(s.ip || '')} <small class="sub">${h((s.userAgent || '').slice(0, 80))}</small></span>${s.current ? '' : `<button class="btn btn-danger btn-sm" type="button" data-revoke-session="${h(s.id)}">Revoke</button>`}</div>`).join('') : '<p class="sub">No active sessions listed.</p>'}</div>
      <div class="modal-actions"><button class="btn btn-ghost btn-sm" type="button" data-account-logout>Sign out</button><button class="btn btn-ghost btn-sm" type="button" data-account-close>Close</button></div>
      <p id="acct-msg" class="err"></p>
    </div>`);
    const msg = wrap.querySelector('#acct-msg');
    wrap.querySelectorAll('[data-account-close]').forEach((btn) => btn.addEventListener('click', () => wrap.remove()));
    wrap.querySelector('[data-account-logout]')?.addEventListener('click', async () => { wrap.remove(); await logout(); });
    wrap.querySelector('#acct-password-btn')?.addEventListener('click', async () => {
      const current = wrap.querySelector('#acct-current').value;
      const next = wrap.querySelector('#acct-new').value;
      const confirm = wrap.querySelector('#acct-new2').value;
      const totp = wrap.querySelector('#acct-totp').value.trim();
      msg.textContent = '';
      if (next !== confirm) { msg.textContent = 'New passwords do not match'; return; }
      try {
        const res = await api('/api/me/password', { method: 'POST', body: JSON.stringify({ current_password: current, new_password: next, totp }) });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) { msg.textContent = data.error || 'Could not change password'; return; }
        msg.textContent = 'Password changed. Sign in again with your new password and authenticator.';
        setTimeout(() => { wrap.remove(); showLogin(); }, 800);
      } catch (e) { msg.textContent = e.message || 'Could not change password'; }
    });
    let pendingTotp = '';
    wrap.querySelector('#acct-totp-begin')?.addEventListener('click', async () => {
      const current = wrap.querySelector('#acct-current').value;
      const totp = wrap.querySelector('#acct-totp').value.trim();
      msg.textContent = '';
      try {
        const res = await api('/api/me/totp/begin', { method: 'POST', body: JSON.stringify({ current_password: current, totp }) });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) { msg.textContent = data.error || 'Could not start authenticator setup'; return; }
        pendingTotp = data.pending_token || '';
        wrap.querySelector('#acct-totp-secret').textContent = data.secret || '';
        wrap.querySelector('#acct-totp-pending').classList.remove('hidden');
        wrap.querySelector('#acct-totp-enable').classList.remove('hidden');
      } catch (e) { msg.textContent = e.message || 'Could not start authenticator setup'; }
    });
    wrap.querySelector('#acct-totp-enable')?.addEventListener('click', async () => {
      const code = wrap.querySelector('#acct-totp-code').value.trim();
      try {
        const res = await api('/api/me/totp/enable', { method: 'POST', body: JSON.stringify({ pending_token: pendingTotp, code }) });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) { msg.textContent = data.error || 'Invalid authenticator code'; return; }
        const rec = wrap.querySelector('#acct-recovery');
        rec.innerHTML = '<strong>Save these recovery codes now — they are shown once:</strong><br>' + (data.recovery_codes || []).map(h).join('<br>');
        wrap.querySelector('#acct-totp-pending').classList.add('hidden');
        wrap.querySelector('#acct-totp-enable').classList.add('hidden');
        wrap.querySelector('#acct-totp-status').textContent = 'Authenticator is enabled.';
      } catch (e) { msg.textContent = e.message || 'Could not enable authenticator'; }
    });
    wrap.querySelectorAll('[data-revoke-session]').forEach((btn) => btn.addEventListener('click', async () => {
      try {
        const res = await api(`/api/me/sessions/${encodeURIComponent(btn.dataset.revokeSession)}/revoke`, { method: 'POST', body: '{}' });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) { msg.textContent = data.error || 'Could not revoke session'; return; }
        btn.closest('.shared-row')?.remove();
      } catch (e) { msg.textContent = e.message || 'Could not revoke session'; }
    }));
  };

  function grantFields(servers, grants, idPrefix) {
    const map = new Map((grants || []).map((g) => [g.serverId, g]));
    return `<div class="shared-servers" id="${idPrefix}-grants">${servers.map((s) => {
      const g = map.get(s.id);
      const folders = [...new Set((s.folders || []).map((f) => f.name).filter(Boolean))];
      return `<div class="rollout-target-row" data-grant-server="${h(s.id)}">
        <input type="checkbox" data-grant-enabled value="${h(s.id)}" ${g ? 'checked' : ''} style="width:auto">
        <span style="flex:1"><strong>${h(s.name)}</strong>
          <label class="inbox-check"><input type="checkbox" data-grant-all ${g?.allProjects ? 'checked' : ''}> All projects (including new)</label>
          <input data-grant-projects placeholder="Selected projects (comma separated)" value="${h((g?.projectIds || []).join(', '))}" ${g?.allProjects ? 'disabled' : ''} list="${idPrefix}-projects-${h(s.id)}">
          <datalist id="${idPrefix}-projects-${h(s.id)}">${folders.map((f) => `<option value="${h(f)}"></option>`).join('')}</datalist>
        </span>
      </div>`;
    }).join('')}</div>`;
  }
  function collectGrants(root, servers) {
    const out = [];
    root.querySelectorAll('[data-grant-server]').forEach((row) => {
      const enabled = row.querySelector('[data-grant-enabled]')?.checked;
      if (!enabled) return;
      const serverId = row.dataset.grantServer;
      const all = Boolean(row.querySelector('[data-grant-all]')?.checked);
      const raw = row.querySelector('[data-grant-projects]')?.value || '';
      const projectIds = all ? [] : raw.split(',').map((p) => p.trim()).filter(Boolean);
      if (all || projectIds.length) out.push({ serverId, allProjects: all, projectIds });
    });
    void servers;
    return out;
  }
  function bindGrantToggles(root) {
    root.querySelectorAll('[data-grant-all]').forEach((all) => all.addEventListener('change', () => {
      const input = all.closest('[data-grant-server]')?.querySelector('[data-grant-projects]');
      if (input) input.disabled = all.checked;
    }));
  }

  window.openUsersModal = async function () {
    let users = [], guide = { roles: [], rows: [] }, servers = [];
    try {
      const [uRes, gRes, sRes] = await Promise.all([api('/api/fleet/users'), api('/api/fleet/roles'), api('/api/servers')]);
      users = (await uRes.json()).users || [];
      guide = await gRes.json().catch(() => guide);
      window.__fleetRoleGuide = guide;
      servers = (await sRes.json()).servers || [];
    } catch (e) { showInboxToast('Users unavailable', e.message || 'Could not load users'); return; }
    const wrap = appendModal('users-modal', `<div class="modal modal-wide" role="dialog" aria-modal="true">
      <div class="modal-header"><h2>Users &amp; permissions</h2><button type="button" class="modal-close-x" aria-label="Close users">×</button></div>
      <p class="sub">Two Fleet roles only: Owner and Member. Personal Inbox, devices and security remain private to each user; the Owner cannot read another person's Inbox.</p>
      <div class="section-title">Invite Member</div>
      <div class="modal-grid"><div><label>Username or email</label><input id="user-new-login" autocomplete="off"></div><div><label>Display name</label><input id="user-new-name"></div></div>
      <div><label>Role</label><div class="btn-group"><select id="user-new-role" style="width:auto"><option value="member">Member</option></select><button class="btn btn-ghost btn-sm" type="button" data-compare-role="member">ⓘ Compare roles</button></div></div>
      <p class="sub">Owner is fixed and cannot be invited or created through this form.</p>
      <div class="modal-actions" style="justify-content:flex-start"><button class="btn btn-primary btn-sm" type="button" id="user-invite-btn">Invite Member</button></div>
      <p id="user-invite-result" class="sub"></p>
      <div class="section-title" style="margin-top:16px">Users</div>
      <div class="table-wrap"><table class="projects-table"><thead><tr><th>User</th><th>Role</th><th>Status</th><th>Servers</th><th>Actions</th></tr></thead><tbody>
        ${users.map((u) => `<tr><td><strong>${h(u.displayName || u.login)}</strong><div class="sub">${h(u.login)}</div></td><td>${h(u.role === 'owner' ? 'Owner' : 'Member')}</td><td>${h(u.status)}${u.recoveryRequired ? ' · recovery re-enrollment' : ''}</td><td>${(u.grants || []).length}</td><td>${u.role === 'owner' ? '<span class="sub">Locked (sole Owner)</span>' : `<span class="btn-group"><button class="btn btn-ghost btn-sm" type="button" data-user-edit="${h(u.id)}">Edit</button><button class="btn btn-ghost btn-sm" type="button" data-user-action="revoke-sessions" data-id="${h(u.id)}">Revoke sessions</button><button class="btn btn-ghost btn-sm" type="button" data-user-action="reset-password" data-id="${h(u.id)}">Reset password</button><button class="btn btn-ghost btn-sm" type="button" data-user-action="reset-totp" data-id="${h(u.id)}">Reset TOTP</button><button class="btn btn-ghost btn-sm" type="button" data-user-action="${u.status === 'disabled' ? 'enable' : 'disable'}" data-id="${h(u.id)}">${u.status === 'disabled' ? 'Enable' : 'Disable'}</button></span>`}</td></tr>`).join('')}
      </tbody></table></div>
      <div id="user-share-result" class="sub"></div>
      <div class="modal-actions"><button class="btn btn-ghost btn-sm" type="button" data-users-close>Close</button></div>
      <p id="users-msg" class="err"></p>
    </div>`);
    const msg = wrap.querySelector('#users-msg');
    wrap.querySelectorAll('[data-users-close]').forEach((btn) => btn.addEventListener('click', () => wrap.remove()));
    wrap.querySelectorAll('[data-compare-role]').forEach((btn) => btn.addEventListener('click', () => openRoleGuide(btn.dataset.compareRole, btn)));
    wrap.querySelector('#user-invite-btn')?.addEventListener('click', async () => {
      const login = wrap.querySelector('#user-new-login').value.trim();
      const displayName = wrap.querySelector('#user-new-name').value.trim();
      try {
        const res = await api('/api/fleet/users', { method: 'POST', body: JSON.stringify({ login, displayName, role: 'member' }) });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) { msg.textContent = data.error || 'Could not invite Member'; return; }
        wrap.querySelector('#user-invite-result').innerHTML = `Invitation created once: <a class="link" href="${h(data.invite_path || '')}">${h(data.invite_path || '')}</a> <span class="sub">(expires in 7 days; share securely)</span>`;
        wrap.querySelector('#user-new-login').value = ''; wrap.querySelector('#user-new-name').value = '';
        setTimeout(() => { wrap.remove(); openUsersModal(); }, 1200);
      } catch (e) { msg.textContent = e.message || 'Could not invite Member'; }
    });
    wrap.querySelectorAll('[data-user-edit]').forEach((btn) => btn.addEventListener('click', () => openUserEdit(users.find((u) => u.id === btn.dataset.userEdit), servers, wrap)));
    wrap.querySelectorAll('[data-user-action]').forEach((btn) => btn.addEventListener('click', async () => {
      const action = btn.dataset.userAction;
      if ((action === 'disable' || action === 'reset-password' || action === 'reset-totp') && !confirm(`${action.replace('-', ' ')} for this Member?`)) return;
      try {
        const res = await api(`/api/fleet/users/${encodeURIComponent(btn.dataset.id)}/${action}`, { method: 'POST', body: '{}' });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) { msg.textContent = data.error || 'Action failed'; return; }
        if (data.invite_path) wrap.querySelector('#user-share-result').innerHTML = `Single-use link: <a class="link" href="${h(data.invite_path)}">${h(data.invite_path)}</a>`;
        else { wrap.remove(); await openUsersModal(); }
      } catch (e) { msg.textContent = e.message || 'Action failed'; }
    }));
  };

  function openUserEdit(user, servers, parent) {
    if (!user) return;
    const wrap = appendModal('user-edit-modal', `<div class="modal modal-wide" role="dialog" aria-modal="true">
      <div class="modal-header"><h2>Edit ${h(user.displayName || user.login)}</h2><button type="button" class="modal-close-x" aria-label="Close edit">×</button></div>
      <label>Display name</label><input id="edit-user-name" value="${h(user.displayName || '')}">
      <label>Role</label><div class="btn-group"><input value="${user.role === 'owner' ? 'Owner' : 'Member'}" disabled style="width:auto"><button class="btn btn-ghost btn-sm" type="button" data-edit-guide>ⓘ Compare roles</button></div>
      <div class="section-title" style="margin-top:12px">Server &amp; project grants</div>
      <p class="sub">No grant or empty selection denies access. “All projects” includes projects added later.</p>
      ${grantFields(servers, user.grants || [], 'edit-user')}
      <div class="modal-actions"><button class="btn btn-ghost btn-sm" type="button" data-edit-cancel>Cancel</button><button class="btn btn-primary btn-sm" type="button" data-edit-save>Save</button></div>
      <p id="edit-user-msg" class="err"></p>
    </div>`);
    bindGrantToggles(wrap);
    wrap.querySelector('[data-edit-guide]')?.addEventListener('click', (event) => openRoleGuide(user.role, event.currentTarget));
    wrap.querySelector('[data-edit-cancel]')?.addEventListener('click', () => wrap.remove());
    wrap.querySelector('[data-edit-save]')?.addEventListener('click', async () => {
      const body = { displayName: wrap.querySelector('#edit-user-name').value.trim(), grants: collectGrants(wrap, servers) };
      const res = await api(`/api/fleet/users/${encodeURIComponent(user.id)}`, { method: 'PATCH', body: JSON.stringify(body) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { wrap.querySelector('#edit-user-msg').textContent = data.error || 'Could not save user'; return; }
      wrap.remove(); parent?.remove(); openUsersModal();
    });
  }

  window.openAuditModal = async function () {
    let query = 'limit=100';
    const wrap = appendModal('audit-modal', `<div class="modal modal-wide" role="dialog" aria-modal="true">
      <div class="modal-header"><h2>Audit logs</h2><button type="button" class="modal-close-x" aria-label="Close audit">×</button></div>
      <div class="inbox-toolbar"><input id="audit-actor" placeholder="Actor ID"><input id="audit-action" placeholder="Action"><input id="audit-server" placeholder="Server ID"><button class="btn btn-primary btn-sm" type="button" id="audit-filter">Filter</button><a class="btn btn-ghost btn-sm" id="audit-export" href="/api/fleet/audit?format=csv&limit=200">Export CSV</a></div>
      <div id="audit-body" class="sub">Loading…</div>
      <div class="modal-actions"><button class="btn btn-ghost btn-sm" type="button" data-audit-close>Close</button></div>
    </div>`);
    const body = wrap.querySelector('#audit-body');
    const load = async () => {
      body.textContent = 'Loading…';
      try {
        const res = await api('/api/fleet/audit?' + query);
        const data = await res.json().catch(() => ({}));
        if (!res.ok) { body.innerHTML = `<p class="err">${h(data.error || 'Could not load audit')}</p>`; return; }
        const rows = data.events || [];
        wrap.querySelector('#audit-export').href = '/api/fleet/audit?format=csv&' + query.replace('limit=100', 'limit=200');
        body.innerHTML = `<div class="table-wrap"><table class="projects-table"><thead><tr><th>Time</th><th>Actor</th><th>Action</th><th>Result</th><th>Server/Project</th><th>Session</th><th>Detail</th></tr></thead><tbody>${rows.length ? rows.map((r) => `<tr><td>${h(stamp(r.ts))}</td><td>${h(r.actor_id)}</td><td>${h(r.action)}</td><td>${h(r.result)}</td><td>${h([r.server_id, r.project_id].filter(Boolean).join(' / '))}</td><td>${h(r.oc_session_id || '')}</td><td>${h(r.detail_code || '')}</td></tr>`).join('') : '<tr><td colspan="7" class="sub">No audit events match.</td></tr>'}</tbody></table></div>`;
      } catch (e) { body.innerHTML = `<p class="err">${h(e.message || 'Could not load audit')}</p>`; }
    };
    const apply = () => {
      const params = new URLSearchParams({ limit: '100' });
      for (const [id, key] of [['audit-actor', 'actor'], ['audit-action', 'action'], ['audit-server', 'server']]) {
        const v = wrap.querySelector('#' + id)?.value.trim();
        if (v) params.set(key, v);
      }
      query = params.toString();
      load();
    };
    wrap.querySelector('#audit-filter')?.addEventListener('click', apply);
    wrap.querySelectorAll('[data-audit-close]').forEach((btn) => btn.addEventListener('click', () => wrap.remove()));
    load();
  };


  window.openInviteModal = function (token) {
    const wrap = appendModal('invite-modal', `<div class="modal" role="dialog" aria-modal="true">
      <div class="modal-header"><h2>Set up your Fleet account</h2><button type="button" class="modal-close-x" aria-label="Close setup">×</button></div>
      <p class="sub">Choose a password, then enroll your authenticator. Both are required for every sign-in.</p>
      <div id="invite-step1"><label>New password (at least 8 characters)</label><input id="invite-password" type="password" autocomplete="new-password"><label>Confirm password</label><input id="invite-password2" type="password" autocomplete="new-password"><div class="modal-actions"><button class="btn btn-primary btn-sm" type="button" id="invite-continue">Continue</button></div></div>
      <div id="invite-step2" class="hidden"><p class="sub">Save this secret and recovery codes now. They are shown once.</p><div class="table-wrap"><code id="invite-secret"></code></div><div id="invite-recovery" class="sub"></div><label>6-digit authenticator code</label><input id="invite-totp" inputmode="numeric" maxlength="6" autocomplete="one-time-code"><div class="modal-actions"><button class="btn btn-primary btn-sm" type="button" id="invite-finish">Verify and activate</button></div></div>
      <p id="invite-msg" class="err"></p>
    </div>`);
    let enrollment = '';
    const msg = wrap.querySelector('#invite-msg');
    wrap.querySelector('#invite-continue')?.addEventListener('click', async () => {
      const password = wrap.querySelector('#invite-password').value;
      const confirm = wrap.querySelector('#invite-password2').value;
      if (password !== confirm) { msg.textContent = 'Passwords do not match'; return; }
      try {
        const res = await fetch('/api/invite', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token, password }) });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) { msg.textContent = data.error || 'Could not continue setup'; return; }
        enrollment = data.enrollment_token || '';
        wrap.querySelector('#invite-secret').textContent = data.totp_secret || '';
        wrap.querySelector('#invite-recovery').innerHTML = 'Recovery codes:<br>' + (data.recovery_codes || []).map(h).join('<br>');
        wrap.querySelector('#invite-step1').classList.add('hidden');
        wrap.querySelector('#invite-step2').classList.remove('hidden');
      } catch (e) { msg.textContent = e.message || 'Could not continue setup'; }
    });
    wrap.querySelector('#invite-finish')?.addEventListener('click', async () => {
      try {
        const res = await fetch('/api/invite/totp', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enrollment_token: enrollment, totp: wrap.querySelector('#invite-totp').value.trim() }) });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) { msg.textContent = data.error || 'Invalid authenticator code'; return; }
        wrap.remove();
        history.replaceState({}, '', '/');
        location.reload();
      } catch (e) { msg.textContent = e.message || 'Could not activate account'; }
    });
  };
})();
