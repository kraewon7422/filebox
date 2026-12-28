// EGG (ALZip 8+) reader: listing, Store/Deflate/Bzip2/AZO/LZMA, ZipCrypto/AES/LEA, solid, split.
// Port of unegg (MIT, alkegi) — see THIRD_PARTY_NOTICES.md.
//   const a = await openEgg(blob, {name, password, volumes})   // volumes: the .vol2.egg… Blobs
//   a.entries, await a.extract(entry, {password}), await a.extractMany(list, {password, onEach})
import { crc32, concat } from './bytes.js';
import { decodeName } from './names.js';
import { PasswordError, ZipCryptoKeys, inflateRaw } from './zip.js';
import { Joined, Cursor, EOFError } from './volumes.js';
import { bunzip2 } from './bzip2.js';
import { eggLzma } from './lzma.js';
import { azoDecompress } from './azo.js';
import { AesCtrLE } from './aes.js';
import { LeaCtr } from './lea.js';

const SIG_EGG = 0x41474745;
const SIG_SPLIT = 0x24F5A262;
const SIG_SOLID = 0x24E5A060;
const SIG_FILE = 0x0A8590E3;
const SIG_FILENAME = 0x0A8591AC;
const SIG_COMMENT = 0x04C63672;
const SIG_WININFO = 0x2C86950B;
const SIG_ENCRYPT = 0x08D1470F;
const SIG_BLOCK = 0x02B50C13;
const SIG_DUMMY = 0x07463307;
const SIG_END = 0x08E28222;
const SIG_SKIP = 0xFFFF0000;
const SIG_GLOBAL_ENCRYPT = 0x08D144A8;
const SIG_POSIX = 0x1EE922E5;

const ATTR_DIR = 0x80;
const METHODS = ['Store', 'Deflate', 'Bzip2', 'AZO', 'LZMA'];
const CIPHERS = { 0: 'ZipCrypto', 1: 'AES-128', 2: 'AES-256', 5: 'LEA-128', 6: 'LEA-256' };
// Encrypt-info payload sizes per method (salt + verifier [+ 10-byte auth footer]).
const PAYLOAD_LENS = { 0: [16], 1: [20, 10], 2: [28, 18], 5: [20, 10], 6: [28, 18] };

const CORRUPT = '알집 EGG 파일이 손상됐어요.';
const corrupt = (why = '') => new Error(why ? `${CORRUPT} (${why})` : CORRUPT);

async function readExtraField(c) {
  const flags = await c.u8();
  const size = flags & 1 ? await c.u32() : await c.u16();
  return { flags, size };
}

/** Header id + split pointers + where data starts, from one volume's prefix section. */
async function readPrefix(blob) {
  const c = new Cursor(new Joined([{ blob, start: 0, size: blob.size }]));
  if (await c.u32() !== SIG_EGG) throw new Error('알집 EGG 파일이 아니에요.');
  await c.u16();
  const headerId = await c.u32();
  await c.u32();
  let prev = 0, next = 0, split = false;
  for (let n = 0; n < 1000; n++) {
    const sig = await c.u32();
    if (sig === SIG_END) return { headerId, prev, next, split, dataStart: c.pos };
    const { size } = await readExtraField(c);
    if (sig === SIG_SPLIT) {
      if (size < 8) throw corrupt();
      prev = await c.u32(); next = await c.u32(); split = true;
      c.skip(size - 8);
    } else c.skip(size);
  }
  throw corrupt();
}

function volName(name, k) {
  const m = /^(.*\.vol)\d+(\.egg)$/i.exec(name || '');
  return m ? `${m[1]}${k}${m[2]}` : `.vol${k}.egg`;
}

