// Encoding helpers for painting together: fill masks as deflated bit sets, and the
// binary frames that carry a painting from one device to another.

const hasCompression = typeof CompressionStream === 'function' && typeof DecompressionStream === 'function';

async function pipe(bytes: Uint8Array, stream: CompressionStream | DecompressionStream): Promise<Uint8Array> {
  const out = new Blob([bytes as BlobPart]).stream().pipeThrough(stream);
  return new Uint8Array(await new Response(out).arrayBuffer());
}

function toBase64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

function fromBase64(b64: string): Uint8Array {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

/** A fill area as it travels: the bounding box of the 1s in a w×h 0/1 mask and its bits, deflated. */
export interface PackedMask { w: number; h: number; x0: number; y0: number; x1: number; y1: number; z: boolean; b: string }

export async function packMask(mask: Uint8Array, w: number, h: number): Promise<PackedMask> {
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (!mask[y * w + x]) continue;
    if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
  }
  if (x1 < 0) return { w, h, x0: 0, y0: 0, x1: 0, y1: 0, z: false, b: '' };
  x1++; y1++;
  const bw = x1 - x0, bits = new Uint8Array(Math.ceil((bw * (y1 - y0)) / 8));
  let i = 0;
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++, i++) if (mask[y * w + x]) bits[i >> 3] |= 1 << (i & 7);
  const z = hasCompression;
  return { w, h, x0, y0, x1, y1, z, b: toBase64(z ? await pipe(bits, new CompressionStream('deflate-raw')) : bits) };
}

export async function unpackMask(p: PackedMask): Promise<Uint8Array> {
  const mask = new Uint8Array(p.w * p.h);
  if (!p.b) return mask;
  const raw = fromBase64(p.b);
  const bits = p.z ? await pipe(raw, new DecompressionStream('deflate-raw')) : raw;
  let i = 0;
  for (let y = p.y0; y < p.y1; y++) for (let x = p.x0; x < p.x1; x++, i++) if (bits[i >> 3] & (1 << (i & 7))) mask[y * p.w + x] = 1;
  return mask;
}

/** [u32 header length][header JSON][payload], as the relay forwards binary messages. */
export function binaryFrame(header: object, payload: Uint8Array): ArrayBuffer {
  const head = new TextEncoder().encode(JSON.stringify(header));
  const out = new Uint8Array(4 + head.length + payload.length);
  new DataView(out.buffer).setUint32(0, head.length, true);
  out.set(head, 4);
  out.set(payload, 4 + head.length);
  return out.buffer;
}

export function readBinaryFrame<T>(data: ArrayBuffer): { header: T; payload: Uint8Array } | null {
  if (data.byteLength < 4) return null;
  const len = new DataView(data).getUint32(0, true);
  try {
    const header = JSON.parse(new TextDecoder().decode(new Uint8Array(data, 4, len))) as T;
    return { header, payload: new Uint8Array(data, 4 + len) };
  } catch { return null; }
}

/**
 * Half-float paint layers made small for the network: values too faint to see become 0,
 * the 3 lowest mantissa bits go (under 1%), each value is stored as the difference from
 * the same channel of the texel before (washes are smooth, so these are small), and the
 * two bytes of every value are split into planes so the deflate after this finds long
 * runs. `ch` is the layer's channel count. Same length in and out.
 */
export function shrinkLayer(src: Uint16Array, ch: number): Uint16Array {
  const n = src.length, bytes = new Uint8Array(n * 2);
  const prev = new Uint16Array(ch);
  for (let i = 0; i < n; i++) {
    let v = src[i];
    v = (v & 0x7fff) < 0x0690 ? 0 : v & 0xfff8;   // |v| < ~1e-4: nothing there
    const c = i % ch, d = (v - prev[c]) & 0xffff;
    prev[c] = v;
    bytes[i] = d & 0xff;
    bytes[n + i] = d >> 8;
  }
  return new Uint16Array(bytes.buffer);
}

export function growLayer(src: Uint16Array, ch: number): Uint16Array {
  const n = src.length, bytes = new Uint8Array(src.buffer, src.byteOffset, n * 2), out = new Uint16Array(n);
  const prev = new Uint16Array(ch);
  for (let i = 0; i < n; i++) {
    const c = i % ch, v = (prev[c] + (bytes[i] | (bytes[n + i] << 8))) & 0xffff;
    out[i] = prev[c] = v;
  }
  return out;
}
