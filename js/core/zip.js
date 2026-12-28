// Own ZIP reader: random-access over a Blob (never loads the whole archive), raw name bytes
// (for CP949 repair), ZIP64, ZipCrypto passwords, and overlap detection for zip bombs.
// Methods 0 (store) and 8 (deflate) are handled here; anything else is reported as
// `needsFallback` so the caller can hand the archive to libarchive.
import { readAt, u16, u32, u64, crc32, CRC_TABLE, concat } from './bytes.js';
import { decodeName } from './names.js';
import { poolAvailable, deflateFiles, WorkerLost } from '../lib/inflate-pool.js';


export class ZipError extends Error {}
export class PasswordError extends ZipError {}

const SIG_EOCD = 0x06054b50, SIG_EOCD64 = 0x06064b50, SIG_LOC64 = 0x07064b50;
const SIG_CEN = 0x02014b50, SIG_LOC = 0x04034b50;
const METHODS = { 0: 'store', 8: 'deflate', 9: 'deflate64', 12: 'bzip2', 14: 'lzma', 93: 'zstd', 95: 'xz', 98: 'ppmd', 99: 'aes' };

/** Quick check: does the blob end with a ZIP end-of-central-directory record? */
export async function isZip(blob) {
  try { await findEocd(blob); return true; } catch { return false; }
}

async function findEocd(blob) {
  const tailLen = Math.min(blob.size, 65557 + 22);
  const tail = await readAt(blob, blob.size - tailLen, tailLen);
  for (let i = tail.length - 22; i >= 0; i--) {
    if (u32(tail, i) === SIG_EOCD) {
      const commentLen = u16(tail, i + 20);
      if (i + 22 + commentLen <= tail.length) return { tail, i, base: blob.size - tailLen };
    }
  }
  throw new ZipError('ZIP 끝 정보(EOCD)를 찾지 못했어요. 파일이 잘렸거나 zip이 아니에요.');
}

/**
 * List entries without extracting.
 * @returns {Promise<{entries: object[], comment: string, zip64: boolean, overlaps: number}>}
 */
export async function readZip(blob) {
  const { tail, i } = await findEocd(blob);
  let count = u16(tail, i + 10);
  let cdSize = u32(tail, i + 12);
  let cdOff = u32(tail, i + 16);
  const commentLen = u16(tail, i + 20);
  const comment = decodeName(tail.subarray(i + 22, i + 22 + commentLen)).name;
  let zip64 = false;
  if (count === 0xFFFF || cdSize === 0xFFFFFFFF || cdOff === 0xFFFFFFFF) {
    // ZIP64 locator sits 20 bytes before the EOCD.
    const locPos = i - 20;
    if (locPos >= 0 && u32(tail, locPos) === SIG_LOC64) {
      const eocd64Off = u64(tail, locPos + 8);
      const e = await readAt(blob, eocd64Off, 56);
      if (u32(e, 0) !== SIG_EOCD64) throw new ZipError('ZIP64 정보가 손상됐어요.');
      count = u64(e, 32); cdSize = u64(e, 40); cdOff = u64(e, 48); zip64 = true;
    }
  }
  if (cdOff + cdSize > blob.size) {
    // Self-extracting or prepended data: shift by the difference.
    throw new ZipError('ZIP 목록 위치가 파일 크기를 넘어요. 파일이 잘렸을 수 있어요.');
  }
  if (count > 2_000_000) throw new ZipError('항목 수가 비정상적으로 많아요.');
  const cd = await readAt(blob, cdOff, cdSize);
  const entries = [];
  let p = 0;
  for (let n = 0; n < count; n++) {
    if (p + 46 > cd.length || u32(cd, p) !== SIG_CEN) throw new ZipError(`ZIP 목록 ${n + 1}번째 항목이 손상됐어요.`);
    const flags = u16(cd, p + 8), method = u16(cd, p + 10);
    const dosTime = u16(cd, p + 12), dosDate = u16(cd, p + 14);
    const crc = u32(cd, p + 16);
    let csize = u32(cd, p + 20), usize = u32(cd, p + 24);
    const nameLen = u16(cd, p + 28), extraLen = u16(cd, p + 30), cmtLen = u16(cd, p + 32);
    const extAttr = u32(cd, p + 38);
    let offset = u32(cd, p + 42);
    const rawName = cd.slice(p + 46, p + 46 + nameLen);
    const extra = cd.subarray(p + 46 + nameLen, p + 46 + nameLen + extraLen);
    let unicodePath = null, aes = null;
    for (let q = 0; q + 4 <= extra.length;) {
      const id = u16(extra, q), len = u16(extra, q + 2), d = extra.subarray(q + 4, q + 4 + len);
      if (id === 0x0001) { // ZIP64 extended info: fields present only if the 32-bit one is saturated
        let r = 0;
        if (usize === 0xFFFFFFFF) { usize = u64(d, r); r += 8; }
        if (csize === 0xFFFFFFFF) { csize = u64(d, r); r += 8; }
        if (offset === 0xFFFFFFFF) { offset = u64(d, r); r += 8; }
      } else if (id === 0x7075 && len >= 5) { // Info-ZIP Unicode Path
        const nameCrc = u32(d, 1);
        if (nameCrc === crc32(rawName)) unicodePath = new TextDecoder().decode(d.subarray(5));
      } else if (id === 0x9901 && len >= 7) { // WinZip AES
        aes = { strength: d[4], method: u16(d, 5) };
      }
      q += 4 + len;
    }
    const decoded = unicodePath != null
      ? { name: unicodePath.normalize('NFC'), encoding: 'unicode-extra', repaired: false }
      : decodeName(rawName, !!(flags & 0x800));
    const name = decoded.name.replace(/\\/g, '/');
    const isDir = name.endsWith('/') || ((extAttr >>> 16) & 0o170000) === 0o040000 || (extAttr & 0x10) !== 0 && usize === 0;
    entries.push({
      path: name, rawName, encoding: decoded.encoding, repaired: decoded.repaired,
      method, methodName: METHODS[method] || `method ${method}`,
      encrypted: !!(flags & 1), aes, dataDescriptor: !!(flags & 8),
      crc, csize, usize, offset, isDir,
      mtime: dosToDate(dosDate, dosTime),
      unixMode: (extAttr >>> 16) & 0xFFFF,
    });
    p += 46 + nameLen + extraLen + cmtLen;
  }
  // Overlapping entries (Fifield-style "non-recursive" zip bombs reuse the same compressed bytes).
  const ranges = entries.filter(e => !e.isDir && e.csize > 0)
    .map(e => [e.offset, e.offset + 30 + e.rawName.length + e.csize]).sort((a, b) => a[0] - b[0]);
  let overlaps = 0;
  for (let k = 1; k < ranges.length; k++) if (ranges[k][0] < ranges[k - 1][1]) overlaps++;
  return { entries, comment, zip64, overlaps, cdOffset: cdOff };
}