/** Order the split volumes by following each header's "next" id (robust to the order given). */
async function buildSegments(blob, name, volumes) {
  const first = await readPrefix(blob);
  if (first.split && first.prev !== 0) throw new Error(`나눠진 압축의 첫 번째 조각(${volName(name, 1)})부터 열어 주세요.`);
  const segs = [{ blob, start: 0, size: blob.size }];
  if (!first.split || first.next === 0) return segs;
  const byId = new Map();
  for (const v of volumes || []) {
    try { const p = await readPrefix(v); if (!byId.has(p.headerId)) byId.set(p.headerId, { blob: v, p }); } catch { /* not an egg part */ }
  }
  const seen = new Set([first.headerId]);
  let next = first.next;
  while (next !== 0) {
    if (seen.has(next) || segs.length >= 10000) throw corrupt('조각 순서가 꼬였어요');
    seen.add(next);
    const v = byId.get(next);
    if (!v) throw new Error(`나눠진 압축의 다음 조각(${volName(name, segs.length + 1)})이 필요해요.`);
    segs.push({ blob: v.blob, start: v.p.dataStart, size: v.blob.size - v.p.dataStart });
    next = v.p.next;
  }
  return segs;
}

function filetimeToDate(ft) {
  if (!ft) return null;
  const ms = ft / 10000 - 11644473600000;
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? null : d;
}

async function readEncryptPayload(c, method, declared) {
  const start = c.pos;
  const lands = async len => (await c.peekU32(start + len)) === SIG_END;
  const cands = PAYLOAD_LENS[method];
  let len = declared;
  if (cands.includes(declared) && await lands(declared)) len = declared;
  else {
    for (const l of cands) if (await lands(l)) { len = l; break; }
  }
  return c.bytes(len);
}

async function parseEntry(c) {
  const fileId = await c.u32();
  const usize = await c.u64();
  let rawName = null, utf8 = true, locale = 0, mtime = null, attr = 0, enc = null, parentId = null;
  for (let n = 0; ; n++) {
    if (n > 10000) throw corrupt();
    const sig = await c.u32();
    if (sig === SIG_END) break;
    const { flags, size } = await readExtraField(c);
    if (sig === SIG_FILENAME) {
      let remaining = size;
      if (flags & 0x08) { locale = await c.u16(); remaining -= 2; utf8 = false; } // area code: locale (949 = CP949, 932 = Shift-JIS)
      if (flags & 0x10) { parentId = await c.u32(); remaining -= 4; } // relative to another entry
      if (remaining < 0 || remaining > 32768) throw corrupt('파일 이름 길이');
      rawName = await c.bytes(remaining);
    } else if (sig === SIG_WININFO) {
      if (size < 9) throw corrupt();
      mtime = filetimeToDate(await c.u64());
      attr |= await c.u8();
      c.skip(size - 9);
    } else if (sig === SIG_POSIX) {
      if (size < 20) throw corrupt();
      const mode = await c.u32();
      c.skip(8);
      const lo = await c.u32(), hi = await c.u32();
      const secs = (hi | 0) * 0x100000000 + lo; // signed i64
      c.skip(size - 20);
      if ((mode & 0xF000) === 0x4000) attr |= ATTR_DIR;
      const pd = new Date(secs * 1000);
      if (!mtime && !Number.isNaN(pd.getTime())) mtime = pd;
    } else if (sig === SIG_ENCRYPT) {
      if (size === 0) throw corrupt();
      const method = await c.u8();
      if (!(method in CIPHERS)) throw new Error(`지원하지 않는 EGG 암호 방식이에요(${method}).`);
      enc = { method, data: await readEncryptPayload(c, method, size - 1) };
    } else if (sig === SIG_COMMENT) {
      c.skip(size);
    } else throw corrupt();
  }
  const blocks = [];
  for (;;) {
    const sig = await c.peekU32(c.pos);
    if (sig !== SIG_BLOCK) {
      if (sig === SIG_COMMENT || sig === SIG_FILE || sig === SIG_END || sig === SIG_DUMMY) break;
      throw corrupt();
    }
    c.skip(4);
    const method = await c.u8();
    await c.u8();
    const bUsize = await c.u32(), bCsize = await c.u32(), crc = await c.u32();
    if (await c.u32() !== SIG_END) throw corrupt();
    blocks.push({ method, usize: bUsize, csize: bCsize, crc, pos: c.pos });
    c.skip(bCsize);
  }
  return { fileId, usize, rawName: rawName || new Uint8Array(0), utf8, locale, mtime, attr, enc, parentId, blocks };
}

