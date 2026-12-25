import {build} from 'esbuild';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';

const bundle = await build({
  stdin: {
    resolveDir: process.cwd(),
    contents: [
      "export * from './src/auth'",
      "export * from './src/device'",
      "export * from './src/inbox'",
      "export * from './src/webpush'",
      "export * from './src/inbox_store'",
      "export * from './src/registry'",
      "export {default as worker} from './src/index'",
    ].join(';'),
  },
  bundle: true, platform: 'node', format: 'esm', write: false,
});
const ac = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].contents).toString('base64'));

function makeDb() {
  const db = new DatabaseSync(':memory:');
  const migration = readFileSync('migrations/inbox/0001_inbox.sql', 'utf8');
  db.exec(migration);
  return {
    prepare(sql) {
      const wrap = (args = []) => ({
        args,
        bind(...next) { return wrap(next); },
        first() { return db.prepare(sql).get(...args); },
        all() { return { results: db.prepare(sql).all(...args) }; },
        run() { const r = db.prepare(sql).run(...args); return { meta: { changes: Number(r.changes || 0), last_row_id: r.lastInsertRowid } }; },
      });
      return wrap([]);
    },
    batch(stmts) {
      db.exec('BEGIN');
      try {
        const results = stmts.map((s) => s.run());
        db.exec('COMMIT');
        return results;
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    },
  };
}

function fixture() {
  const db = makeDb();
  const KV = new Map();
  const rawGet = KV.get.bind(KV);
  const rawDelete = KV.delete.bind(KV);
  KV.put = async (key, value) => { KV.set(key, value); };
  KV.get = async (key) => rawGet(key) ?? null;
  KV.delete = async (key) => { rawDelete(key); };
  const env = {
    KV, INBOX_DB: db, FLEET_PASSWORD: 'fixture-password',
    FLEET_ENC_KEY: Buffer.alloc(32, 7).toString('base64'),
    REGISTRY: 'kv', INBOX_PUBLIC_ORIGIN: 'https://fleet.example.com',
    VAPID_KID: 'test',
  };
  return env;
}

async function signedHeaders(secret, body, path = '/api/agent-inbox/v1/events', keyId = 'key_test', now = Date.now()) {
  const timestamp = String(Math.floor(now / 1000));
  const nonce = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString('base64url');
  const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body)))].map(b => b.toString(16).padStart(2, '0')).join('');
  const payload = ['POST', path, keyId, timestamp, nonce, digest].join('\n');
  const key = await crypto.subtle.importKey('raw', Buffer.from(secret, 'base64url'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload)));
  return {
    'Content-Type': 'application/json',
    'X-AC-Key-Id': keyId, 'X-AC-Timestamp': timestamp,
    'X-AC-Nonce': nonce, 'X-AC-Signature': Buffer.from(sig).toString('base64url'),
  };
}

async function pairSource(env, serverId = 'srv-1') {
  const secret = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
  const encrypted = await ac.protectSecret(secret, env);
  const now = Date.now();
  await env.INBOX_DB.prepare(
    `INSERT INTO sources(server_id,source_id,generation,key_id,encrypted_key,enabled,paused,last_seq,compat,last_error,created_at,updated_at)
     VALUES(?,?,1,?,?,1,0,0,'{}','',?,?)`,
  ).bind(serverId, 'src_test', 'key_test', encrypted, now, now).run();
  return secret;
}

const event = (seq, kind, extra = {}) => ({
  seq, id: `evt_${seq}`, provider: 'opencode', sessionId: 'ses_test',
  runId: 'run_1', projectRef: 'p_1', locationRef: 'loc_1', kind,
  at: 1797600000000 + seq * 1000, startedAt: 1797600000000, title: 'بررسی بکاپ', reason: null,
  ...extra,
});

