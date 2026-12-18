/* AgentControl Inbox bridge for the embedded OpenCode web UI.
 * Keeps presence/watch state same-origin and independent of Fleet cookies. */
(function () {
  'use strict';
  if (window.__agentcontrolInboxBridge) return;
  window.__agentcontrolInboxBridge = true;

  function b64url(value) {
    return btoa(value).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  // Capture and act on the session deep link before the OpenCode module boots
  // and replaces the URL with /new-session.
  var initialSession = '';
  var initialBase = '';
  try {
    var initialParams = new URLSearchParams(location.search);
    initialSession = initialParams.get('session') || '';
    initialBase = location.pathname.indexOf('/oc') === 0 ? '/oc' : '';
    if (initialSession && !/\/session\//.test(location.pathname)) {
      var initialTarget = initialBase + '/server/' + b64url(location.origin + initialBase) +
        '/session/' + encodeURIComponent(initialSession);
      location.replace(initialTarget);
      return;
    }
  } catch (_) {}

  var clientKey = 'agentcontrol.inbox.client';
  var clientId = '';
  try {
    clientId = localStorage.getItem(clientKey) || '';
    if (!clientId) {
      clientId = (crypto.randomUUID ? crypto.randomUUID() : 'c-' + Date.now() + '-' + Math.random().toString(36).slice(2));
      localStorage.setItem(clientKey, clientId);
    }
  } catch (_) {}

  var lastInteraction = Date.now();
  var lastSent = 0;
  var timer = null;

  // Chrome Custom Tabs / mobile browsers can make 100dvh/100svh taller than
  // the visible viewport while the top toolbar or keyboard is shown, clipping
  // the docked composer touch bar (+ / Send). Pin the shell to visualViewport.
  function syncViewportHeight() {
    var heights = [];
    if (window.visualViewport && window.visualViewport.height) heights.push(window.visualViewport.height);
    if (window.innerHeight) heights.push(window.innerHeight);
    var height = heights.length ? Math.min.apply(null, heights) : 0;
    if (height > 120) {
      document.documentElement.style.setProperty('--ac-viewport-height', Math.round(height) + 'px');
    }
  }
  try {
    var viewportStyle = document.createElement('style');
    viewportStyle.textContent =
      '.h-dvh{height:var(--ac-viewport-height,100svh)!important;min-height:0!important;max-height:var(--ac-viewport-height,100svh)!important;}' +
      '[data-slot="composer-touch-bar-mount"]{display:flex!important;visibility:visible!important;flex-shrink:0!important;}' +
      '[data-slot="composer-touch-bar"]{position:relative;z-index:2;flex-shrink:0!important;}';
    (document.head || document.documentElement).appendChild(viewportStyle);
  } catch (_) {}
  syncViewportHeight();
  window.addEventListener('resize', syncViewportHeight, { passive: true });
  window.addEventListener('orientationchange', function () { setTimeout(syncViewportHeight, 80); setTimeout(syncViewportHeight, 300); }, { passive: true });
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', syncViewportHeight, { passive: true });
  }

  function currentSession() {
    try {
      var params = new URLSearchParams(location.search);
      if (params.get('session')) return params.get('session');
      var match = location.pathname.match(/\/session\/([^/?#]+)/);
      return match ? decodeURIComponent(match[1]) : '';
    } catch (_) { return ''; }
  }

  function sendPresence(force) {
    var now = Date.now();
    if (!force && now - lastSent < 1000) return;
    lastSent = now;
    var payload = {
      clientId: clientId,
      visible: document.visibilityState === 'visible',
      focused: document.hasFocus ? document.hasFocus() : false,
      sessionId: currentSession(),
      lastInteractionAt: lastInteraction
    };
    try {
      fetch('/api/agent-inbox/bridge/presence', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        keepalive: true
      }).catch(function () {});
    } catch (_) {}
  }

  function touch() {
    lastInteraction = Date.now();
    sendPresence(false);
  }

  ['pointerdown', 'keydown', 'focus', 'visibilitychange', 'pageshow'].forEach(function (name) {
    window.addEventListener(name, function () { lastInteraction = Date.now(); sendPresence(false); }, { passive: true });
  });
  document.addEventListener('visibilitychange', function () {
    lastInteraction = Date.now();
    sendPresence(true);
    if (document.visibilityState === 'visible') {
      if (!timer) timer = setInterval(function () { sendPresence(true); }, 20000);
    } else if (timer) {
      clearInterval(timer); timer = null;
    }
  });
  if (document.visibilityState === 'visible') timer = setInterval(function () { sendPresence(true); }, 20000);
  sendPresence(true);

  // A session query parameter is a deep-link hint. The embedded app stores its
  // route under the same origin; navigate there only after it has booted.
  // Fallback for a late-loaded bridge on a page that still has the query.
  function openRequestedSession() {
    if (!initialSession || /\/session\//.test(location.pathname)) return;
    try {
      location.replace(initialBase + '/server/' + b64url(location.origin + initialBase) +
        '/session/' + encodeURIComponent(initialSession));
    } catch (_) {}
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', openRequestedSession, { once: true });
  } else {
    openRequestedSession();
  }
})();
