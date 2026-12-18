// Deterministic per-chat PNG notification icon (no external dependencies).
function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc ^= bytes[i];
    for (let k = 0; k < 8; k += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function adler32(bytes: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; i += 1) {
    a = (a + bytes[i]) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}
function be32(value: number): Uint8Array {
  return new Uint8Array([(value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255]);
}
function chunk(type: string, data: Uint8Array): Uint8Array {
  const typeBytes = new TextEncoder().encode(type);
  const body = new Uint8Array(typeBytes.length + data.length);
  body.set(typeBytes, 0);
  body.set(data, typeBytes.length);
  const out = new Uint8Array(4 + body.length + 4);
  out.set(be32(data.length), 0);
  out.set(body, 4);
  out.set(be32(crc32(body)), 4 + body.length);
  return out;
}
function zlibStored(raw: Uint8Array): Uint8Array {
  const blocks: Uint8Array[] = [];
  let offset = 0;
  const max = 65535;
  while (offset < raw.length) {
    const len = Math.min(max, raw.length - offset);
    const final = offset + len >= raw.length;
    const header = new Uint8Array(5);
    header[0] = final ? 1 : 0;
    header[1] = len & 255;
    header[2] = (len >>> 8) & 255;
    header[3] = (~len) & 255;
    header[4] = ((~len) >>> 8) & 255;
    const block = new Uint8Array(5 + len);
    block.set(header, 0);
    block.set(raw.subarray(offset, offset + len), 5);
    blocks.push(block);
    offset += len;
  }
  const total = 2 + blocks.reduce((sum, b) => sum + b.length, 0) + 4;
  const out = new Uint8Array(total);
  let pos = 0;
  out[pos++] = 0x78;
  out[pos++] = 0x01;
  for (const block of blocks) {
    out.set(block, pos);
    pos += block.length;
  }
  out.set(be32(adler32(raw)), pos);
  return out;
}
function hashSeed(value: string): number {
  let h = 2166136261;
  for (let i = 0; i < value.length; i += 1) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}
function hsl(h: number, s: number, l: number): [number, number, number] {
  const a = s * Math.min(l, 1 - l);
  const f = (n: number) => {
    const k = (n + h / 30) % 12;
    return Math.round(255 * (l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))));
  };
  return [f(0), f(8), f(4)];
}

export function renderInboxIcon(server: string, session: string): Uint8Array {
  const size = 96;
  const seed = hashSeed(`${server}\u0000${session}`);
  const hue = seed % 360;
  const bg = hsl(hue, 0.62, 0.46);
  const accent = hsl((hue + 42) % 360, 0.72, 0.64);
  const [r, g, b] = bg;
  const raw = new Uint8Array(size * (1 + size * 4));
  const bubbleLeft = 18 + (seed % 7);
  const bubbleTop = 22 + ((seed >>> 4) % 7);
  const bubbleRight = 78;
  const bubbleBottom = 66 + ((seed >>> 8) % 5);
  const radius = 13;
  const dot = 5 + ((seed >>> 12) % 5);
  for (let y = 0; y < size; y += 1) {
    const row = y * (1 + size * 4);
    raw[row] = 0;
    for (let x = 0; x < size; x += 1) {
      let rr = r, gg = g, bb = b;
      const p = row + 1 + x * 4;
      // A simple chat bubble + tail; color and position vary by chat/session.
      const cx = Math.min(Math.max(x, bubbleLeft + radius), bubbleRight - radius);
      const cy = Math.min(Math.max(y, bubbleTop + radius), bubbleBottom - radius);
      const inBubble = (x - cx) ** 2 + (y - cy) ** 2 <= radius * radius;
      const inTail = x >= bubbleLeft + 12 && x <= bubbleLeft + 32 && y > bubbleBottom - 3
        && y <= bubbleBottom + 19 && (x - bubbleLeft - 12) <= (bubbleBottom + 19 - y) * 2;
      if (inBubble || inTail) {
        rr = 244; gg = 247; bb = 252;
      } else if ((x - (bubbleRight - 10)) ** 2 + (y - (bubbleTop + 6)) ** 2 <= dot * dot) {
        [rr, gg, bb] = accent;
      } else if (y > size - 9) {
        rr = Math.max(0, r - 18); gg = Math.max(0, g - 18); bb = Math.max(0, b - 18);
      }
      raw[p] = rr; raw[p + 1] = gg; raw[p + 2] = bb; raw[p + 3] = 255;
    }
  }
  const ihdr = new Uint8Array(13);
  ihdr.set(be32(size), 0);
  ihdr.set(be32(size), 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const signature = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const parts = [signature, chunk("IHDR", ihdr), chunk("IDAT", zlibStored(raw)), chunk("IEND", new Uint8Array())];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let pos = 0;
  for (const part of parts) { out.set(part, pos); pos += part.length; }
  return out;
}

export function inboxIconResponse(url: URL): Response {
  const server = (url.searchParams.get("server") || "").slice(0, 200);
  const session = (url.searchParams.get("session") || "").slice(0, 200);
  const png = renderInboxIcon(server, session);
  return new Response(png.buffer as ArrayBuffer, {
    status: 200,
    headers: {
      "content-type": "image/png",
      "cache-control": "public, max-age=86400, immutable",
    },
  });
}