test('Durable Object SQLite facade supports statements and batches', async () => {
  const sqlite = new DatabaseSync(':memory:');
  const fakeSql = {
    exec(sql, ...params) {
      const text = String(sql).trim();
      if (/^(select|with)\b/i.test(text)) {
        const rows = sqlite.prepare(text).all(...params);
        return { toArray: () => rows };
      }
      if (/^create\b/i.test(text)) {
        sqlite.exec(text);
        return { toArray: () => [] };
      }
      try { sqlite.prepare(text).run(...params); } catch (e) { throw e; }
      return { toArray: () => [] };
    },
  };
  const storage = { sql: fakeSql, transactionSync(fn) { sqlite.exec('BEGIN'); try { const r = fn(); sqlite.exec('COMMIT'); return r; } catch (e) { sqlite.exec('ROLLBACK'); throw e; } } };
  const ctx = { storage };
  const store = new ac.InboxStore(ctx, {});
  const namespace = { idFromName: () => 'id', get: () => ({ fetch: (url, init) => store.fetch(new Request(url, init)) }) };
  const db = ac.databaseFor({ INBOX_STORE: namespace });
  await db.prepare("INSERT INTO meta(key,value) VALUES(?,?)").bind('probe', 'ok').run();
  const row = await db.prepare("SELECT value FROM meta WHERE key=?").bind('probe').first();
  assert.equal(row.value, 'ok');
  const results = await db.batch([
    db.prepare("UPDATE meta SET value=? WHERE key=?").bind('ok2', 'probe'),
    db.prepare("INSERT INTO meta(key,value) VALUES(?,?)").bind('probe2', 'yes'),
  ]);
  assert.equal(results.length, 2);
  assert.equal((await db.prepare("SELECT value FROM meta WHERE key='probe'").first()).value, 'ok2');
});

