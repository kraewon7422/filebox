// One interface over every archive type:
//   const a = await openArchive(blob, det, {name, password})
//   a.entries: [{path, usize, csize, isDir, encrypted, repaired, encoding, mtime}]
//   await a.extract(entry, {password}) → Uint8Array
//   await a.extractMany(entries, {password}) → Map(entry → Uint8Array)
// zip / tar / gz: our own readers (raw names → CP949 repair, no full load).
// alz / egg (ALZip): our own readers ported from alkegi/unalz, unegg, libazo (MIT), incl. split parts.
// Everything else (7z, rar, cab, iso, bz2, xz, zst, lzh, arj, wim…) and zip methods we don't do
// (AES, bzip2, deflate64, lzma): 7-Zip 24.09 compiled to WASM, injected via setSevenZip().
import { readZip, extractEntry, needsFallback, PasswordError, ZipError } from './zip.js';
import { poolAvailable, poolCan, inflateEntries, WorkerLost } from '../lib/inflate-pool.js';
import { readTar, extractTarEntry, isTar } from './tar.js';
import { readAt, concat, splitName, MemBlob } from './bytes.js';
import { decodeName, safePath } from './names.js';
import { openEgg } from './egg.js';
import { openAlz } from './alz.js';

/** In the browser .alz/.egg go through a worker (set by ops/archive.js); Node tests call the readers directly. */
let alzip = (type, blob, opt) => (type === 'egg' ? openEgg : openAlz)(blob, opt);
export function setAlzip(fn) { alzip = fn; }

/** sevenZip: { list(blob, name, password) → {entries,…}, extract(blob, name, password, paths|null) → [{path,data}] } */
let sevenZip = null;
export function setSevenZip(impl) { sevenZip = impl; }

export { PasswordError, ZipError };
export class ArchiveError extends Error {}

const SEVEN_EXTS = new Set(['7z', 'rar', 'cab', 'iso', 'xar', 'ar', 'rpm', 'lzh', 'arj', 'bz2', 'xz', 'zst', 'wim', 'dmg', 'cpio', 'lzma', 'z']);
export const ARCHIVE_EXTS = new Set(['zip', 'tar', 'gz', 'alz', 'egg', ...SEVEN_EXTS]);
const ZIP_CONTAINERS = new Set(['zip', 'jar', 'apk', 'docx', 'xlsx', 'pptx', 'hwpx', 'epub', 'odt', 'ods', 'odp', 'ipa', 'xps']);

export function canOpen(det) {
  return !!det && (ARCHIVE_EXTS.has(det.ext) || ZIP_CONTAINERS.has(det.ext));
}

export async function openArchive(blob, det, { name = '', password, volumes = [] } = {}) {
  const ext = det?.ext;
  if (ext === 'egg' || ext === 'alz') return alzip(ext, blob, { name, password, volumes });
  if (ext === 'tar') return tarArchive(blob);
  if (ext === 'gz') return gzArchive(blob, name);
  if (SEVEN_EXTS.has(ext)) return sevenArchive(blob, name || `archive.${ext}`, password);
  if (ZIP_CONTAINERS.has(ext)) return zipArchive(blob, name);
  throw new ArchiveError('압축 파일이 아니에요.');
}

