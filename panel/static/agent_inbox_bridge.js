/* AgentControl Inbox bridge for the embedded OpenCode web UI.
 * Keeps presence/watch state same-origin and independent of Fleet cookies. */
(function () {
  'use strict';
  if (window.__agentcontrolInboxBridge) return;
  window.__agentcontrolInboxBridge = true;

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
  function b64url(value) {
    return btoa(value).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  function openRequestedSession() {
    var params;
    try { params = new URLSearchParams(location.search); } catch (_) { return; }
    var sessionId = params.get('session');
    if (!sessionId || /\/session\//.test(location.pathname)) return;
    var directory = params.get('directory') || '';
    // OpenCode V2 encodes the current server URL (origin + base path without
    // trailing slash) as its /server/:serverKey route parameter.
    var base = location.origin + (location.pathname.indexOf('/oc') === 0 ? '/oc' : '');
    var key = b64url(base);
    if (key) {
      var target = (location.pathname.indexOf('/oc') === 0 ? '/oc' : '') +
        '/server/' + key + '/session/' + encodeURIComponent(sessionId);
      if (location.pathname + location.search !== target) {
        window.location.replace(target);
        return;
      }
    }
    if (directory) {
      var clean = new URL(location.href);
      clean.searchParams.delete('session');
      try { history.replaceState(history.state, '', clean.pathname + clean.search); } catch (_) {}
    }
  }
  setTimeout(openRequestedSession, 600);
})();
