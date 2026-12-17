    function notifyPayload() {
      return {
        enabled: document.getElementById('notify-enabled').checked,
        min_severity: document.getElementById('notify-severity').value,
        fail_threshold: Number(document.getElementById('notify-threshold').value) || 2,
        events: {
          down: document.getElementById('notify-down').checked,
          recovered: document.getElementById('notify-recovered').checked,
        },
        channels: {
          webhook: {
            enabled: document.getElementById('notify-webhook-enabled').checked,
            url: document.getElementById('notify-webhook-url').value.trim(),
            secret: document.getElementById('notify-webhook-secret').value,
          },
          telegram: {
            enabled: document.getElementById('notify-telegram-enabled').checked,
            bot_token: document.getElementById('notify-telegram-token').value,
            chat_id: document.getElementById('notify-telegram-chat').value.trim(),
          },
        },
      };
    }

    async function saveNotify() {
      const errEl = document.getElementById('notify-err');
      errEl.textContent = '';
      try {
        const res = await api('/api/notifications', { method: 'POST', body: JSON.stringify(notifyPayload()) });
        const data = await res.json();
        if (!res.ok) { errEl.textContent = data.error || 'Save failed'; return; }
        errEl.textContent = 'Saved.';
        setTimeout(() => closeNotifyModal(), 700);
      } catch (e) { errEl.textContent = e.message; }
    }

    async function testNotify() {
      const errEl = document.getElementById('notify-err');
      await saveNotify();
      if (errEl.textContent) return;
      try {
        const res = await api('/api/notifications/test', { method: 'POST' });
        const data = await res.json();
        errEl.textContent = Object.entries(data.delivery||{}).map(([k,r])=>k+': '+r.reason).join(' · ')||data.error||'Test failed';
      } catch (e) { errEl.textContent = e.message; }
    }

    async function pushProxy() {
      const btn = document.getElementById('proxy-submit-btn');
      const enabled = document.getElementById('proxy-enabled').checked;
      const links = document.getElementById('proxy-links').value.split('\n').map(s => s.trim()).filter(Boolean);
      const subs = document.getElementById('proxy-subs').value.split('\n').map(s => s.trim()).filter(Boolean);
      const servers=Array.from(document.querySelectorAll('#proxy-targets input:checked'),x=>x.value);
      if(!servers.length||!confirm(`Replace proxy settings on ${servers.length} selected servers?`))return;
      const payload = {
        servers, enabled,
        replace: true,
        proxies: links.map((share_url, i) => ({ share_url, name: 'fleet-' + (i + 1) })),
        subscriptions: subs.map((url, i) => ({ url, name: 'fleet-sub-' + (i + 1) })),
      };
      const logEl = document.getElementById('proxy-push-log');
      logEl.classList.remove('hidden');
      logEl.textContent = 'Applying to selected servers…';
      document.getElementById('proxy-err').textContent = '';
      await withButtonLoading(btn, async () => {
        try {
          const res = await api('/api/fleet/proxy/push', { method: 'POST', body: JSON.stringify(payload) });
          const data = await res.json();
          logEl.textContent=(data.results||[]).map(r=>r.server+' · '+(r.ok?'Applied':r.error)).join('\n')||data.error;
          document.querySelectorAll('#proxy-targets input').forEach(t=>t.checked=!!data.results?.some(r=>r.id===t.value&&!r.ok&&!r.error?.startsWith('Unknown')));
          document.getElementById('proxy-err').textContent = data.ok ? 'Applied' : 'Some servers failed';
          await refreshNow();
        } catch (e) { document.getElementById('proxy-err').textContent = e.message; }
      });
    }