async function zipArchive(blob, name) {
  const z = await readZip(blob);
  let fb = null;
  const fallback = async password => {
    if (!sevenZip) throw new ArchiveError('이 ZIP 압축 방식은 7-Zip 엔진이 필요해요.');
    if (!fb) {
      const list = await sevenZip.list(blob, name || 'a.zip', password);
      fb = list.entries;
    }
    return fb;
  };
  const a = {
    type: 'zip', entries: z.entries, overlaps: z.overlaps, comment: z.comment,
    encrypted: z.entries.some(e => e.encrypted),
    async extract(e, opt = {}) {
      if (!needsFallback(e)) return extractEntry(blob, e, opt);
      return (await a.extractMany([e], opt)).get(e);
    },
    async extractMany(list, opt = {}) {
      const out = new Map();
      const hard = [], easy = [];
      for (const e of list) if (!e.isDir) (needsFallback(e) ? hard : easy).push(e);
      // Several entries at once: the browser inflates each stream natively and they overlap.
      // At most PAR entries and ~PAR_BYTES of compressed data are in flight.
      const done = new Map();
      // v9.3: plain entries go to a few fflate workers (faster than one browser stream per file, CRC off the page)
      const fast = poolAvailable() && opt.verify !== false && opt.workers !== false ? new Set(easy.filter(poolCan)) : new Set();
      if (fast.size) {
        try { await inflateEntries(blob, fast, (e, d) => { done.set(e, d); opt.onEach?.(e); }, zipFailure, opt.signal); }
        catch (err) { if (!(err instanceof WorkerLost)) throw err; } // a worker died: the rest is done below, on the page
      }
      await pool(easy.filter(e => !done.has(e)), e => extractEntry(blob, e, opt).then(d => { done.set(e, d); opt.onEach?.(e); }), e => e.csize);
      for (const e of list) if (done.has(e)) out.set(e, done.get(e)); // keep the list's order
      for (const e of hard) opt.onEach?.(e);
      if (hard.length) {
        // 7-Zip lists zip entries in central-directory order: match by index, verify size.
        const sevenEntries = await fallback(opt.password);
        const idx = new Map(z.entries.map((e, i) => [e, i]));
        const paths = hard.map(e => {
          const s = sevenEntries[idx.get(e)];
          if (!s || s.usize !== e.usize) throw new ArchiveError(`'${e.path}' 위치를 맞추지 못했어요.`);
          return s.rawPath ?? s.path;
        });
        const files = await sevenExtract(blob, name || 'a.zip', opt.password, paths);
        const k = p => safePath(p.replace(/\\/g, '/'));
        const byPath = new Map(files.map(f => [k(f.path), f.data]));
        hard.forEach((e, i) => {
          const d = byPath.get(k(paths[i]));
          if (!d) throw new ArchiveError(`'${e.path}'을(를) 풀지 못했어요.`);
          out.set(e, d);
        });
      }
      return out;
    },
  };
  return a;
}

/** the worker path's per-entry failure, with the same words as extractEntry */
function zipFailure(e, code) {
  return new ZipError(code === 'loc' ? `'${e.path}' 위치 정보가 손상됐어요.` : code === 'trunc' ? `'${e.path}' 데이터가 잘렸어요.`
    : code === 'crc' ? `'${e.path}' 검사값(CRC)이 맞지 않아요. 파일이 손상됐어요.` : `'${e.path}' 데이터가 손상됐어요.`);
}

const PAR = 8, PAR_BYTES = 256 * 2 ** 20;
/** Run fn over items, PAR at a time and at most PAR_BYTES (by weight) at once; the first error stops it. */
async function pool(items, fn, weight = () => 0) {
  let next = 0, inFlight = 0, failed = null;
  const waiters = [];
  const wake = () => { while (waiters.length) waiters.shift()(); };
  const lane = async () => {
    while (next < items.length && !failed) {
      const it = items[next++];
      const w = weight(it);
      while (inFlight > 0 && inFlight + w > PAR_BYTES && !failed) await new Promise(r => waiters.push(r));
      if (failed) break;
      inFlight += w;
      try { await fn(it); } catch (e) { failed ||= e; } finally { inFlight -= w; wake(); }
    }
  };
  await Promise.all(Array.from({ length: Math.min(PAR, items.length) }, lane));
  if (failed) throw failed;
}

async function tarArchive(blob, type = 'tar') {
  const t = await readTar(blob);
  if (!t.entries.length) throw new ArchiveError('TAR 안에 파일이 없어요.');
  const a = {
    type, entries: t.entries, overlaps: 0, encrypted: false,
    extract: e => extractTarEntry(blob, e),
    async extractMany(list, opt = {}) {
      const out = new Map();
      for (const e of list) { if (!e.isDir) out.set(e, await extractTarEntry(blob, e)); opt.onEach?.(e); }
      return out;
    },
  };
  return a;
}

/** gzip: tar.gz → tar reader over the inflated bytes; plain .gz → one file. */
async function gzArchive(blob, name) {
  const head = await readAt(blob, 0, 1024);
  let origName = null;
  if (head[3] & 0x08) { // FNAME
    let p = 10;
    if (head[3] & 0x04) p += 2 + (head[10] | (head[11] << 8));
    const s = p;
    while (p < head.length && head[p]) p++;
    if (p > s) origName = decodeName(head.subarray(s, p)).name;
  }
  let inflated;
  try { inflated = await gunzip(blob, 2 * 2 ** 30); }
  catch (e) {
    // multi-member or zero-padded .gz: the platform decoder rejects trailing data, 7-Zip doesn't
    if (sevenZip && !/폭탄/.test(e.message)) return sevenArchive(blob, name || 'file.gz');
    throw e;
  }
  const inner = new MemBlob(inflated);
  if (await isTar(inner)) return tarArchive(inner, 'tar.gz');
  const path = origName || stripExt(name, /\.t?gz$/i) || 'file';
  return single('gz', path, inflated, blob.size);
}