function dosToDate(d, t) {
  if (!d) return null;
  return new Date(((d >> 9) & 0x7F) + 1980, ((d >> 5) & 0xF) - 1, d & 0x1F, (t >> 11) & 0x1F, (t >> 5) & 0x3F, (t & 0x1F) * 2);
}

export function needsFallback(e) {
  return !e.isDir && (e.method !== 0 && e.method !== 8 || !!e.aes);
}

/* ─────────── ZipCrypto (traditional PKWARE encryption) ─────────── */
const crcByte = (c, b) => (CRC_TABLE[(c ^ b) & 0xFF] ^ (c >>> 8)) >>> 0;
class ZipCryptoKeys {
  constructor(password) {
    this.k0 = 0x12345678; this.k1 = 0x23456789; this.k2 = 0x34567890;
    for (const b of new TextEncoder().encode(password)) this.update(b);
  }
  update(b) {
    this.k0 = crcByte(this.k0, b);
    this.k1 = (Math.imul((this.k1 + (this.k0 & 0xFF)) >>> 0, 134775813) + 1) >>> 0;
    this.k2 = crcByte(this.k2, this.k1 >>> 24);
  }
  stream() { const t = (this.k2 | 2) & 0xFFFF; return (Math.imul(t, t ^ 1) >>> 8) & 0xFF; }
  decrypt(buf) {
    const out = new Uint8Array(buf.length);
    for (let i = 0; i < buf.length; i++) { const c = buf[i] ^ this.stream(); this.update(c); out[i] = c; }
    return out;
  }
  encrypt(buf) {
    const out = new Uint8Array(buf.length);
    for (let i = 0; i < buf.length; i++) { const k = this.stream(); this.update(buf[i]); out[i] = buf[i] ^ k; }
    return out;
  }
}
export { ZipCryptoKeys };

/** Inflate raw deflate bytes with the platform's DecompressionStream (no library). */
export async function inflateRaw(bytes, limit = Infinity) {
  const ds = new DecompressionStream('deflate-raw');
  const writer = ds.writable.getWriter();
  writer.write(bytes).catch(() => {});
  writer.close().catch(() => {});
  const reader = ds.readable.getReader();
  const chunks = [];
  let n = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    chunks.push(value); n += value.length;
    if (n > limit) { reader.cancel().catch(() => {}); throw new ZipError('압축을 풀면 예상보다 훨씬 커져서 중단했어요(압축 폭탄 의심).'); }
  }
  return concat(chunks);
}