test('per-chat push icon endpoint returns distinct valid PNGs', async () => {
  const env = fixture();
  const a = await ac.worker.fetch(new Request('https://fleet.example.com/inbox-icon.png?server=s1&session=ses_a'), env);
  const b = await ac.worker.fetch(new Request('https://fleet.example.com/inbox-icon.png?server=s1&session=ses_b'), env);
  assert.equal(a.status, 200);
  assert.equal(a.headers.get('content-type'), 'image/png');
  const ba = new Uint8Array(await a.arrayBuffer());
  const bb = new Uint8Array(await b.arrayBuffer());
  assert.deepEqual([...ba.slice(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  assert.notDeepEqual([...ba], [...bb]);
});

test('Python/TypeScript HMAC signature vector matches', async () => {
  const secret = Buffer.alloc(32, 1).toString('base64url');
  const body = JSON.stringify({ title: 'سلام' });
  const signature = await ac.signInboxRequest(secret, 'POST', '/api/agent-inbox/v1/events', 'key_1', '1700000000', 'nonce_1234567890', body);
  assert.equal(signature, 'H4Uhd5Kh1YtLFfkJEG1Uw0rbDwId3nQFN-Ot9tbiq9Q');
});

test('signed ingest, replay, gap, and inbox list/action', async () => {
  const env = fixture();
  const secret = await pairSource(env, 'server-a');
  const body = JSON.stringify({ v: 1, sourceId: 'src_test', generation: 1, events: [event(1, 'running')] });
  const headers = await signedHeaders(secret, body);
  let res = await ac.worker.fetch(new Request('https://fleet.example.com/api/agent-inbox/v1/events', { method: 'POST', headers, body }), env);
  assert.equal(res.status, 200);
  let data = await res.json();
  assert.equal(data.ackThrough, 1);
  // exact replay returns 200 without a second task
  const replay = await ac.worker.fetch(new Request('https://fleet.example.com/api/agent-inbox/v1/events', { method: 'POST', headers: { ...headers, 'X-AC-Nonce': Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString('base64url'), ...(await signedHeaders(secret, body)) }, body }), env);
  assert.equal(replay.status, 200);

  const readyBody = JSON.stringify({ v: 1, sourceId: 'src_test', generation: 1, events: [event(2, 'ready')] });
  res = await ac.worker.fetch(new Request('https://fleet.example.com/api/agent-inbox/v1/events', { method: 'POST', headers: await signedHeaders(secret, readyBody), body: readyBody }), env);
  assert.equal(res.status, 200);
  const gapBody = JSON.stringify({ v: 1, sourceId: 'src_test', generation: 1, events: [event(4, 'ready')] });
  res = await ac.worker.fetch(new Request('https://fleet.example.com/api/agent-inbox/v1/events', { method: 'POST', headers: await signedHeaders(secret, gapBody), body: gapBody }), env);
  assert.equal(res.status, 409);
  data = await res.json();
  assert.equal(data.expectedNext, 3);

  const auth = { 'X-Fleet-Password': 'fixture-password' };
  res = await ac.worker.fetch(new Request('https://fleet.example.com/api/fleet/inbox/tasks?view=open', { headers: auth }), env);
  assert.equal(res.status, 200);
  data = await res.json();
  assert.equal(data.items.length, 1);
  assert.equal(data.items[0].title, 'بررسی بکاپ');
  assert.equal(data.items[0].open, true);
  assert.equal(data.counts.open, 1);
  const id = data.items[0].id;
  res = await ac.worker.fetch(new Request(`https://fleet.example.com/api/fleet/inbox/tasks/${id}/action`, {
    method: 'POST', headers: { ...auth, Origin: 'https://fleet.example.com', 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'done', expectedRevision: data.items[0].revision, expectedAttentionRev: 1 }),
  }), env);
  assert.equal(res.status, 200);
  data = await res.json();
  assert.equal(data.task.done, true);
  res = await ac.worker.fetch(new Request('https://fleet.example.com/api/fleet/inbox/tasks?view=open', { headers: auth }), env);
  data = await res.json();
  assert.equal(data.items.length, 0);
});

test('Fleet source pairing verifies panel proof and stores encrypted key', async () => {
  const env = fixture();
  env.KV.set('servers', JSON.stringify({ servers: [{ id: 'server-pair', name: 'Pair', url: 'https://pair.example', password: '', addedAt: 1, credential: 'x', credentialType: 'panel-session' }] }));
  const res = await ac.sourcesApi(env, new Request('https://fleet.example.com/api/fleet/inbox/sources/server-pair/pair', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://fleet.example.com' }, body: '{}',
  }), new URL('https://fleet.example.com/api/fleet/inbox/sources/server-pair/pair'), async (_server, path, _method, body) => {
    assert.equal(path, '/api/agent-inbox/pair');
    const challenge = body.challenge;
    const raw = Buffer.from(body.secret, 'base64url');
    const proof = [...new Uint8Array(await crypto.subtle.sign('HMAC', await crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']), new TextEncoder().encode(challenge)))].map(b => b.toString(16).padStart(2, '0')).join('');
    return Response.json({ ok: true, proof });
  });
  if (res.status !== 200) assert.fail(`pair status ${res.status}: ${await res.text()}`);
  const data = await res.json();
  assert.equal(data.ok, true);
  const row = await env.INBOX_DB.prepare('SELECT * FROM sources WHERE server_id=?').bind('server-pair').first();
  assert.equal(row.source_id, data.sourceId);
  assert(row.encrypted_key.startsWith('enc:'));
});

test('trusted device login rotates and revokes refresh tokens', async () => {
  const env = fixture();
  const res = await ac.worker.fetch(new Request('https://fleet.example.com/api/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://fleet.example.com' },
    body: JSON.stringify({ password: 'fixture-password', remember_device: true, device_label: 'Phone' }),
  }), env);
  assert.equal(res.status, 200);
  const cookies = res.headers.getSetCookie();
  assert(cookies.some(c => c.startsWith('__Host-fleet_device_session=')));
  assert(cookies.some(c => c.startsWith('__Host-fleet_device_refresh=')));
  const refreshCookie = cookies.find(c => c.startsWith('__Host-fleet_device_refresh=')).split(';')[0];
  const r1 = await ac.worker.fetch(new Request('https://fleet.example.com/api/auth/device/refresh', {
    method: 'POST', headers: { Cookie: refreshCookie, Origin: 'https://fleet.example.com' },
  }), env);
  assert.equal(r1.status, 200);
  const newRefresh = r1.headers.getSetCookie().find(c => c.startsWith('__Host-fleet_device_refresh=')).split(';')[0];
  assert.notEqual(newRefresh, refreshCookie);
  // old refresh within grace returns the same replacement without branching
  const r2 = await ac.worker.fetch(new Request('https://fleet.example.com/api/auth/device/refresh', {
    method: 'POST', headers: { Cookie: refreshCookie, Origin: 'https://fleet.example.com' },
  }), env);
  assert.equal(r2.status, 200);
  assert(r2.headers.getSetCookie().some(c => c.startsWith(newRefresh + ';')));
  // device session cookie authorizes inbox API (use the latest rotated cookie)
  const session = r2.headers.getSetCookie().find(c => c.startsWith('__Host-fleet_device_session=')).split(';')[0];
  const tasks = await ac.worker.fetch(new Request('https://fleet.example.com/api/fleet/inbox/tasks', {
    headers: { Cookie: session, Origin: 'https://fleet.example.com' },
  }), env);
  assert.equal(tasks.status, 200);
  // revoke device
  const list = await (await ac.worker.fetch(new Request('https://fleet.example.com/api/fleet/inbox/devices', { headers: { Cookie: session } }), env)).json();
  assert.equal(list.devices.length, 1);
  const id = list.devices[0].id;
  const revoke = await ac.worker.fetch(new Request(`https://fleet.example.com/api/fleet/inbox/devices/${id}/revoke`, {
    method: 'POST', headers: { Cookie: session, Origin: 'https://fleet.example.com' },
  }), env);
  assert.equal(revoke.status, 200);
  const after = await ac.worker.fetch(new Request('https://fleet.example.com/api/fleet/inbox/tasks', { headers: { Cookie: session } }), env);
  assert.equal(after.status, 401);
});

test('smart dispatch delivers Web Push and never repeats after read/done', async () => {
  const env = fixture();
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const uaPub = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  const auth = crypto.getRandomValues(new Uint8Array(16));
  const vapid = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']);
  const vapidPub = new Uint8Array(await crypto.subtle.exportKey('raw', vapid.publicKey));
  const jwk = await crypto.subtle.exportKey('jwk', vapid.privateKey);
  env.VAPID_PUBLIC_KEY = Buffer.from(vapidPub).toString('base64url');
  env.VAPID_PRIVATE_KEY = jwk.d;
  env.VAPID_SUBJECT = 'mailto:test@example.com';
  const login = await ac.worker.fetch(new Request('https://fleet.example.com/api/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://fleet.example.com' },
    body: JSON.stringify({ password: 'fixture-password', remember_device: true, device_label: 'Phone' }),
  }), env);
  const deviceSession = login.headers.getSetCookie().find(c => c.startsWith('__Host-fleet_device_session=')).split(';')[0];
  const sub = {
    endpoint: 'https://fcm.googleapis.com/fcm/send/test',
    keys: { p256dh: Buffer.from(uaPub).toString('base64url'), auth: Buffer.from(auth).toString('base64url') },
  };
  const subRes = await ac.worker.fetch(new Request('https://fleet.example.com/api/fleet/inbox/push/subscribe', {
    method: 'POST', headers: { Cookie: deviceSession, Origin: 'https://fleet.example.com', 'Content-Type': 'application/json' },
    body: JSON.stringify({ subscription: sub }),
  }), env);
  assert.equal(subRes.status, 200, await subRes.text());
  const pushes = [];
  global.fetch = async (url, init) => { pushes.push({ url: String(url), init }); return new Response('', { status: 201 }); };
  const secret = await pairSource(env, 'server-push');
  const body = JSON.stringify({ v: 1, sourceId: 'src_test', generation: 1, events: [event(1, 'ready')] });
  const res = await ac.worker.fetch(new Request('https://fleet.example.com/api/agent-inbox/v1/events', {
    method: 'POST', headers: await signedHeaders(secret, body), body,
  }), env);
  assert.equal(res.status, 200);
  assert.equal(pushes.length, 1);
  assert.equal(pushes[0].url, sub.endpoint);
  assert.equal(pushes[0].init.redirect, 'manual');
  const authHeader = pushes[0].init.headers.Authorization;
  assert.match(authHeader, /^vapid t=/);
  const tasks = await (await ac.worker.fetch(new Request('https://fleet.example.com/api/fleet/inbox/tasks', { headers: { 'X-Fleet-Password': 'fixture-password' } }), env)).json();
  assert.equal(tasks.items.length, 1);
  const id = tasks.items[0].id;
  const rows = (await env.INBOX_DB.prepare('SELECT channel,purpose,due_at FROM deliveries WHERE task_id=?').bind(id).all()).results;
  assert(rows.some(r => r.channel === 'push' && r.purpose === 'notify'));
  assert(rows.some(r => r.channel === 'ntfy' && r.purpose === 'fallback' && r.due_at > Date.now()));
  // Reading the task cancels queued/delayed notifications and marks seen only.
  const read = await ac.worker.fetch(new Request(`https://fleet.example.com/api/fleet/inbox/tasks/${id}/action`, {
    method: 'POST', headers: { 'X-Fleet-Password': 'fixture-password', Origin: 'https://fleet.example.com', 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'read', expectedRevision: tasks.items[0].revision, expectedAttentionRev: 1 }),
  }), env);
  assert.equal(read.status, 200);
  const afterRead = await read.json();
  assert.equal(afterRead.task.unread, false);
  assert.equal(afterRead.task.done, false);
  assert.equal(afterRead.counts.open, 1);
  const ntfy = await env.INBOX_DB.prepare("SELECT state FROM deliveries WHERE task_id=? AND channel='ntfy'").bind(id).first();
  assert.equal(ntfy.state, 'cancelled');
});

