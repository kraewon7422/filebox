// Own TAR reader (ustar / GNU / pax), random access over a Blob, raw name bytes for CP949 repair.
// libarchive's WASM build garbles non-UTF-8 tar names beyond repair, so tar never goes there.
import { readAt, ascii, concat } from './bytes.js';
import { decodeName } from './names.js';

const oct = (b, o, n) => {
  // GNU base-256 for big sizes
  if (b[o] & 0x80) { let v = 0; for (let i = 1; i < n; i++) v = v * 256 + b[o + i]; return v; }
  const s = ascii(b, o, n).replace(/\0.*$/, '').trim();
  return s ? parseInt(s, 8) : 0;
};
const cstr = (b, o, n) => { let e = o; while (e < o + n && b[e]) e++; return b.slice(o, e); };

export async function isTar(blob) {
  const h = await readAt(blob, 0, 512);
  if (h.length < 512) return false;
  if (ascii(h, 257, 5) === 'ustar') return true;
  // old v7 tar: verify checksum
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : h[i];
  return sum === oct(h, 148, 8) && sum > 256;
}

export async function readTar(blob) {
  const entries = [];
  let off = 0, longName = null, paxPath = null;
  for (let guard = 0; off + 512 <= blob.size && guard < 1e6; guard++) {
    const h = await readAt(blob, off, 512);
    if (h.every(x => x === 0)) break;
    const size = oct(h, 124, 12);
    if (!Number.isFinite(size) || size < 0) throw new Error('TAR 헤더가 손상됐어요.');
    const type = String.fromCharCode(h[156] || 48);
    const dataOff = off + 512;
    const next = dataOff + Math.ceil(size / 512) * 512;
    if (type === 'L') { longName = cstr(await readAt(blob, dataOff, size), 0, size); off = next; continue; }
    if (type === 'x') {
      const pax = new TextDecoder().decode(await readAt(blob, dataOff, size));
      const m = /\d+ path=([^\n]*)\n/.exec(pax);
      if (m) paxPath = m[1];
      off = next; continue;
    }
    if (type === 'g') { off = next; continue; }
    let raw = cstr(h, 0, 100);
    if (ascii(h, 257, 5) === 'ustar') {
      const prefix = cstr(h, 345, 155);
      if (prefix.length) raw = concat([prefix, Uint8Array.of(47), raw]);
    }
    if (longName) raw = longName;
    const dec = paxPath != null ? { name: paxPath.normalize('NFC'), encoding: 'utf-8', repaired: false } : decodeName(raw, false);
    longName = null; paxPath = null;
    const isDir = type === '5' || dec.name.endsWith('/');
    const isLink = type === '1' || type === '2';
    if (type === '0' || type === '\0' || type === '7' || isDir || isLink) {
      entries.push({
        path: dec.name, rawName: raw, encoding: dec.encoding, repaired: dec.repaired,
        usize: size, csize: size, offset: dataOff, isDir, isLink,
        linkTarget: isLink ? new TextDecoder().decode(cstr(h, 157, 100)) : null,
        mtime: new Date(oct(h, 136, 12) * 1000), method: 0, methodName: 'tar', encrypted: false,
      });
    }
    off = next;
  }
  return { entries, comment: '', overlaps: 0 };
}

export async function extractTarEntry(blob, e) {
  if (e.isDir || e.isLink) return new Uint8Array(0);
  return readAt(blob, e.offset, e.usize);
}