function stripExt(name, re) {
  const base = splitName(name || '').base;
  const s = base.replace(re, '');
  return s && s !== base ? s : '';
}

function single(type, path, data, csize) {
  const entry = { path, usize: data.length, csize, isDir: false, encrypted: false, encoding: type, repaired: false };
  return {
    type, entries: [entry], overlaps: 0, encrypted: false,
    extract: async () => data,
    async extractMany(list) { return new Map(list.filter(e => e === entry).map(e => [e, data])); },
  };
}

export async function gunzip(blob, limit = 8 * 2 ** 30) {
  const reader = blob.stream().pipeThrough(new DecompressionStream('gzip')).getReader();
  const chunks = [];
  let n = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      chunks.push(value); n += value.length;
      if (n > limit) { await reader.cancel(); throw new ArchiveError('너무 커서 중단했어요(압축 폭탄 의심).'); }
    }
  } catch (e) {
    if (e instanceof ArchiveError) throw e;
    throw new ArchiveError('GZIP 데이터가 손상됐어요.');
  }
  return concat(chunks);
}

async function sevenExtract(blob, name, password, paths) {
  try { return await sevenZip.extract(blob, name, password, paths); }
  catch (e) {
    if (e.code === 'password' || /암호/.test(e.message)) throw new PasswordError(e.message);
    throw new ArchiveError(e.message);
  }
}

async function sevenArchive(blob, name, password) {
  if (!sevenZip) throw new ArchiveError('7-Zip 엔진이 준비되지 않았어요.');
  let list;
  try { list = await sevenZip.list(blob, name, password); }
  catch (e) { throw new ArchiveError(e.message); }
  if (list.needsPassword) {
    const err = new PasswordError(password ? '암호가 틀렸어요.' : '파일 목록까지 암호로 잠긴 압축이에요. 암호가 필요해요.');
    err.headerEncrypted = true;
    throw err;
  }
  const entries = list.entries.map(e => ({ ...e, encoding: 'utf-8', repaired: false }));
  // Single-stream compressors (xz, bz2, zst, lzma) around a tar: open the tar with our reader.
  const ext = splitName(name).ext;
  const SINGLE = { xz: 'xz', bzip2: 'bz2', zstd: 'zst', lzma: 'lzma', z: 'z', lz4: 'lz4', lzip: 'lz' };
  const single1 = SINGLE[list.type.toLowerCase()];
  if (single1 || /^tar\.(xz|bz2|zst)$/.test(ext)) {
    const files = await sevenExtract(blob, name, password, null);
    if (files.length === 1) {
      const innerBlob = new MemBlob(files[0].data);
      if (await isTar(innerBlob)) return tarArchive(innerBlob, `tar.${single1 || ext}`);
      return single(single1 || ext, files[0].path || stripExt(name, /\.[^.]+$/), files[0].data, blob.size);
    }
  }
  const a = {
    type: list.type.toLowerCase() || splitName(name).ext, entries, overlaps: 0, encrypted: entries.some(e => e.encrypted),
    async extract(e, opt = {}) { return (await a.extractMany([e], opt)).get(e); },
    async extractMany(sel, opt = {}) {
      const want = sel.filter(e => !e.isDir);
      const all = want.length === entries.filter(e => !e.isDir).length;
      const files = await sevenExtract(blob, name, opt.password ?? password, all ? null : want.map(e => e.rawPath ?? e.path));
      // Match on the raw (un-normalized) names 7-Zip wrote; NFC only for display.
      const key = p => safePath(p.replace(/\\/g, '/'));
      const byPath = new Map(files.map(f => [key(f.path), f.data]));
      const out = new Map();
      for (const e of want) {
        const d = byPath.get(key(e.rawPath ?? e.path));
        if (!d && e.usize > 0) throw new ArchiveError(`'${e.path}'을(를) 풀지 못했어요.`);
        out.set(e, d || new Uint8Array(0));
        opt.onEach?.(e);
      }
      return out;
    },
  };
  return a;
}
