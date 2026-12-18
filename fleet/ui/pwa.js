// PWA lifecycle, install prompt, service-worker update, and trusted-device refresh.
(function () {
  'use strict';
  let deferredInstallPrompt = null;
  let refreshPromise = null;
  let swRegistration = null;
  let reloadingForWorker = false;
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

  function reloadForUpdate() {
    if (reloadingForWorker) return;
    reloadingForWorker = true;
    // A plain reload is intentional: the old worker may still be waiting to
    // activate, while the network-first document handler already serves the
    // new Fleet UI.
    window.location.reload();
  }

  function requestUpdate(registration) {
    window.__fleetUpdateRequested = true;
    const waiting = registration && registration.waiting;
    try { if (waiting) waiting.postMessage({ type: 'SKIP_WAITING' }); } catch (_) {}
    // Never let a stuck waiting worker make the Reload button appear dead.
    setTimeout(reloadForUpdate, waiting ? 500 : 0);
  }

  function showUpdateBanner(registration) {
    let bar = document.getElementById('sw-update-banner');
    if (!bar) {
      bar = document.createElement('div');
      bar.id = 'sw-update-banner';
      bar.className = 'update-banner';
      bar.setAttribute('role', 'status');
      bar.style.position = 'fixed';
      bar.style.bottom = '12px';
      bar.style.left = '12px';
      bar.style.right = '12px';
      bar.style.zIndex = '95';
      bar.innerHTML = '<span>A new Fleet version is available.</span> ' +
        '<button class="btn btn-primary btn-sm" type="button" id="sw-update-btn">Reload</button>';
      document.body.appendChild(bar);
      document.getElementById('sw-update-btn').addEventListener('click', (event) => {
        event.preventDefault();
        requestUpdate(registration);
      });
    }
  }

  function activateWaitingWhenSafe(registration) {
    if (!registration || !registration.waiting) return;
    const active = document.activeElement;
    const editing = active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.isContentEditable);
    const modalOpen = Boolean(document.querySelector('.modal-overlay:not(.hidden)'));
    if (editing || modalOpen) { showUpdateBanner(registration); return; }
    // Safe point: no form focus or modal; keep a visible banner as a fallback.
    showUpdateBanner(registration);
    setTimeout(() => {
      const nowActive = document.activeElement;
      const nowEditing = nowActive && (nowActive.tagName === 'INPUT' || nowActive.tagName === 'TEXTAREA' || nowActive.isContentEditable);
      if (!nowEditing && !document.querySelector('.modal-overlay:not(.hidden)') && registration.waiting) {
        window.__fleetUpdateRequested = true;
        registration.waiting.postMessage({ type: 'SKIP_WAITING' });
      }
    }, 8000);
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
      return;
    }
    window.__fleetPwaInitialized = true;
    window.fleetOriginalTitle = ORIGINAL_TITLE;
    window.registerFleetServiceWorker();
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) {
        if (swRegistration) swRegistration.update().catch(() => {});
        if (typeof refreshInbox === 'function') refreshInbox();
      }
    });
    window.addEventListener('pageshow', (event) => {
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
