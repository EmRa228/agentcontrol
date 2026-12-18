// RFC 8291/8292 Web Push + VAPID using only Web Crypto (Workers compatible).
export interface PushSubscriptionRecord {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

export interface PushEnv {
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  VAPID_SUBJECT?: string;
  VAPID_KID?: string;
}

export class PushConfigError extends Error {}
export class PushSubscriptionGone extends Error {}

function b64u(bytes: Uint8Array): string {
  let s = "";
  for (const byte of bytes) s += String.fromCharCode(byte);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function unb64u(value: string): Uint8Array {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(normalized + "=".repeat((4 - (normalized.length % 4)) % 4));
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}
function concat(...parts: Uint8Array[]): Uint8Array {
  const length = parts.reduce((n, part) => n + part.length, 0);
  const out = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}
function utf8(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}
async function hkdf(ikm: Uint8Array, salt: Uint8Array, info: Uint8Array, length: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: salt.buffer as ArrayBuffer, info: info.buffer as ArrayBuffer },
    key,
    length * 8,
  );
  return new Uint8Array(bits);
}

export function validatePushEndpoint(endpoint: string): URL {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new Error("push_endpoint_invalid");
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port && url.port !== "443") {
    throw new Error("push_endpoint_invalid");
  }
  const host = url.hostname.toLowerCase();
  const allowed =
    host === "fcm.googleapis.com" ||
    host === "updates.push.services.mozilla.com" ||
    host === "web.push.apple.com" ||
    host.endsWith(".push.apple.com") ||
    host.endsWith(".push.services.mozilla.com") ||
    host.endsWith(".notify.windows.com");
  if (!allowed) throw new Error("push_endpoint_not_allowed");
  return url;
}

export function vaultPublicKey(env: PushEnv): string {
  const key = (env.VAPID_PUBLIC_KEY || "").trim();
  if (!key) throw new PushConfigError("vapid_not_configured");
  const raw = unb64u(key);
  if (raw.length !== 65 || raw[0] !== 4) throw new PushConfigError("vapid_public_key_invalid");
  return key;
}

export function vaultConfigured(env: PushEnv): boolean {
  try {
    const pub = vaultPublicKey(env);
    const priv = unb64u((env.VAPID_PRIVATE_KEY || "").trim());
    return priv.length === 32 && Boolean(env.VAPID_SUBJECT || "mailto:admin@localhost");
  } catch {
    return false;
  }
}

