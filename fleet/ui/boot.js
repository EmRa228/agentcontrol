    async function boot() {
      updateFleetTitle();
      loadVersionLabel();
      if (typeof initPwa === 'function') initPwa();
      try {
        const statusRes = await fetch('/api/setup/status');
        const status = await statusRes.json();
        fleetMultiUser = Boolean(status.multiuser);
        if (status.needs_password) { showSetup(); return; }
        const inviteToken = new URLSearchParams(location.search).get('invite');
        if (fleetMultiUser && inviteToken && typeof openInviteModal === 'function') {
          openInviteModal(inviteToken);
          return;
        }
      } catch (_) {}
      try {
        if (fleetMultiUser) {
          const ok = await loadCurrentUser();
          if (!ok) { showLogin(); return; }
        } else {
          const res = await api('/api/servers');
          if (!res.ok) { showLogin(); return; }
        }
        if (typeof loadFleetConfig === 'function') await loadFleetConfig();
        showApp();
        if (typeof maybeShowOpencodeUpdate === 'function') maybeShowOpencodeUpdate();
        const local = loadLocalCache();
        if (local) renderSnapshot(local, true);
        await checkFleetUpdate(false);
        await pollFleet();
        setInterval(() => {if(!document.hidden)checkFleetUpdate(false);}, 1800000);
      } catch (e) { if (e.message !== 'unauthorized') showLogin(); }
    }

    function bindModalBackdrops() {
      const closers = {
        'add-modal': closeAddModal,
        'server-modal': closeServerModal,
        'proxy-modal': closeProxyModal,
        'notify-modal': closeNotifyModal,
        'start-modal': closeStartModal,

        'security-modal': closeSecurityModal,
        'shared-modal':closeSharedModal,
      };
      document.querySelectorAll('.modal-overlay[data-modal-closable]').forEach((overlay) => {
        overlay.addEventListener('click', (e) => {
          if (e.target !== overlay) return;
          if (overlay.dataset.modalGuardBusy === '1' && busy) return;
          closers[overlay.id]?.();
        });
      });
    }

    document.getElementById('setup-pw2').addEventListener('keydown', e => { if (e.key === 'Enter') submitSetup(); });
    document.getElementById('login-pw').addEventListener('keydown', e => { if (e.key === 'Enter') doLogin(); });
    document.addEventListener('click',e=>{if(!e.target.closest('#fleet-settings summary'))field('fleet-settings').open=false;});
    document.addEventListener('keydown',e=>{if(e.key==='Escape'&&!busy)document.querySelector('.modal-overlay:not(.hidden) .modal-close-x')?.click();});
    bindModalBackdrops();
    boot();