/**
 * Extract one entry's bytes.
 * @param {Blob} blob archive
 * @param {object} e entry from readZip
 * @param {{password?:string, verify?:boolean}} opt
 */
export async function extractEntry(blob, e, opt = {}) {
  if (e.isDir) return new Uint8Array(0);
  if (needsFallback(e)) throw new ZipError(`${e.methodName} 방식은 이 해제기가 직접 못 풀어요.`);
  const loc = await readAt(blob, e.offset, 30);
  if (u32(loc, 0) !== SIG_LOC) throw new ZipError(`'${e.path}' 위치 정보가 손상됐어요.`);
  const dataStart = e.offset + 30 + u16(loc, 26) + u16(loc, 28);
  let data = await readAt(blob, dataStart, e.csize);
  if (data.length < e.csize) throw new ZipError(`'${e.path}' 데이터가 잘렸어요.`);
  if (e.encrypted) {
    if (opt.password == null) throw new PasswordError('암호가 필요해요.');
    const keys = new ZipCryptoKeys(opt.password);
    const head = keys.decrypt(data.subarray(0, 12));
    const check = e.dataDescriptor ? (u16(loc, 10) >> 8) & 0xFF : (e.crc >>> 24) & 0xFF;
    if (head[11] !== check) throw new PasswordError('암호가 틀렸어요.');
    data = keys.decrypt(data.subarray(12));
  }
  // Allow a generous margin over the declared size; beyond that it's lying (bomb or corrupt).
  let out = data;
  if (e.method === 8) {
    try { out = await inflateRaw(data, e.usize + 1024); }
    catch (err) {
      if (err instanceof ZipError) throw err;
      // ZipCrypto's 1-byte check passes for ~1/256 wrong passwords → garbage deflate data
      throw e.encrypted ? new PasswordError('암호가 틀렸어요.') : new ZipError(`'${e.path}' 데이터가 손상됐어요.`);
    }
  }
  if (opt.verify !== false && crc32(out) !== e.crc) {
    throw new (e.encrypted ? PasswordError : ZipError)(e.encrypted ? '암호가 틀렸어요.' : `'${e.path}' 검사값(CRC)이 맞지 않아요. 파일이 손상됐어요.`);
  }
  return out;
}

/* ─────────── Writer (used by tests and by "download as zip") ─────────── */

/**
 * Build a ZIP. files: [{path, data:Uint8Array, rawName?:Uint8Array, utf8?:boolean, password?:string, store?:boolean}]
 * Always sets the UTF-8 flag for non-ASCII names unless rawName is given (tests use rawName for CP949 samples).
 */
export async function writeZip(files) {
  if (files.length > 65535) throw new ZipError(`파일이 ${files.length.toLocaleString()}개라 ZIP 하나에 담을 수 없어요(최대 65,535개). 나눠서 묶어 주세요.`);
  const chunks = [], central = [];
  let off = 0;
  // v9.3: compress several files at once, and do not spend time on data that will not get smaller
  const bodies = new Array(files.length), crcs = new Array(files.length);
  // in the browser: CRC + deflate of files up to 64 MB in a few workers (each gets a copy, so big files stay here)
  const toPool = poolAvailable() && files.length > 1 ? files.map((f, i) => i).filter(i => !files[i].store && files[i].data.length <= 64 * 2 ** 20) : []; // "store" files stay as they are
  if (toPool.length) {
    try { (await deflateFiles(toPool.map(i => files[i]))).forEach((o, k) => { bodies[toPool[k]] = o.body; crcs[toPool[k]] = o.crc; }); }
    catch (err) { if (!(err instanceof WorkerLost)) throw err; bodies.fill(undefined); crcs.fill(undefined); } // a worker died: all on the page
  }
  const rest = files.map((f, i) => i).filter(i => crcs[i] === undefined);
  let next = 0;
  const lane = async () => {
    while (next < rest.length) {
      const i = rest[next++], f = files[i];
      bodies[i] = f.store || !(await worthDeflating(f.data)) ? null : await deflateRaw(f.data);
    }
  };
  await Promise.all(Array.from({ length: Math.min(8, rest.length) }, lane));
  for (const [i, f] of files.entries()) {
    const nameBytes = f.rawName || new TextEncoder().encode(f.path);
    const nonAscii = nameBytes.some(b => b > 127);
    const utf8 = f.rawName ? !!f.utf8 : nonAscii;
    const crc = crcs[i] ?? crc32(f.data);
    let body = bodies[i] ?? f.data;
    let method = bodies[i] ? 8 : 0;
    bodies[i] = null;
    if (method === 8 && body.length >= f.data.length) { body = f.data; method = 0; }
    let flags = utf8 ? 0x800 : 0;
    if (f.password != null) {
      flags |= 1;
      const keys = new ZipCryptoKeys(f.password);
      const head = crypto.getRandomValues(new Uint8Array(12));
      head[11] = crc >>> 24;
      body = concat([keys.encrypt(head), keys.encrypt(body)]);
    }
    const loc = new Uint8Array(30);
    const dv = new DataView(loc.buffer);
    dv.setUint32(0, SIG_LOC, true); dv.setUint16(4, 20, true); dv.setUint16(6, flags, true);
    dv.setUint16(8, method, true); dv.setUint16(10, 0, true); dv.setUint16(12, 0x21, true);
    dv.setUint32(14, crc, true); dv.setUint32(18, body.length, true); dv.setUint32(22, f.data.length, true);
    dv.setUint16(26, nameBytes.length, true); dv.setUint16(28, 0, true);
    chunks.push(loc, nameBytes, body);
    const cen = new Uint8Array(46);
    const cv = new DataView(cen.buffer);
    cv.setUint32(0, SIG_CEN, true); cv.setUint16(4, 20, true); cv.setUint16(6, 20, true);
    cv.setUint16(8, flags, true); cv.setUint16(10, method, true); cv.setUint16(14, 0x21, true);
    cv.setUint32(16, crc, true); cv.setUint32(20, body.length, true); cv.setUint32(24, f.data.length, true);
    cv.setUint16(28, nameBytes.length, true); cv.setUint32(42, off, true);
    central.push(cen, nameBytes);
    off += 30 + nameBytes.length + body.length;
    if (off > 0xFFFFFFFF || f.data.length > 0xFFFFFFFF) throw new ZipError('합쳐서 4 GB가 넘어서 ZIP 하나로 묶을 수 없어요. 나눠서 묶어 주세요.');
  }
  const cd = concat(central);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, SIG_EOCD, true); ev.setUint16(8, files.length, true); ev.setUint16(10, files.length, true);
  ev.setUint32(12, cd.length, true); ev.setUint32(16, off, true);
  return concat([...chunks, cd, eocd]);
}