async function vapidAuthorization(endpoint: string, env: PushEnv, now: number): Promise<string> {
  const publicKey = (env.VAPID_PUBLIC_KEY || "").trim();
  const privateRaw = unb64u((env.VAPID_PRIVATE_KEY || "").trim());
  const pubRaw = unb64u(publicKey);
  if (pubRaw.length !== 65 || pubRaw[0] !== 4 || privateRaw.length !== 32) {
    throw new PushConfigError("vapid_key_invalid");
  }
  const audience = new URL(endpoint).origin;
  const header = b64u(utf8(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = b64u(
    utf8(
      JSON.stringify({
        aud: audience,
        exp: Math.floor(now / 1000) + 12 * 3600,
        sub: env.VAPID_SUBJECT || "mailto:admin@localhost",
      }),
    ),
  );
  const signingInput = `${header}.${claims}`;
  const jwk: JsonWebKey = {
    kty: "EC",
    crv: "P-256",
    d: b64u(privateRaw),
    x: b64u(pubRaw.slice(1, 33)),
    y: b64u(pubRaw.slice(33, 65)),
    ext: false,
  };
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, utf8(signingInput));
  const jwt = `${signingInput}.${b64u(new Uint8Array(signature))}`;
  return `vapid t=${jwt}, k=${publicKey}`;
}

export async function encryptWebPush(
  subscription: PushSubscriptionRecord,
  payload: string,
): Promise<Uint8Array> {
  const uaPublic = unb64u(subscription.keys.p256dh);
  const authSecret = unb64u(subscription.keys.auth);
  if (uaPublic.length !== 65 || uaPublic[0] !== 4) throw new Error("push_p256dh_invalid");
  if (authSecret.length !== 16) throw new Error("push_auth_invalid");
  const serverKey = await crypto.subtle.importKey(
    "raw",
    uaPublic.buffer as ArrayBuffer,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );
  const ephemeral = (await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"],
  )) as CryptoKeyPair;
  const ecdhSecret = new Uint8Array(
    await (crypto.subtle.deriveBits as any)({ name: "ECDH", public: serverKey }, ephemeral.privateKey, 256),
  );
  const asPublic = new Uint8Array(await (crypto.subtle.exportKey as any)("raw", ephemeral.publicKey));
  const keyInfo = concat(utf8("WebPush: info"), new Uint8Array([0]), uaPublic, asPublic);
  const ikm = await hkdf(ecdhSecret, authSecret, keyInfo, 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(ikm, salt, concat(utf8("Content-Encoding: aes128gcm"), new Uint8Array([0])), 16);
  const nonce = await hkdf(ikm, salt, concat(utf8("Content-Encoding: nonce"), new Uint8Array([0])), 12);
  const aesKey = await crypto.subtle.importKey("raw", cek.buffer as ArrayBuffer, "AES-GCM", false, ["encrypt"]);
  const plaintext = concat(utf8(payload), new Uint8Array([2]));
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce.buffer as ArrayBuffer, tagLength: 128 }, aesKey, plaintext),
  );
  const rs = new Uint8Array(4);
  new DataView(rs.buffer).setUint32(0, 4096, false);
  return concat(salt, rs, new Uint8Array([asPublic.length]), asPublic, ciphertext);
}

export interface PushSendResult {
  ok: boolean;
  status: number;
  gone: boolean;
  retryable: boolean;
  code: string;
  detail?: string;
}

export async function sendWebPush(
  record: PushSubscriptionRecord,
  payload: Record<string, unknown>,
  env: PushEnv,
  options: { now?: number; ttl?: number; urgency?: "very-low" | "low" | "normal" | "high" } = {},
): Promise<PushSendResult> {
  const endpoint = validatePushEndpoint(record.endpoint);
  if (!vaultConfigured(env)) {
    return { ok: false, status: 0, gone: false, retryable: false, code: "vapid_not_configured" };
  }
  const now = options.now ?? Date.now();
  const body = await encryptWebPush(record, JSON.stringify(payload));
  const authorization = await vapidAuthorization(endpoint.href, env, now);
  const headers: Record<string, string> = {
    Authorization: authorization,
    TTL: String(Math.max(1, Math.floor(options.ttl ?? 300))),
    "Content-Encoding": "aes128gcm",
    "Content-Type": "application/octet-stream",
    Urgency: options.urgency || "normal",
  };
  let response: Response;
  try {
    response = await fetch(endpoint.href, {
      method: "POST",
      headers,
      body: body.buffer as ArrayBuffer,
      redirect: "manual",
      signal: AbortSignal.timeout(10000),
    });
  } catch (error) {
    return {
      ok: false, status: 0, gone: false, retryable: true, code: "network",
      detail: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
    };
  }
  const status = response.status;
  if (status >= 200 && status < 300) return { ok: true, status, gone: false, retryable: false, code: "delivered" };
  if (status >= 300 && status < 400) return { ok: false, status, gone: false, retryable: false, code: "redirect" };
  if (status === 404 || status === 410) return { ok: false, status, gone: true, retryable: false, code: "subscription_gone" };
  if (status === 401 || status === 403) return { ok: false, status, gone: false, retryable: false, code: "vapid_rejected" };
  if (status === 429 || status >= 500) return { ok: false, status, gone: false, retryable: true, code: `http_${status}` };
  return { ok: false, status, gone: false, retryable: false, code: `http_${status}` };
}
