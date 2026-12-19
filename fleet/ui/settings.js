    function openAddModal(id='') {
      const server=lastSnapshot?.servers?.find(s=>s.id===id);
      field('add-modal').dataset.server=id;
      field('new-server').hidden=!!id;
      field('add-modal').querySelector('h2').textContent=id?'Sign in · '+server?.name:'Add server';
      field('add-submit-btn').textContent=id?'Sign in':'Add';
      field('add-password').value=field('add-totp').value=field('add-err').textContent='';
      document.getElementById('add-totp-row').classList.add('hidden');
      document.getElementById('add-modal').classList.remove('hidden');
    }
    function closeAddModal() { document.getElementById('add-modal').classList.add('hidden'); }

    async function addServer() {
      const btn = document.getElementById('add-submit-btn');
      const name = document.getElementById('add-name').value.trim();
      const url = document.getElementById('add-url').value.trim();
      const password = document.getElementById('add-password').value.trim();
      const totpRow = document.getElementById('add-totp-row');
      const totp = document.getElementById('add-totp').value.trim();
      document.getElementById('add-err').textContent = '';
      await withButtonLoading(btn, async () => {
        try {
          const id=field('add-modal').dataset.server;
          const res = await api(id?`/api/servers/${encodeURIComponent(id)}/auth`:'/api/servers', { method: 'POST', body: JSON.stringify(id?{password,totp}:{name,url,password,totp}) });
          const data = await res.json();
          if (!res.ok) {
            if (data.code === 'totp_required') {
              totpRow.classList.remove('hidden');
              document.getElementById('add-totp').focus();
              document.getElementById('add-err').textContent = data.error || 'This panel requires an authenticator code';
              return;
            }
            const msg = res.status === 409
              ? (data.error || 'Server already exists')
              : (data.error || 'Failed');
            document.getElementById('add-err').textContent = msg;
            return;
          }
          if (data.snapshot) {
            renderSnapshot(data.snapshot);
            saveLocalCache(data.snapshot);
          }
          document.getElementById('add-name').value = '';
          document.getElementById('add-url').value = '';
          document.getElementById('add-password').value = '';
          document.getElementById('add-totp').value = '';
          totpRow.classList.add('hidden');
          closeAddModal();
          await refreshNow();
          if (id && typeof sharedReauthComplete === 'function') sharedReauthComplete(id);
          if (id && window.__pendingInboxOpen) {
            const pending = window.__pendingInboxOpen;
            window.__pendingInboxOpen = null;
            if (typeof openInboxTask === 'function') openInboxTask(pending.id, pending.rev);
          }
        } catch (e) { document.getElementById('add-err').textContent = e.message; }
      });
    }

    function openReauthModal(serverId){openAddModal(serverId);}

    // ---- Fleet security: change password + authenticator ----------------------
    let fleetTotpEnabledState = false;
    function openSecurityModal() { document.getElementById('security-modal').classList.remove('hidden'); refreshSecurityStatus(); }
    function closeSecurityModal() { document.getElementById('security-modal').classList.add('hidden'); }

    async function refreshSecurityStatus() {
      const msg = document.getElementById('sec-totp-msg');
      msg.textContent = '';
      try {
        const res = await api('/api/auth/totp/status');
        const data = await res.json();
        fleetTotpEnabledState = Boolean(data.enabled);
        document.getElementById('sec-totp-status').textContent = data.enabled
          ? 'Authenticator is enabled — signing in requires password + code.'
          : 'Authenticator is not enabled.';
        document.getElementById('sec-totp-disable-row').classList.toggle('hidden', !data.enabled);
        document.getElementById('sec-totp-setup').classList.toggle('hidden', Boolean(data.enabled));
        document.getElementById('sec-totp-row').classList.toggle('hidden', !data.enabled);
      } catch (e) { msg.textContent = e.message; }
    }

    async function changeFleetPassword() {
      const btn = document.getElementById('sec-password-btn');
      const msg = document.getElementById('sec-password-msg');
      const current = document.getElementById('sec-current').value;
      const p1 = document.getElementById('sec-new').value;
      const p2 = document.getElementById('sec-new2').value;
      const totp = document.getElementById('sec-totp').value.trim();
      msg.textContent = '';
      if (p1 !== p2) { msg.textContent = 'New passwords do not match'; return; }
      await withButtonLoading(btn, async () => {
        try {
          const res = await api('/api/auth/password', {
            method: 'POST',
            body: JSON.stringify({ current_password: current, new_password: p1, totp }),
          });
          const data = await res.json();
          if (!res.ok) {
            if (data.totp_required) document.getElementById('sec-totp-row').classList.remove('hidden');
            msg.textContent = data.error || 'Failed';
            return;
          }
          document.getElementById('sec-current').value = '';
          document.getElementById('sec-new').value = '';
          document.getElementById('sec-new2').value = '';
          document.getElementById('sec-totp').value = '';
          msg.textContent = `Password changed; ${data.revoked_sessions ?? 0} other session(s) signed out.`;
        } catch (e) { msg.textContent = e.message; }
      });
    }

    async function beginFleetTotp() {
      const msg = document.getElementById('sec-totp-msg');
      msg.textContent = '';
      try {
        const res = await api('/api/auth/totp/begin', { method: 'POST', body: '{}' });
        const data = await res.json();
        if (!res.ok) { msg.textContent = data.error || 'Failed'; return; }
        document.getElementById('sec-totp-setup').classList.remove('hidden');
        document.getElementById('sec-totp-secret').value = data.secret || '';
        document.getElementById('sec-totp-uri').value = data.otpauth_uri || '';
      } catch (e) { msg.textContent = e.message; }
    }

    async function enableFleetTotp() {
      const btn = document.getElementById('sec-totp-enable-btn');
      const msg = document.getElementById('sec-totp-msg');
      msg.textContent = '';
      await withButtonLoading(btn, async () => {
        try {
          const res = await api('/api/auth/totp/enable', {
            method: 'POST',
            body: JSON.stringify({ code: document.getElementById('sec-totp-enable-code').value.trim() }),
          });
          const data = await res.json();
          if (!res.ok) { msg.textContent = data.error || 'Failed'; return; }
          // Every session was signed out; start a fresh sign-in.
          showLogin();
        } catch (e) { msg.textContent = e.message; }
      });
    }

    async function disableFleetTotp() {
      const btn = document.getElementById('sec-totp-disable-btn');
      const msg = document.getElementById('sec-totp-msg');
      msg.textContent = '';
      await withButtonLoading(btn, async () => {
        try {
          const res = await api('/api/auth/totp/disable', {
            method: 'POST',
            body: JSON.stringify({
              password: document.getElementById('sec-disable-pw').value,
              code: document.getElementById('sec-disable-code').value.trim(),
            }),
          });
          const data = await res.json();
          if (!res.ok) { msg.textContent = data.error || 'Failed'; return; }
          showLogin();
        } catch (e) { msg.textContent = e.message; }
      });
    }

    async function deleteServer(serverId) {
      const s = (lastSnapshot?.servers || []).find(x => x.id === serverId);
      const name = s?.name || 'this server';
      if (!confirm(`Remove “${name}” from Fleet?`)) return;
      try {
        const res = await api(`/api/servers/${encodeURIComponent(serverId)}`, { method: 'DELETE' });
        if (!res.ok) {
          const data = await res.json();
          document.getElementById('msg').textContent = data.error || 'Delete failed';
          return;
        }
        if (modalServer?.id === serverId) closeServerModal();
        document.getElementById('msg').textContent = `Removed ${name}`;
        await refreshNow();
      } catch (e) {
        document.getElementById('msg').textContent = e.message;
      }
    }

    async function togglePauseServer(serverId) {
      const s = (lastSnapshot?.servers || []).find(x => x.id === serverId);
      const next = !s?.paused;
      try {
        const res = await api(`/api/servers/${encodeURIComponent(serverId)}/pause`, {
          method: 'POST',
          body: JSON.stringify({ paused: next }),
        });
        const data = await res.json();
        if (!res.ok) {
          document.getElementById('msg').textContent = data.error || 'Pause failed';
          return;
        }
        if (data.snapshot) {
          renderSnapshot(data.snapshot);
          saveLocalCache(data.snapshot);
        }
        document.getElementById('msg').textContent = next ? `Paused ${s?.name || 'server'}` : `Resumed ${s?.name || 'server'}`;
        await refreshNow();
      } catch (e) {
        document.getElementById('msg').textContent = e.message;
      }
    }

    function openProxyModal() { renderSharedTargets('proxy-targets','');document.getElementById('proxy-modal').classList.remove('hidden'); }
    function closeProxyModal() { document.getElementById('proxy-modal').classList.add('hidden'); }

    async function openNotifyModal() {
      const errEl = document.getElementById('notify-err');
      errEl.textContent = '';
      try {
        const res = await api('/api/notifications');
        const data = await res.json();
        const c = data.config || {};
        const ch = c.channels || {};
        field('delivery-history').textContent=(data.delivery||[]).flatMap(s=>Object.entries(s.results||{}).map(([k,d])=>`${s.name} · ${k}: ${d.reason} · ${new Date(d.at).toLocaleString()}`)).join('\n');
        document.getElementById('notify-enabled').checked = c.enabled !== false;
        document.getElementById('notify-severity').value = c.min_severity || 'warning';
        document.getElementById('notify-threshold').value = c.fail_threshold || 2;
        document.getElementById('notify-down').checked = c.events?.down !== false;
        document.getElementById('notify-recovered').checked = c.events?.recovered !== false;
        document.getElementById('notify-webhook-enabled').checked = Boolean(ch.webhook?.enabled);
        document.getElementById('notify-webhook-url').value = ch.webhook?.url || '';
        document.getElementById('notify-webhook-secret').value = '';
        document.getElementById('notify-telegram-enabled').checked = Boolean(ch.telegram?.enabled);
        document.getElementById('notify-telegram-token').value = '';
        document.getElementById('notify-telegram-chat').value = ch.telegram?.chat_id || '';
        document.getElementById('notify-modal').classList.remove('hidden');
      } catch (e) {
        alert(e.message || 'Could not load alert settings');
      }
    }
    function closeNotifyModal() { document.getElementById('notify-modal').classList.add('hidden'); }

    // ---- shared settings (opencode sync) ------------------------------