/** Join relative names onto their parent entry's path (as unegg does; cycles stay unresolved). */
function resolvePaths(raw) {
  const byId = new Map(raw.map((r, i) => [r.fileId, i]));
  const state = new Uint8Array(raw.length); // 0 new, 1 on the current chain, 2 done
  let total = raw.reduce((n, r) => n + r.path.length, 0);
  const trim = str => { let e = str.length; while (e > 0 && str.charCodeAt(e - 1) === 47) e--; return str.slice(0, e); };
  for (let s = 0; s < raw.length; s++) {
    if (state[s]) continue;
    const chain = [];
    let cur = s, cyclic = false;
    for (;;) {
      state[cur] = 1;
      const p = raw[cur].parentId == null ? undefined : byId.get(raw[cur].parentId);
      chain.push([cur, p]);
      if (p === undefined) break;
      if (state[p] === 0) { cur = p; continue; }
      if (state[p] === 1) cyclic = true;
      break;
    }
    for (let k = chain.length - 1; k >= 0; k--) {
      const [i, p] = chain[k];
      if (!cyclic && p !== undefined) {
        const prefix = trim(raw[p].path);
        if (prefix) {
          total += prefix.length + 1;
          raw[i].path = `${prefix}/${raw[i].path}`;
        }
        if (raw[i].path.length > 32768 || total > 16 * 1024 * 1024) throw corrupt('경로가 너무 길어요');
      }
      state[i] = 2;
    }
  }
}

/* ─────────── decryption ─────────── */

async function pbkdf2(password, salt, bytes) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-1', salt, iterations: 1000 }, key, bytes * 8));
}

/** → null, or {decrypt(bytes) → bytes, weak, authKey?, tag?}. Throws PasswordError. */
async function makeCipher(e, password) {
  const enc = e._enc;
  if (!enc) return null;
  if (password == null) throw new PasswordError('암호가 필요해요.');
  const d = enc.data;
  if (enc.method === 0) {
    if (d.length < 16) throw corrupt();
    const keys = new ZipCryptoKeys(password);
    const head = keys.decrypt(d.subarray(0, 12));
    if (head[11] !== d[15]) throw new PasswordError('암호가 틀렸어요.'); // top byte of the stored CRC
    return { decrypt: b => keys.decrypt(b), weak: true };
  }
  const keySize = enc.method === 1 || enc.method === 5 ? 16 : 32;
  const saltSize = keySize === 16 ? 8 : 16;
  if (d.length < saltSize + 2) throw corrupt();
  const dk = await pbkdf2(password, d.subarray(0, saltSize), keySize * 2 + 2);
  if (dk[keySize * 2] !== d[saltSize] || dk[keySize * 2 + 1] !== d[saltSize + 1]) throw new PasswordError('암호가 틀렸어요.');
  const encKey = dk.subarray(0, keySize);
  const ctr = enc.method <= 2 ? new AesCtrLE(encKey) : new LeaCtr(encKey);
  const tag = d.length >= saltSize + 12 ? d.subarray(saltSize + 2, saltSize + 12) : null;
  return { decrypt: b => ctr.decrypt(b), weak: false, authKey: dk.slice(keySize, keySize * 2), tag };
}

/** WinZip AE-2 footer: first 10 bytes of HMAC-SHA1(authKey, ciphertext). */
async function checkAuth(cipher, parts) {
  if (!cipher?.tag) return;
  const key = await crypto.subtle.importKey('raw', cipher.authKey, { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  let n = 0;
  for (const p of parts) n += p.length;
  const all = parts.length === 1 ? parts[0] : new Uint8Array(n);
  if (parts.length !== 1) { let o = 0; for (const p of parts) { all.set(p, o); o += p.length; } }
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, all));
  for (let i = 0; i < 10; i++) if (mac[i] !== cipher.tag[i]) throw corrupt('인증값이 맞지 않아요');
}

/* ─────────── decompression ─────────── */

