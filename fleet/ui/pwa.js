// PWA lifecycle, install prompt, service-worker update, version watchdog, and trusted-device refresh.
(function () {
  'use strict';
  let deferredInstallPrompt = null;
  let refreshPromise = null;
  let swRegistration = null;
  let reloadInProgress = false;
  let loadedVersion = '';
  let pendingVersion = '';
  let pendingSince = 0;
  let versionTimer = null;
  let versionPollDelay = 30000;
  const VERSION_POLL_MS = 300000;
  const ORIGINAL_TITLE = document.title;

  window.fleetPwa = {
    get installed() { return window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true; },
    get installAvailable() { return Boolean(deferredInstallPrompt); },
    get registration() { return swRegistration; },
    get notificationPermission() { return 'Notification' in window ? Notification.permission : 'unsupported'; },
  };

  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    deferredInstallPrompt = event;
    const btn = document.getElementById('inbox-install-btn');
    if (btn) { btn.classList.remove('hidden'); btn.textContent = 'Install app'; }
  });
  window.addEventListener('appinstalled', () => {
    deferredInstallPrompt = null;
    if (typeof renderPwaSettings === 'function') renderPwaSettings();
  });

  window.promptPwaInstall = async function () {
    if (deferredInstallPrompt) {
      deferredInstallPrompt.prompt();
      try { await deferredInstallPrompt.userChoice; } catch (_) {}
      deferredInstallPrompt = null;
      return;
    }
    const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent || '') || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    const text = isIOS
      ? 'On iPhone/iPad: open Share → Add to Home Screen, then open Fleet from the Home Screen icon. iOS 16.4+ is required for Web Push.'
      : 'Use your browser menu → Install app / Add to Home screen. On Safari desktop use File → Add to Dock.';
    if (typeof showInboxToast === 'function') showInboxToast('Install AgentControl Fleet', text);
    else alert(text);
  };

  window.urlBase64ToUint8Array = function (value) {
    const padding = '='.repeat((4 - value.length % 4) % 4);
    const base64 = (value + padding).replace(/-/g, '+').replace(/_/g, '/');
    const raw = atob(base64);
    const out = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i += 1) out[i] = raw.charCodeAt(i);
    return out;
  };

  window.fleetDeviceStatus = async function () {
    try {
      const res = await fetch('/api/auth/device/status', { credentials: 'same-origin', cache: 'no-store' });
      if (!res.ok) return { device: false };
      return await res.json();
    } catch (_) { return { device: false }; }
  };

  window.refreshFleetSession = async function () {
    if (refreshPromise) return refreshPromise;
    const run = async () => {
      try {
        const res = await fetch('/api/auth/device/refresh', {
          method: 'POST', credentials: 'same-origin', cache: 'no-store',
          headers: { 'Content-Type': 'application/json' }, body: '{}',
        });
        return res.ok;
      } catch (_) { return false; }
    };
    refreshPromise = (navigator.locks && navigator.locks.request)
      ? navigator.locks.request('fleet-device-refresh', run)
      : run();
    try { return await refreshPromise; } finally { refreshPromise = null; }
  };

  function versionTuple(value) {
    const parts = String(value || '').split('.').map((part) => parseInt(part, 10) || 0);
    while (parts.length < 3) parts.push(0);
    return [parts[0], parts[1], parts[2]];
  }

  function versionIsNewer(remote, local) {
    const r = versionTuple(remote);
    const l = versionTuple(local);
    for (let i = 0; i < 3; i += 1) {
      if (r[i] > l[i]) return true;
      if (r[i] < l[i]) return false;
    }
    return false;
  }

  function metaVersion() {
    const meta = document.querySelector('meta[name="fleet-version"]');
    return meta ? String(meta.getAttribute('content') || '').trim() : '';
  }

  function isEditingOrModal() {
    if (document.hidden) return false;
    const active = document.activeElement;
    const editing = active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.tagName === 'SELECT' || active.isContentEditable);
    return Boolean(editing || document.querySelector('.modal-overlay:not(.hidden)'));
  }

  function reloadForUpdate() {
    if (reloadInProgress) return;
    reloadInProgress = true;
    window.location.reload();
  }

  function reloadForNewVersion(target) {
    if (reloadInProgress) return;
    const now = Date.now();
    let guard = null;
    try { guard = JSON.parse(sessionStorage.getItem('fleet-auto-reload') || 'null'); } catch (_) {}
    if (guard && guard.version === target && now - Number(guard.at || 0) < 60000) {
      // Never trap the browser in a reload loop if a proxy or cache serves an
      // older document than /api/version reports.
      versionPollDelay = 60000;
      pendingVersion = '';
      pendingSince = 0;
      return;
    }
    if (isEditingOrModal() && pendingSince && now - pendingSince < 15000) {
      versionPollDelay = 2000;
      return;
    }
    reloadInProgress = true;
    try { sessionStorage.setItem('fleet-auto-reload', JSON.stringify({ version: target, at: now })); } catch (_) {}
    const waiting = swRegistration && swRegistration.waiting;
    try { if (waiting) waiting.postMessage({ type: 'SKIP_WAITING' }); } catch (_) {}
    // Independent of the service worker: the document handler is network-first,
    // so a plain reload is enough once the Worker/KV has the new UI.
    setTimeout(() => window.location.reload(), waiting ? 250 : 20);
  }

  async function checkFleetVersion() {
    if (reloadInProgress) return;
    if (!loadedVersion) loadedVersion = metaVersion();
    versionPollDelay = VERSION_POLL_MS;
    try {
      const res = await fetch('/api/version', { credentials: 'same-origin', cache: 'no-store' });
      if (!res.ok) return;
      const data = await res.json().catch(() => ({}));
      const remote = String((data && data.version) || '').trim();
      if (!remote) return;
      if (!loadedVersion) {
        loadedVersion = remote;
        return;
      }
      if (versionIsNewer(remote, loadedVersion)) {
        if (pendingVersion !== remote) {
          pendingVersion = remote;
          pendingSince = Date.now();
        }
        reloadForNewVersion(remote);
        return;
      }
      pendingVersion = '';
      pendingSince = 0;
      try {
        const raw = sessionStorage.getItem('fleet-auto-reload');
        if (raw) {
          const guard = JSON.parse(raw);
          if (!versionIsNewer(remote, guard.version)) sessionStorage.removeItem('fleet-auto-reload');
        }
      } catch (_) { try { sessionStorage.removeItem('fleet-auto-reload'); } catch (__) {} }
    } catch (_) { /* offline or transient error */ }
  }

  function scheduleVersionCheck(delay) {
    clearTimeout(versionTimer);
    versionTimer = setTimeout(async () => {
      await checkFleetVersion();
      if (!reloadInProgress) scheduleVersionCheck(versionPollDelay);
    }, delay);
  }

  function checkVersionSoon() {
    if (reloadInProgress) return;
    clearTimeout(versionTimer);
    versionTimer = setTimeout(async () => {
      await checkFleetVersion();
      if (!reloadInProgress) scheduleVersionCheck(versionPollDelay);
    }, 0);
  }

  window.fleetCheckForUpdate = checkVersionSoon;

  function activateWaitingWhenSafe(registration) {
    if (!registration || !registration.waiting) return;
    const activate = () => {
      try {
        if (registration.waiting) {
          window.__fleetUpdateRequested = true;
          registration.waiting.postMessage({ type: 'SKIP_WAITING' });
        }
      } catch (_) {}
    };
    // No button required: wait briefly for a safe point, then activate anyway.
    setTimeout(activate, isEditingOrModal() ? 4000 : 500);
  }

  window.registerFleetServiceWorker = async function () {
    if (!('serviceWorker' in navigator)) return null;
    const hadController = Boolean(navigator.serviceWorker.controller);
    try {
      const registration = await navigator.serviceWorker.register('/sw.js', { scope: '/', updateViaCache: 'none' });
      swRegistration = registration;
      if (registration.waiting) activateWaitingWhenSafe(registration);
      registration.addEventListener('updatefound', () => {
        const installing = registration.installing;
        if (!installing) return;
        installing.addEventListener('statechange', () => {
          if (installing.state === 'installed' && navigator.serviceWorker.controller) {
            activateWaitingWhenSafe(registration);
          }
        });
      });
      navigator.serviceWorker.addEventListener('controllerchange', () => {
        // The first install takes control without forcing a reload; an update
        // that was explicitly requested always reloads once.
        if (!hadController && !window.__fleetUpdateRequested) return;
        reloadForUpdate();
      });
      navigator.serviceWorker.addEventListener('message', (event) => {
        const msg = event.data || {};
        if (msg.type === 'inbox-open-task' && msg.taskId && typeof openInboxTask === 'function') {
          openInboxTask(msg.taskId, msg.rev || 0);
        } else if (msg.type === 'inbox-focus-task' && msg.taskId && typeof focusInboxTask === 'function') {
          focusInboxTask(msg.taskId, msg.rev || 0);
        } else if (msg.type === 'inbox-refresh' && typeof refreshInbox === 'function') {
          refreshInbox();
        } else if (msg.type === 'inbox-badge' && typeof setFleetBadge === 'function') {
          setFleetBadge(msg.count || 0);
        }
      });
      // Periodically check for a new service worker while visible.
      setInterval(() => { if (!document.hidden) registration.update().catch(() => {}); }, 30 * 60 * 1000);
      return registration;
    } catch (_) {
      return null;
    }
  };

  window.initPwa = function () {
    if (window.__fleetPwaInitialized) {
      if (swRegistration) swRegistration.update().catch(() => {});
      checkVersionSoon();
      return;
    }
    window.__fleetPwaInitialized = true;
    window.fleetOriginalTitle = ORIGINAL_TITLE;
    loadedVersion = metaVersion();
    window.registerFleetServiceWorker();
    checkVersionSoon();
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) {
        if (swRegistration) swRegistration.update().catch(() => {});
        checkVersionSoon();
        if (typeof refreshInbox === 'function') refreshInbox();
      }
    });
    window.addEventListener('online', checkVersionSoon);
    window.addEventListener('pageshow', (event) => {
      checkVersionSoon();
      if (event.persisted && typeof refreshInbox === 'function') refreshInbox();
    });
    // A resumed app may have an expired 12h device session; refresh on resume
    // without logging the user out on transient network errors.
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && typeof window.fleetDeviceStatus === 'function') {
        window.fleetDeviceStatus().then((s) => { if (s.device) window.refreshFleetSession(); }).catch(() => {});
      }
    });
  };
})();
