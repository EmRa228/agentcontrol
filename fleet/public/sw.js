/* AgentControl Fleet service worker. No authenticated content is cached. */
const CACHE = 'fleet-shell-v1';
const SHELL = ['/', '/manifest.webmanifest', '/icons/icon-192.png', '/icons/icon-512.png', '/icons/apple-touch-icon.png'];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    // Only public static shell files; failures are ignored (e.g. icons missing).
    await Promise.all(SHELL.map((url) => cache.add(new Request(url, { cache: 'reload' })).catch(() => {})));
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) {
      if (key !== CACHE && key.startsWith('fleet-')) await caches.delete(key);
    }
    await self.clients.claim();
  })());
});

self.addEventListener('message', (event) => {
  const data = event.data || {};
  if (data.type === 'SKIP_WAITING') self.skipWaiting();
  if (data.type === 'CLEAR_NOTIFICATIONS') {
    event.waitUntil(self.registration.getNotifications().then((items) => items.forEach((n) => n.close())));
  }
  if (data.type === 'SET_BADGE' && 'setAppBadge' in self.navigator) {
    event.waitUntil((data.count > 0 ? self.navigator.setAppBadge(data.count) : self.navigator.clearAppBadge()).catch(() => {}));
  }
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return; // POST and API are always network-only.
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  const path = url.pathname;
  if (path.startsWith('/api/') || path.startsWith('/oc/') || path === '/oc' ||
      path === '/sw.js' || path === '/manifest.webmanifest' || path === '/version.json' ||
      path.startsWith('/auth/') || path.startsWith('/gate') || path.startsWith('/static/')) {
    // panel/static is not used by Fleet; skip it to avoid caching unrelated responses.
    if (path.startsWith('/static/')) return;
    return;
  }
  const destination = request.destination || '';
  const cacheable = path.startsWith('/icons/') || path === '/manifest.webmanifest';
  if (cacheable) {
    event.respondWith((async () => {
      const cached = await caches.match(request);
      if (cached) return cached;
      const response = await fetch(request);
      if (response.ok && !response.headers.get('set-cookie')) {
        const cache = await caches.open(CACHE);
        cache.put(request, response.clone()).catch(() => {});
      }
      return response;
    })());
    return;
  }
  if (destination === 'document' || request.mode === 'navigate') {
    // Network-first: stale authenticated HTML is never served as fresh.
    event.respondWith((async () => {
      try {
        const response = await fetch(request);
        if (response.ok && !response.headers.get('set-cookie') && !path.startsWith('/api/')) {
          const cache = await caches.open(CACHE);
          // Offline shell has no per-user data; Fleet HTML itself is same for all sessions.
          cache.put('/offline-shell', response.clone()).catch(() => {});
        }
        return response;
      } catch (_) {
        return new Response(
          '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>AgentControl Fleet — offline</title><style>body{font-family:system-ui;background:#0b0d12;color:#eef1f6;padding:24px}a{color:#5b8cff}</style></head><body><h1>AgentControl Fleet is offline</h1><p>Your tasks are still stored on the server. Reconnect and open Fleet again; no offline data is cached.</p><button onclick="location.reload()">Retry</button></body></html>',
          { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } },
        );
      }
    })());
    return;
  }
});

self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch (_) {}
  const title = data.title || 'AgentControl Fleet';
  const body = data.body || 'یک به‌روزرسانی جدید آماده است';
  const taskId = data.taskId || null;
  const rev = data.rev || 0;
  const openUrl = data.url || (taskId ? `/?inboxTask=${encodeURIComponent(taskId)}&rev=${encodeURIComponent(rev)}&intent=open` : '/');
  const notification = self.registration.showNotification(title, {
    body,
    tag: data.tag || (taskId ? `task-${taskId}` : 'agentcontrol'),
    renotify: true,
    requireInteraction: Boolean(data.priority === 'high'),
    silent: data.sound === false,
    icon: data.icon ? new URL(data.icon, self.location.origin).href : '/icons/icon-192.png',
    badge: data.badge
      ? new URL(data.badge, self.location.origin).href
      : (data.icon ? new URL(data.icon, self.location.origin).href : '/icons/icon-192.png'),
    data: { v: 1, taskId, rev, intent: 'open', url: openUrl, serverName: data.serverName || '' },
    actions: taskId ? [
      { action: 'open', title: 'Open chat' },
      { action: 'inbox', title: 'Open Fleet' },
      { action: 'done', title: 'Done' },
    ] : [{ action: 'open', title: 'Open Fleet' }],
  }).then(async () => {
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of clients) {
      try { client.postMessage({ type: 'inbox-refresh' }); } catch (_) {}
    }
  });
  event.waitUntil(notification);
});

async function postAction(taskId, action, extra) {
  if (!taskId) return false;
  try {
    const res = await fetch(`/api/fleet/inbox/tasks/${encodeURIComponent(taskId)}/action`, {
      method: 'POST', credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, requestId: crypto.randomUUID ? crypto.randomUUID().replaceAll('-', '') : String(Date.now()), ...(extra || {}) }),
    });
    return res.ok;
  } catch (_) { return false; }
}

self.addEventListener('notificationclick', (event) => {
  const notification = event.notification;
  const data = notification.data || {};
  const action = event.action || 'open';
  notification.close();
  const origin = self.location.origin;
  const target = data.url && /^https?:\/\//.test(data.url)
    ? data.url
    : origin + (data.url && data.url.startsWith('/') ? data.url : '/');
  const inboxTarget = data.taskId
    ? `${origin}/?inboxTask=${encodeURIComponent(data.taskId)}&rev=${encodeURIComponent(data.rev || 0)}&intent=inbox`
    : origin + '/';
  event.waitUntil((async () => {
    if (action === 'done' && data.taskId) {
      const ok = await postAction(data.taskId, 'done', { expectedAttentionRev: data.rev, expectedRevision: undefined });
      if (ok) return;
      // If the device session needs a fresh sign-in, fall back to the Fleet page.
    }
    if (action === 'snooze' && data.taskId) {
      await postAction(data.taskId, 'snooze', { until: Date.now() + 3600000, expectedAttentionRev: data.rev });
      return;
    }
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const client = clients.find((c) => c.url.startsWith(origin)) || clients[0];
    if (client) {
      try {
        await client.focus();
        if (action === 'inbox') {
          client.postMessage({ type: 'inbox-focus-task', taskId: data.taskId, rev: data.rev || 0 });
          return;
        }
        client.postMessage({ type: 'inbox-open-task', taskId: data.taskId, rev: data.rev || 0 });
        return;
      } catch (_) {}
    }
    await self.clients.openWindow(action === 'inbox' ? inboxTarget : target);
  })());
});

self.addEventListener('notificationclose', () => {
  // Dismissing an OS notification is intentionally not a task action.
});

self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil((async () => {
    try {
      const keyRes = await fetch('/api/fleet/inbox/push/vapid-public-key', { credentials: 'include' });
      if (!keyRes.ok) return;
      const { publicKey } = await keyRes.json();
      const padding = '='.repeat((4 - publicKey.length % 4) % 4);
      const raw = atob((publicKey + padding).replace(/-/g, '+').replace(/_/g, '/'));
      const appKey = new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i += 1) appKey[i] = raw.charCodeAt(i);
      const sub = await self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: appKey });
      await fetch('/api/fleet/inbox/push/subscribe', {
        method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ subscription: sub.toJSON() }),
      });
    } catch (_) {}
  })());
});