test('ntfy channel test uses manual redirects and posts to HTTPS topic', async () => {
  const env = fixture();
  const headers = { 'X-Fleet-Password': 'fixture-password', Origin: 'https://fleet.example.com', 'Content-Type': 'application/json' };
  let saved = await ac.worker.fetch(new Request('https://fleet.example.com/api/fleet/inbox/channels', {
    method: 'PUT', headers, body: JSON.stringify({ ntfy: { enabled: true, url: 'https://ntfy.sh', topic: 'private_topic' } }),
  }), env);
  assert.equal(saved.status, 200, await saved.text());
  let captured;
  global.fetch = async (url, init) => { captured = { url: String(url), init }; return Response.json({}, { status: 200 }); };
  const res = await ac.worker.fetch(new Request('https://fleet.example.com/api/fleet/inbox/channels/test', {
    method: 'POST', headers, body: JSON.stringify({ channel: 'ntfy' }),
  }), env);
  assert.equal(res.status, 200, await res.text());
  assert.equal(captured.url, 'https://ntfy.sh/');
  assert.equal(captured.init.redirect, 'manual');
  assert.equal(captured.init.method, 'POST');
  const payload = JSON.parse(captured.init.body);
  assert.equal(payload.topic, 'private_topic');
  assert.equal(payload.title, 'AgentControl Fleet test');
});

