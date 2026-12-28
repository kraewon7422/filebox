// Small byte helpers shared by the core modules. No DOM: runs in browsers, workers and Node.

/** Read `len` bytes at `off` from a Blob (or File) as a Uint8Array. */
export async function readAt(blob, off, len) {
  const end = Math.min(blob.size, off + len);
  if (off >= end) return new Uint8Array(0);
  if (blob instanceof MemBlob) return blob.bytes.slice(off, end); // a copy, as from a real Blob
  return new Uint8Array(await blob.slice(off, end).arrayBuffer());
}

/**
 * Bytes already in memory that readers treat like a Blob (size, slice, arrayBuffer). v9.3: a tar decoded from
 * .tar.xz/.tar.gz stays here instead of going into the browser's blob store and back out one header at a time.
 */
export class MemBlob {
  constructor(bytes, type = '') { this.bytes = bytes; this.size = bytes.length; this.type = type; }
  slice(a = 0, b = this.size) {
    const n = this.size, c = v => Math.max(0, Math.min(n, v < 0 ? n + v : v));
    const s = c(a), e = Math.max(s, c(b));
    return new MemBlob(this.bytes.subarray(s, e));
  }
  async arrayBuffer() { return this.bytes.slice().buffer; }
}

export async function readAll(blob) {
  return new Uint8Array(await blob.arrayBuffer());
}

export const u16 = (b, o) => b[o] | (b[o + 1] << 8);
export const u32 = (b, o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
export const u64 = (b, o) => u32(b, o) + u32(b, o + 4) * 0x100000000;
export const be16 = (b, o) => (b[o] << 8) | b[o + 1];
export const be32 = (b, o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;

/** True if bytes at `off` equal the given byte array / ASCII string. */
export function startsWith(b, sig, off = 0) {
  if (typeof sig === 'string') sig = [...sig].map(c => c.charCodeAt(0));
  if (b.length < off + sig.length) return false;
  for (let i = 0; i < sig.length; i++) if (sig[i] !== null && b[off + i] !== sig[i]) return false;
  return true;
}

export function ascii(b, off, len) {
  let s = '';
  for (let i = off; i < Math.min(b.length, off + len); i++) s += String.fromCharCode(b[i]);
  return s;
}

/** Index of an ASCII/byte needle inside b, or -1. */
export function indexOf(b, needle, from = 0) {
  if (typeof needle === 'string') needle = Uint8Array.from([...needle].map(c => c.charCodeAt(0)));
  outer: for (let i = from; i <= b.length - needle.length; i++) {
    for (let j = 0; j < needle.length; j++) if (b[i + j] !== needle[j]) continue outer;
    return i;
  }
  return -1;
}

export function humanSize(n) {
  if (!Number.isFinite(n)) return '?';
  if (n < 1024) return `${n} B`;
  const u = ['KB', 'MB', 'GB', 'TB'];
  let i = -1;
  do { n /= 1024; i++; } while (n >= 1024 && i < u.length - 1);
  return `${n < 10 ? n.toFixed(1) : Math.round(n)} ${u[i]}`;
}

export function concat(chunks) {
  let n = 0;
  for (const c of chunks) n += c.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  return out;
}

/** CRC-32 (zip/png polynomial). Slicing-by-8: eight bytes per step, ~4× the byte-at-a-time loop. */
const CRC8 = (() => {
  const t = new Uint32Array(256 * 8);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  for (let n = 0; n < 256; n++) for (let k = 1; k < 8; k++) t[k * 256 + n] = (t[(k - 1) * 256 + n] >>> 8) ^ t[t[(k - 1) * 256 + n] & 0xFF];
  return t;
})();
const CRC_TABLE = CRC8.subarray(0, 256);
export function crc32(b, crc = 0) {
  crc = ~crc >>> 0;
  const T = CRC8, n = b.length;
  let i = 0;
  for (const end = n - 8; i <= end; i += 8) {
    const lo = (crc ^ (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24))) >>> 0;
    crc = T[1792 + (lo & 0xFF)] ^ T[1536 + ((lo >>> 8) & 0xFF)] ^ T[1280 + ((lo >>> 16) & 0xFF)] ^ T[1024 + (lo >>> 24)]
      ^ T[768 + b[i + 4]] ^ T[512 + b[i + 5]] ^ T[256 + b[i + 6]] ^ T[b[i + 7]];
  }
  for (; i < n; i++) crc = T[(crc ^ b[i]) & 0xFF] ^ (crc >>> 8);
  return ~crc >>> 0;
}
export { CRC_TABLE };

export async function sha256Hex(blobOrBytes) {
  const buf = blobOrBytes instanceof Uint8Array ? blobOrBytes : new Uint8Array(await blobOrBytes.arrayBuffer());
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', buf));
  return [...h].map(x => x.toString(16).padStart(2, '0')).join('');
}

/** Split "a/b/c.tar.gz" → {dir:'a/b/', base:'c.tar.gz', stem:'c', ext:'tar.gz'} (ext = last, or known double). */
export function splitName(path) {
  const slash = path.lastIndexOf('/');
  const dir = slash >= 0 ? path.slice(0, slash + 1) : '';
  const base = path.slice(slash + 1);
  const m = /\.(tar\.(?:gz|bz2|xz|zst)|[^.]+)$/i.exec(base);
  if (!m || m.index === 0) return { dir, base, stem: base, ext: '' };
  return { dir, base, stem: base.slice(0, m.index), ext: m[1].toLowerCase() };
}

export function withExt(name, ext) {
  const { dir, stem } = splitName(name);
  return `${dir}${stem}.${ext}`;
}
