// RFC 6238 TOTP verification (SHA-1, 6 digits, 30 s step) using WebCrypto only.

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32Decode(input: string): Uint8Array {
  const clean = (input || "").toUpperCase().replace(/[\s=-]/g, "");
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const char of clean) {
    const idx = ALPHABET.indexOf(char);
    if (idx < 0) throw new Error("invalid base32 character");
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return new Uint8Array(out);
}

async function hmacSha1(keyBytes: Uint8Array, message: Uint8Array): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    "raw",
    keyBytes as unknown as ArrayBuffer,
    { name: "HMAC", hash: "SHA-1" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, message as unknown as ArrayBuffer);
  return new Uint8Array(sig);
}

export function messageForStep(step: number): Uint8Array {
  const counter = Math.floor(step);
  const message = new Uint8Array(8);
  let value = counter;
  for (let i = 7; i >= 0; i -= 1) {
    message[i] = value & 0xff;
    value = Math.floor(value / 256);
  }
  return message;
}

/** Verify a code and return the matched time step (for replay protection). */
export async function verifyTotpStep(secret: string, code: string, now = Date.now()): Promise<number | null> {
  const cleaned = (code || "").replace(/\D/g, "");
  if (!secret || cleaned.length !== 6) return null;
  let keyBytes: Uint8Array;
  try {
    keyBytes = base32Decode(secret);
  } catch {
    return null;
  }
  if (!keyBytes.length) return null;
  const step = Math.floor(now / 1000 / 30);
  for (const delta of [0, -1, 1]) {
    const current = step + delta;
    const mac = await hmacSha1(keyBytes, messageForStep(current));
    const offset = mac[mac.length - 1] & 0x0f;
    const binary =
      ((mac[offset] & 0x7f) << 24) |
      ((mac[offset + 1] & 0xff) << 16) |
      ((mac[offset + 2] & 0xff) << 8) |
      (mac[offset + 3] & 0xff);
    if (String(binary % 1_000_000).padStart(6, "0") === cleaned) return current;
  }
  return null;
}

/** Verify a 6-digit code against the secret within ±1 time step (30 s each). */
export async function verifyTotpCode(secret: string, code: string, now = Date.now()): Promise<boolean> {
  return (await verifyTotpStep(secret, code, now)) !== null;
}

export function generateTotpSecret(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(20));
  let output = "";
  let bits = 0;
  let value = 0;
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) output += ALPHABET[(value << (5 - bits)) & 31];
  return output;
}

export function provisioningUri(secret: string, account: string, issuer = "AgentControl Fleet"): string {
  const label = encodeURIComponent(`${issuer}:${account || "fleet"}`);
  const params = new URLSearchParams({ secret, issuer, algorithm: "SHA1", digits: "6", period: "30" });
  return `otpauth://totp/${label}?${params.toString()}`;
}