test('ntfy relays through a paired panel to avoid Cloudflare egress rate limits', async () => {
  const env = fixture();
  await ac.saveServer(env, [{ id: 'srv-1', name: 'IR', url: 'https://panel.example.test', password: '', credential: 'ac_server_token', credentialType: 'token', addedAt: 1 }], 'srv-1', 'create');
  const headers = { 'X-Fleet-Password': 'fixture-password', Origin: 'https://fleet.example.com', 'Content-Type': 'application/json' };
  await ac.worker.fetch(new Request('https://fleet.example.com/api/fleet/inbox/channels', {
    method: 'PUT', headers, body: JSON.stringify({ ntfy: { enabled: true, url: 'https://ntfy.sh', topic: 'private_topic' } }),
  }), env);
  const calls = [];
  global.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return Response.json({ ok: true, retryable: false, code: 'delivered', status: 200 });
  };
  const res = await ac.worker.fetch(new Request('https://fleet.example.com/api/fleet/inbox/channels/test', {
    method: 'POST', headers, body: JSON.stringify({ channel: 'ntfy' }),
  }), env);
  assert.equal(res.status, 200, await res.text());
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://panel.example.test/api/agent-inbox/relay/ntfy');
  assert.equal(calls[0].init.headers['X-AgentControl-Token'], 'ac_server_token');
  const relayed = JSON.parse(calls[0].init.body);
  assert.equal(relayed.topic, 'private_topic');
  assert.equal(relayed.payload.title, 'AgentControl Fleet test');
});

test('web push encryption and VAPID request are valid', async () => {
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const uaPub = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  const auth = crypto.getRandomValues(new Uint8Array(16));
  const vapid = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']);
  const pub = new Uint8Array(await crypto.subtle.exportKey('raw', vapid.publicKey));
  const jwk = await crypto.subtle.exportKey('jwk', vapid.privateKey);
  const env = {
    VAPID_PUBLIC_KEY: Buffer.from(pub).toString('base64url'),
    VAPID_PRIVATE_KEY: jwk.d,
    VAPID_SUBJECT: 'mailto:test@example.com',
  };
  const record = { endpoint: 'https://fcm.googleapis.com/wp/test', keys: { p256dh: Buffer.from(uaPub).toString('base64url'), auth: Buffer.from(auth).toString('base64url') } };
  let captured;
  global.fetch = async (url, init) => {
    captured = { url, headers: init.headers, body: new Uint8Array(init.body) };
    return new Response('', { status: 201 });
  };
  const result = await ac.sendWebPush(record, { title: 'hi', body: 'سلام' }, env);
  assert.equal(result.ok, true);
  assert.equal(result.status, 201);
  assert.match(captured.headers.Authorization, /^vapid t=.*, k=/);
  assert.equal(captured.headers['Content-Encoding'], 'aes128gcm');
  assert(captured.body.length > 100);
  // Decrypt the aes128gcm body with the subscriber private key (RFC 8291).
  const body = captured.body;
  const salt = body.slice(0, 16);
  const idLen = body[20];
  const asPub = body.slice(21, 21 + idLen);
  const cipher = body.slice(21 + idLen);
  const serverPub = await crypto.subtle.importKey('raw', asPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: serverPub }, pair.privateKey, 256));
  const hk = async (ikm, s, info, len) => {
    const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
    return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: s, info }, key, len * 8));
  };
  const enc = new TextEncoder();
  const info = Buffer.concat([Buffer.from('WebPush: info\0'), Buffer.from(uaPub), Buffer.from(asPub)]);
  const ikm = await hk(shared, auth, info, 32);
  const cek = await hk(ikm, salt, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hk(ikm, salt, enc.encode('Content-Encoding: nonce\0'), 12);
  const aes = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['decrypt']);
  const plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce, tagLength: 128 }, aes, cipher));
  assert.equal(plain[plain.length - 1], 2);
  const decoded = JSON.parse(new TextDecoder().decode(plain.slice(0, -1)));
  assert.equal(decoded.title, 'hi');
  assert.equal(decoded.body, 'سلام');
});