async function decompress(method, data, usize) {
  switch (method) {
    case 0:
      if (data.length !== usize) throw corrupt('크기가 맞지 않아요');
      return data;
    case 1:
      try { return await inflateRaw(data, usize); } catch (err) {
        if (/압축 폭탄/.test(err.message)) throw err;
        throw corrupt('Deflate');
      }
    case 2: return bunzip2(data, usize);
    case 3: return azoDecompress(data, usize);
    case 4: return eggLzma(data, usize);
    default: throw new Error(`지원하지 않는 EGG 압축 방식이에요(${method}).`);
  }
}

/** Wrong ZipCrypto passwords pass the 1-byte check 1 time in 256; garbage after that means "wrong password". */
async function guarded(cipher, fn) {
  try { return await fn(); } catch (err) {
    if (cipher?.weak && !(err instanceof PasswordError) && !/지원하지 않는/.test(err.message)) throw new PasswordError('암호가 틀렸어요.');
    throw err;
  }
}

/**
 * Open an EGG archive.
 * @param {Blob} blob first (or only) part
 * @param {{name?:string, password?:string, volumes?:Blob[]}} opt
 */
export async function openEgg(blob, { name = '', password: openPassword, volumes = [] } = {}) {
  let src, segs, solid = false;
  const raw = [];
  try {
    segs = await buildSegments(blob, name, volumes);
    src = new Joined(segs);
    const c = new Cursor(src, 14);
    // Prefix section.
    for (let n = 0; ; n++) {
      if (n > 1000) throw corrupt();
      const sig = await c.u32();
      if (sig === SIG_END) break;
      const { size } = await readExtraField(c);
      if (sig === SIG_SOLID) solid = true;
      else if (sig === SIG_GLOBAL_ENCRYPT) throw new Error('파일 목록까지 암호화된 EGG는 아직 열 수 없어요.');
      else if (sig !== SIG_SPLIT && sig !== SIG_SKIP) throw corrupt();
      c.skip(size);
    }
    const maxEntries = Math.min(1_000_000, Math.floor(src.size / 20) + 16);
    for (;;) {
      let sig;
      try { sig = await c.u32(); } catch (err) { if (err instanceof EOFError) break; throw err; }
      if (sig === SIG_FILE) {
        if (raw.length >= maxEntries) throw corrupt('항목 수가 비정상적이에요');
        raw.push(await parseEntry(c));
      } else if (sig === SIG_COMMENT || sig === SIG_DUMMY) {
        const { size } = await readExtraField(c);
        c.skip(size);
      } else if (sig === SIG_END) {
        const next = await c.peekU32(c.pos);
        if (next !== SIG_FILE && next !== SIG_COMMENT && next !== SIG_DUMMY) break;
      } else throw corrupt();
    }
  } catch (err) {
    if (err instanceof EOFError) throw corrupt('파일이 잘렸어요');
    throw err;
  }

  for (const r of raw) {
    // Area code 932 = Shift-JIS (decoded as such); 949/0 = CP949, left to decodeName's CP949 codec.
    let d = null;
    if (r.locale === 932) {
      try { d = { name: new TextDecoder('shift_jis', { fatal: true }).decode(r.rawName).normalize('NFC'), encoding: 'shift_jis', repaired: true }; } catch { d = null; }
    }
    if (!d) d = decodeName(r.rawName, r.utf8);
    r.encoding = d.encoding; r.repaired = d.repaired;
    r.path = d.name.replace(/\\/g, '/').replace(/[\x00-\x1F\x7F]/g, '');
  }
  resolvePaths(raw);

  const entries = raw.map(r => {
    const m = r.blocks.length ? r.blocks[0].method : 0;
    return {
      path: r.path, usize: r.usize, csize: r.blocks.reduce((s, b) => s + b.csize, 0),
      isDir: (r.attr & ATTR_DIR) !== 0, encrypted: !!r.enc, repaired: r.repaired, encoding: r.encoding,
      mtime: r.mtime, method: METHODS[m] || `method ${m}`, cipher: r.enc ? CIPHERS[r.enc.method] : null,
      _blocks: r.blocks, _enc: r.enc,
    };
  });

  const readBlocks = async e => Promise.all(e._blocks.map(async b => {
    const d = await src.read(b.pos, b.csize);
    if (d.length < b.csize) throw corrupt('파일이 잘렸어요');
    return d;
  }));

  async function extractOne(e, password) {
    if (e.isDir) return new Uint8Array(0);
    if (!e._blocks.length) {
      if (e.usize !== 0) throw corrupt('데이터 블록이 없어요');
      return new Uint8Array(0);
    }
    let sum = 0;
    for (const b of e._blocks) sum += b.usize;
    if (sum !== e.usize) throw corrupt('크기가 맞지 않아요');
    const cipher = await makeCipher(e, password);
    const parts = await readBlocks(e);
    await checkAuth(cipher, parts);
    const out = [];
    for (let i = 0; i < parts.length; i++) {
      const b = e._blocks[i];
      const plain = await guarded(cipher, async () => {
        const data = cipher ? cipher.decrypt(parts[i]) : parts[i];
        const p = await decompress(b.method, data, b.usize);
        if (p.length !== b.usize) throw corrupt('크기가 맞지 않아요');
        if (crc32(p) !== b.crc) throw corrupt(`'${e.path}' 검사값(CRC)이 맞지 않아요`);
        return p;
      });
      out.push(plain);
    }
    return out.length === 1 ? out[0] : concat(out);
  }

  // Solid: every file's blocks form one compressed stream; decode once per password and keep it.
  let solidCache = null;
  async function solidAll(password) {
    if (solidCache && solidCache.password === password) return solidCache.map;
    const files = entries.filter(e => !e.isDir);
    const map = new Map();
    const allBlocks = files.flatMap(e => e._blocks);
    if (!allBlocks.length) {
      for (const e of files) { if (e.usize !== 0) throw corrupt('데이터 블록이 없어요'); map.set(e, new Uint8Array(0)); }
      solidCache = { password, map };
      return map;
    }
    const method = allBlocks[0].method;
    if (allBlocks.some(b => b.method !== method)) throw corrupt('압축 방식이 섞여 있어요');
    const chunks = [];
    let weak = false;
    for (const e of files) {
      if (!e._blocks.length) continue;
      const cipher = await makeCipher(e, password);
      if (cipher?.weak) weak = true;
      const parts = await readBlocks(e);
      await checkAuth(cipher, parts);
      for (const p of parts) chunks.push(cipher ? cipher.decrypt(p) : p);
    }
    let total = 0, n = 0, fileTotal = 0;
    for (const b of allBlocks) total += b.usize;
    for (const e of files) fileTotal += e.usize;
    if (total !== fileTotal) throw corrupt('크기가 맞지 않아요');
    for (const ch of chunks) n += ch.length;
    const all = new Uint8Array(n);
    let o = 0;
    for (const ch of chunks) { all.set(ch, o); o += ch.length; }
    const out = await guarded({ weak }, async () => {
      const r = await decompress(method, all, total);
      if (r.length !== total) throw corrupt('크기가 맞지 않아요');
      let p = 0;
      for (const b of allBlocks) {
        if (crc32(r.subarray(p, p + b.usize)) !== b.crc) throw corrupt('검사값(CRC)이 맞지 않아요');
        p += b.usize;
      }
      return r;
    });
    let p = 0;
    for (const e of files) { map.set(e, out.subarray(p, p + e.usize)); p += e.usize; }
    solidCache = { password, map };
    return map;
  }

  const a = {
    type: 'egg', entries, overlaps: 0, comment: '', solid, volumeCount: segs.length,
    encrypted: entries.some(e => e.encrypted),
    async extract(e, opt = {}) {
      if (e.isDir) return new Uint8Array(0);
      if (solid) return (await solidAll(opt.password ?? openPassword)).get(e);
      return extractOne(e, opt.password ?? openPassword);
    },
    async extractMany(list, opt = {}) {
      const out = new Map();
      const sm = solid && list.some(e => !e.isDir) ? await solidAll(opt.password ?? openPassword) : null;
      for (const e of list) {
        if (!e.isDir) out.set(e, sm ? sm.get(e) : await extractOne(e, opt.password ?? openPassword));
        opt.onEach?.(e);
      }
      return out;
    },
  };
  return a;
}