/** Already-compressed formats (by their first bytes): stored as they are, as 7-Zip and Bandizip do. */
export function looksCompressed(d) {
  if (d.length < 12) return false;
  const at = (o, ...v) => v.every((x, k) => d[o + k] === x);
  return at(0, 0xff, 0xd8, 0xff) || at(0, 0x89, 0x50, 0x4e, 0x47) || at(0, 0x50, 0x4b, 0x03, 0x04) || at(0, 0x1f, 0x8b) ||
    at(0, 0x37, 0x7a, 0xbc, 0xaf) || at(0, 0x52, 0x61, 0x72, 0x21) || at(4, 0x66, 0x74, 0x79, 0x70) || at(0, 0xfd, 0x37, 0x7a, 0x58) ||
    at(0, 0x42, 0x5a, 0x68) || at(0, 0x28, 0xb5, 0x2f, 0xfd) || at(0, 0x1a, 0x45, 0xdf, 0xa3) || at(0, 0x49, 0x44, 0x33) ||
    (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) || at(0, 0x4f, 0x67, 0x67, 0x53) || at(0, 0x66, 0x4c, 0x61, 0x43);
}
const SAMPLE = 16 * 1024;
/** bits per byte over a few samples (order-0 Shannon entropy): random or compressed data is ~8, text ~4–5 */
export function sampleEntropy(d) {
  const h = new Uint32Array(256);
  const spots = d.length <= 3 * SAMPLE ? [0] : [0, Math.floor(d.length / 2) - SAMPLE / 2, d.length - SAMPLE];
  let n = 0;
  for (const s of spots) { const e = Math.min(d.length, s + SAMPLE); for (let i = s; i < e; i++) h[d[i]]++; n += e - s; }
  let H = 0;
  for (const c of h) if (c) { const p = c / n; H -= p * Math.log2(p); }
  return H;
}
/** false when deflate would not save at least 3%: known compressed formats, or random-looking bytes (high entropy)
 *  that one small trial confirms (entropy alone misses repeats: a random block repeated still deflates well) */
export async function worthDeflating(d) {
  if (looksCompressed(d)) return false;
  if (d.length <= 4096 || sampleEntropy(d) < 7.6) return true;
  const mid = Math.max(0, Math.floor(d.length / 2) - 2 * SAMPLE);
  const part = d.subarray(mid, mid + 4 * SAMPLE);
  return (await deflateRaw(part)).length < part.length * 0.97;
}

export async function deflateRaw(bytes) {
  const cs = new CompressionStream('deflate-raw');
  const w = cs.writable.getWriter();
  w.write(bytes).catch(() => {}); w.close().catch(() => {});
  const chunks = [];
  const r = cs.readable.getReader();
  for (;;) { const { value, done } = await r.read(); if (done) break; chunks.push(value); }
  return concat(chunks);
}