test('Inbox compact projection ranks before pagination and keeps full cursor semantics', async () => {
  const env = fixture();
  const db = env.INBOX_DB;
  const now = 1797600000000;
  const add = async (id, opts) => {
    const o = { server_id: 'srv-a', provider: 'opencode', session_id: 'ses-' + id, project_ref: 'p_1', title: id, state: 'ready', revision: 1, attention_rev: 1, seen_rev: 0, done_rev: 0, pinned: 0, changed_at: now, ...opts };
    await db.prepare(
      `INSERT INTO tasks(id,server_id,provider,session_id,project_ref,location_ref,title,state,run_id,revision,attention_rev,seen_rev,done_rev,pinned,snooze_until,snoozed_at,muted,parent_task_id,started_at,changed_at,last_progress_at,reason_code,reason,last_request_id,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).bind(
      id, o.server_id, o.provider, o.session_id, o.project_ref, '', o.title, o.state, 'run', o.revision,
      o.attention_rev, o.seen_rev, o.done_rev, o.pinned, null, null, 0, null, now, o.changed_at, o.changed_at,
      o.state, '', '', now, now,
    ).run();
  };
  // Pinned is deliberately oldest and would be on a later full-view page.
  await add('t_pin', { pinned: 1, changed_at: 100, state: 'ready' });
  await add('t_perm', { changed_at: 500, state: 'permission' });
  await add('t_unread', { changed_at: 400, state: 'ready' });
  await add('t_ready', { changed_at: 300, state: 'ready', attention_rev: 1, seen_rev: 1 });
  await add('t_run', { changed_at: 600, state: 'running', attention_rev: 0 });
  await add('t_other', { server_id: 'srv-b', project_ref: 'p_2', changed_at: 200, state: 'ready' });
  const compact = await (await ac.listTasks(env, new URL('https://fleet.example.com/api/fleet/inbox/tasks?view=all&compact=1'))).json();
  assert.equal(compact.compact, true);
  assert.deepEqual(compact.items.map(i => i.id), ['t_pin', 't_perm']);
  assert.equal(compact.nextCursor, null);
  assert.deepEqual(compact.projects.sort(), ['p_1', 'p_2']);
  const first = await (await ac.listTasks(env, new URL('https://fleet.example.com/api/fleet/inbox/tasks?view=all&limit=2'))).json();
  assert.equal(first.compact, false);
  assert.deepEqual(first.items.map(i => i.id), ['t_pin', 't_run']);
  assert(first.nextCursor);
  const second = await (await ac.listTasks(env, new URL('https://fleet.example.com/api/fleet/inbox/tasks?view=all&limit=2&cursor=' + encodeURIComponent(first.nextCursor)))).json();
  assert(!second.items.some(i => first.items.some(j => j.id === i.id)));
  assert.deepEqual(second.items.map(i => i.id), ['t_perm', 't_unread']);
  const filtered = await (await ac.listTasks(env, new URL('https://fleet.example.com/api/fleet/inbox/tasks?view=all&state=permission&project=p_1'))).json();
  assert.deepEqual(filtered.items.map(i => i.id), ['t_perm']);
});

test('multi-user Inbox isolates tasks, actions, changes, preferences and quarantines unattributed events', async () => {
  const env = fixture();
  env.MULTIUSER = '1';
  const secret = await pairSource(env, 'server-mu');
  const ingest = async (seq, extra = {}) => {
    const body = JSON.stringify({ v: 1, sourceId: 'src_test', generation: 1, events: [event(seq, 'ready', extra)] });
    return ac.worker.fetch(new Request('https://fleet.example.com/api/agent-inbox/v1/events', { method: 'POST', headers: await signedHeaders(secret, body), body }), env);
  };
  assert.equal((await ingest(1, { sessionId: 'ses_a', owner_user_id: 'user-a', title: 'A private' })).status, 200);
  assert.equal((await ingest(2, { sessionId: 'ses_b', owner_user_id: 'user-b', title: 'B private' })).status, 200);
  assert.equal((await ingest(3, { sessionId: 'ses_unknown', owner_user_id: 'user-b', title: 'conflict' })).status, 200); // new session owner-b is valid
  assert.equal((await ingest(4, { sessionId: 'ses_a', owner_user_id: 'user-b', title: 'hijack' })).status, 200); // conflicting owner quarantined
  assert.equal((await ingest(5, { sessionId: 'ses_c', title: 'no owner' })).status, 200); // unknown owner quarantined
  const actorA = { userId: 'user-a', role: 'member', sessionId: 'sa', authEpoch: 1, scopeVersion: 1 };
  const actorB = { userId: 'user-b', role: 'member', sessionId: 'sb', authEpoch: 1, scopeVersion: 1 };
  const listFor = async (actor) => await (await ac.listTasks(env, new URL('https://fleet.example.com/api/fleet/inbox/tasks?view=all'), actor)).json();
  const a = await listFor(actorA), b = await listFor(actorB);
  assert.deepEqual(a.items.map(i => i.title), ['A private']);
  assert.deepEqual(b.items.map(i => i.title), ['conflict', 'B private']);
  assert.equal((await ac.changes(env, new URL('https://fleet.example.com/api/fleet/inbox/changes?after=0'), actorA)).status, 200);
  const changesA = await (await ac.changes(env, new URL('https://fleet.example.com/api/fleet/inbox/changes?after=0'), actorA)).json();
  assert(changesA.changed.every(i => i.serverId));
  assert.equal((await ac.getTask(env, a.items[0].id, new URL('https://fleet.example.com/api/fleet/inbox/tasks/x'), actorB)).status, 404);
  const actionB = await ac.taskAction(env, a.items[0].id, new Request('https://fleet.example.com/api/fleet/inbox/tasks/x/action', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://fleet.example.com' }, body: JSON.stringify({ action: 'done' }),
  }), actorB);
  assert.equal(actionB.status, 404);
  const actionA = await ac.taskAction(env, a.items[0].id, new Request('https://fleet.example.com/api/fleet/inbox/tasks/x/action', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://fleet.example.com' }, body: JSON.stringify({ action: 'read' }),
  }), actorA);
  assert.equal(actionA.status, 200);
  const prefReq = async (owner, scopeId) => ac.preferences(env, new Request('https://fleet.example.com/api/fleet/inbox/preferences', {
    method: 'PUT', headers: { 'Content-Type': 'application/json', Origin: 'https://fleet.example.com' },
    body: JSON.stringify({ scope: 'global', scopeId: '', channel: 'global', settings: { privacy: scopeId } }),
  }), new URL('https://fleet.example.com/api/fleet/inbox/preferences'), owner);
  assert.equal((await prefReq(actorA, 'chat')).status, 200);
  const prefA = await (await ac.preferences(env, new Request('https://fleet.example.com/api/fleet/inbox/preferences?scope=global&scopeId='), new URL('https://fleet.example.com/api/fleet/inbox/preferences'), actorA)).json();
  const prefB = await (await ac.preferences(env, new Request('https://fleet.example.com/api/fleet/inbox/preferences?scope=global&scopeId='), new URL('https://fleet.example.com/api/fleet/inbox/preferences'), actorB)).json();
  assert.equal(prefA.preferences.length, 1);
  assert.equal(prefB.preferences.length, 0);
  const unassigned = await env.INBOX_DB.prepare('SELECT * FROM unassigned_events ORDER BY seq').all();
  assert.deepEqual(unassigned.results.map(r => r.reason), ['owner_conflict', 'unknown_owner']);
  assert.equal((await env.INBOX_DB.prepare('SELECT last_seq FROM sources WHERE source_id=?').bind('src_test').first()).last_seq, 5);
});

test('bulk inbox actions mark all read, done and reopen with filters', async () => {
  const env = fixture();
  const secret = await pairSource(env, 'srv-bulk');
  const ingest = async (seq, extra = {}) => {
    const body = JSON.stringify({ v: 1, sourceId: 'src_test', generation: 1, events: [event(seq, 'ready', extra)] });
    return ac.worker.fetch(new Request('https://fleet.example.com/api/agent-inbox/v1/events', {
      method: 'POST', headers: await signedHeaders(secret, body), body,
    }), env);
  };
  assert.equal((await ingest(1, { sessionId: 'ses_bulk_a', title: 'Bulk A' })).status, 200);
  assert.equal((await ingest(2, { sessionId: 'ses_bulk_b', title: 'Bulk B' })).status, 200);
  const headers = { 'X-Fleet-Password': 'fixture-password', Origin: 'https://fleet.example.com', 'Content-Type': 'application/json' };
  const bulk = async (body) => {
    const res = await ac.worker.fetch(new Request('https://fleet.example.com/api/fleet/inbox/tasks/bulk', {
      method: 'POST', headers, body: JSON.stringify(body),
    }), env);
    return { status: res.status, data: await res.json() };
  };
  let out = await bulk({ action: 'read', filters: { view: 'all' }, requestId: 'r1' });
  assert.equal(out.status, 200);
  assert.equal(out.data.affected, 2);
  assert.equal(out.data.counts.unread, 0);
  assert.equal(out.data.counts.open, 2);
  out = await bulk({ action: 'done', filters: { view: 'open' }, requestId: 'r2' });
  assert.equal(out.status, 200);
  assert.equal(out.data.affected, 2);
  assert.equal(out.data.counts.open, 0);
  assert.equal(out.data.counts.done, 2);
  out = await bulk({ action: 'reopen', filters: { view: 'done' }, requestId: 'r3' });
  assert.equal(out.status, 200);
  assert.equal(out.data.affected, 2);
  assert.equal(out.data.counts.open, 2);
  assert.equal(out.data.counts.done, 0);
  // Filters restrict scope.
  out = await bulk({ action: 'unread', filters: { view: 'all', q: 'Bulk A' }, requestId: 'r4' });
  assert.equal(out.data.affected, 1);
  assert.equal(out.data.counts.unread, 1);
  out = await bulk({ action: 'read', filters: { view: 'all', q: 'Bulk A' }, requestId: 'r5' });
  assert.equal(out.data.affected, 1);
  assert.equal(out.data.counts.unread, 0);
});

test('inbox task retention removes tasks older than 10 days but keeps the latest one', async () => {
  const insertTask = async (env, id, at, extra = {}) => {
    await env.INBOX_DB.prepare(
      `INSERT INTO tasks(id,server_id,provider,session_id,project_ref,location_ref,title,state,run_id,revision,attention_rev,seen_rev,done_rev,pinned,snooze_until,snoozed_at,muted,parent_task_id,started_at,changed_at,last_progress_at,reason_code,reason,last_request_id,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).bind(
      id, 'srv-old', 'opencode', 'ses-' + id, 'p_old', '', id, 'ready', 'run', 1, 1, 0, 0, 0,
      null, null, 0, null, at, at, at, 'ready', '', '', at, at,
    ).run();
    await env.INBOX_DB.prepare("INSERT INTO task_runs(task_id,run_id,provider,state,started_at,changed_at,reason_code,reason) VALUES(?,?,?,?,?,?,?,?)")
      .bind(id, 'run', 'opencode', 'ready', at, at, 'ready', '').run();
    await env.INBOX_DB.prepare("INSERT INTO task_changes(task_id,server_id,kind,revision,attention_rev,at) VALUES(?,?,?,?,?,?)")
      .bind(id, 'srv-old', 'attention', 1, 1, at).run();
    await env.INBOX_DB.prepare("INSERT INTO deliveries(task_id,attention_rev,target_id,channel,purpose,due_at,state,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)")
      .bind(id, 1, 'ntfy', 'ntfy', 'notify', at, 'sent', at, at).run();
    await env.INBOX_DB.prepare("INSERT INTO events(id,source_id,generation,seq,task_id,run_id,kind,occurred_at,safe_json,hash,received_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)")
      .bind('evt-' + id, 'src-' + id, 1, 0, id, 'run', 'ready', at, '{}', '', at).run();
  };
  const day = 86400_000;
  const env = fixture();
  const now = Date.now();
  await insertTask(env, 'old_30', now - 30 * day, { seq: 1 });
  await insertTask(env, 'old_20', now - 20 * day, { seq: 2 });
  await insertTask(env, 'fresh_1', now - day, { seq: 3 });
  await ac.pruneInbox(env);
  let ids = (await env.INBOX_DB.prepare('SELECT id FROM tasks ORDER BY id').all()).results.map((r) => r.id);
  assert.deepEqual(ids, ['fresh_1']);
  for (const table of ['task_runs', 'task_changes', 'deliveries', 'events']) {
    const left = (await env.INBOX_DB.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE task_id=?`).bind('old_30').first()).n;
    assert.equal(Number(left), 0, table);
  }
  // If every task is older than the window, the single most recent one is retained.
  const env2 = fixture();
  await insertTask(env2, 'only_30', now - 30 * day, { seq: 1 });
  await insertTask(env2, 'only_12', now - 12 * day, { seq: 2 });
  await ac.pruneInbox(env2);
  ids = (await env2.INBOX_DB.prepare('SELECT id FROM tasks').all()).results.map((r) => r.id);
  assert.deepEqual(ids, ['only_12']);
});
