// ALZ (ALZip, older format) reader: Store/Deflate/ALZ-bzip2, ZipCrypto, split .alz + .a00 …
// Port of unalz (MIT, alkegi) — see THIRD_PARTY_NOTICES.md.
//   const a = await openAlz(blob, {name, password, volumes})   // volumes: the .a00, .a01 … Blobs in order
import { crc32 } from './bytes.js';
import { decodeName, encodeCp949 } from './names.js';
import { PasswordError, ZipCryptoKeys, inflateRaw } from './zip.js';
import { Joined, Cursor, EOFError } from './volumes.js';
import { unalzBzip2 } from './bzip2.js';

const SIG_ALZ = 0x015a4c41;      // "ALZ\x01"
const SIG_LOCAL = 0x015a4c42;    // "BLZ\x01"
const SIG_CENTRAL = 0x015a4c43;  // "CLZ\x01"
const SIG_EOCD = 0x025a4c43;     // "CLZ\x02"
const SIG_COMMENT = 0x015a4c45;  // "ELZ\x01"
const SIG_SPLIT = 0x035a4c43;    // "CLZ\x03"

const DESC_ENCRYPTED = 0x01, DESC_DATA_DESCR = 0x08, ATTR_DIR = 0x10;
const METHODS = ['Store', 'Bzip2', 'Deflate'];
const VOLUME_HEADER = 8, VOLUME_TRAILER = 16;

const CORRUPT = '알집 ALZ 파일이 손상됐어요.';
const corrupt = (why = '') => new Error(why ? `${CORRUPT} (${why})` : CORRUPT);

/** "x.alz" → name of continuation part k (1 → x.a00, 101 → x.b00). */
function partName(name, k) {
  const suffix = String.fromCharCode(0x61 + Math.floor((k - 1) / 100)) + String((k - 1) % 100).padStart(2, '0');
  const stem = (name || '').replace(/\.[^./]*$/, '');
  return stem ? `${stem}.${suffix}` : `.${suffix}`;
}

function dosToDate(v) {
  const day = (v >>> 16) & 0x1F, month = (v >>> 21) & 0x0F;
  if (month < 1 || month > 12 || day < 1) return null;
  return new Date(((v >>> 25) & 0x7F) + 1980, month - 1, day, (v >>> 11) & 0x1F, (v >>> 5) & 0x3F, (v & 0x1F) * 2);
}

/** CP949 bytes of the password (ALZip derives ZIP keys from those); UTF-8 if CP949 can't express it. */
function passwordBytes(pw) {
  try { return encodeCp949(pw); } catch { return new TextEncoder().encode(pw); }
}

/**
 * Open an ALZ archive.
 * @param {Blob} blob the .alz file (first part)
 * @param {{name?:string, password?:string, volumes?:Blob[]}} opt volumes = .a00, .a01 … in order
 */
export async function openAlz(blob, { name = '', password: openPassword, volumes = [] } = {}) {
  const parts = [blob, ...(volumes || [])];
  const segs = parts.map((b, i) => {
    const head = i === 0 ? 0 : VOLUME_HEADER;
    const tail = i === parts.length - 1 ? 0 : VOLUME_TRAILER;
    if (b.size < head + tail) throw corrupt('조각 크기가 이상해요');
    return { blob: b, start: head, size: b.size - head - tail };
  });
  const src = new Joined(segs);
  const lastBlob = parts[parts.length - 1];
  const tail = lastBlob.size >= 16 ? new Uint8Array(await lastBlob.slice(lastBlob.size - 16).arrayBuffer()) : new Uint8Array(16);
  const commentSize = (tail[4] | (tail[5] << 8) | (tail[6] << 16) | (tail[7] << 24)) >>> 0;

  const c = new Cursor(src);
  const entries = [];
  const maxEntries = Math.min(1_000_000, Math.floor(src.size / 14) + 16);
  let seenHeader = false, seenCentral = false, sawSplit = false, truncated = false;
  for (;;) {
    let sig;
    try { sig = await c.u32(); } catch (err) {
      if (!(err instanceof EOFError)) throw err;
      if (!seenHeader) throw new Error('알집 ALZ 파일이 아니에요.');
      if (!seenCentral) truncated = true;
      break;
    }
    if (!seenHeader && sig !== SIG_ALZ) throw new Error('알집 ALZ 파일이 아니에요.');
    if (sig === SIG_ALZ) {
      try { await c.bytes(4); } catch { throw corrupt(); }
      seenHeader = true;
    } else if (sig === SIG_LOCAL) {
      if (entries.length >= maxEntries) throw corrupt('항목 수가 비정상적이에요');
      try { entries.push(await readLocal(c)); } catch (err) {
        if (err instanceof EOFError) { truncated = true; break; }
        throw err;
      }
      const last = entries[entries.length - 1];
      if (last._pos + last.csize > src.size) { truncated = true; break; }
    } else if (sig === SIG_CENTRAL) {
      try { await c.bytes(12); } catch { truncated = true; break; }
      seenCentral = true;
    } else if (sig === SIG_EOCD) {
      break;
    } else if (sig === SIG_COMMENT) {
      if (commentSize > 4) c.skip(commentSize - 4);
    } else if (sig === SIG_SPLIT) {
      sawSplit = true;
    } else {
      if (seenCentral) break;
      throw corrupt();
    }
  }
  // A cut-off index means a missing part (or a damaged file): ask for the next piece.
  if (truncated) {
    // Every part but the last ends in a split trailer whose last 4 bytes are "CLZ\x03".
    const endsInSplit = (tail[12] | (tail[13] << 8) | (tail[14] << 16) | (tail[15] << 24)) >>> 0 === SIG_SPLIT;
    if (sawSplit || endsInSplit) throw new Error(`나눠진 압축의 다음 조각(${partName(name, parts.length)})이 필요해요.`);
    throw corrupt('파일이 잘렸어요');
  }

  const read = async e => {
    const d = await src.read(e._pos, e.csize);
    if (d.length < e.csize) throw corrupt('파일이 잘렸어요');
    return d;
  };

  async function extractOne(e, password) {
    if (e.isDir) return new Uint8Array(0);
    let keys = null;
    if (e.encrypted) {
      if (password == null) throw new PasswordError('암호가 필요해요.');
      if (!e._check) throw corrupt();
      keys = new ZipCryptoKeys('');
      for (const b of passwordBytes(password)) keys.update(b);
      const head = keys.decrypt(e._check);
      const want = e._dataDescr ? (e._time >>> 8) & 0xFF : e._crc >>> 24;
      if (head[11] !== want) throw new PasswordError('암호가 틀렸어요.');
    }
    let data = await read(e);
    if (keys) data = keys.decrypt(data);
    let out;
    try {
      if (e._method === 0) out = data;
      else if (e._method === 2) {
        try { out = await inflateRaw(data, e.usize); } catch (err) {
          if (/압축 폭탄/.test(err.message)) throw err;
          throw corrupt('Deflate');
        }
      } else if (e._method === 1) out = unalzBzip2(data, e.usize);
      else throw new Error(`지원하지 않는 ALZ 압축 방식이에요(${e._method}).`);
      if (out.length !== e.usize) throw corrupt(`'${e.path}' 크기가 맞지 않아요`);
      if (crc32(out) !== e._crc) throw corrupt(`'${e.path}' 검사값(CRC)이 맞지 않아요`);
    } catch (err) {
      // ZipCrypto's header check is one byte: a wrong password slips through 1 time in 256.
      if (keys && !/지원하지 않는/.test(err.message)) throw new PasswordError('암호가 틀렸어요.');
      throw err;
    }
    return out;
  }

  return {
    type: 'alz', entries, overlaps: 0, comment: '', volumeCount: parts.length,
    encrypted: entries.some(e => e.encrypted),
    extract: (e, opt = {}) => extractOne(e, opt.password ?? openPassword),
    async extractMany(list, opt = {}) {
      const out = new Map();
      for (const e of list) {
        if (!e.isDir) out.set(e, await extractOne(e, opt.password ?? openPassword));
        opt.onEach?.(e);
      }
      return out;
    },
  };
}

async function readLocal(c) {
  const head = await c.bytes(9);
  const nameLen = head[0] | (head[1] << 8);
  const attr = head[2];
  const time = (head[3] | (head[4] << 8) | (head[5] << 16) | (head[6] << 24)) >>> 0;
  const desc = head[7];
  const widths = { 0x00: 0, 0x10: 1, 0x20: 2, 0x40: 4, 0x80: 8 };
  const w = widths[desc & 0xF0];
  if (w === undefined) throw corrupt('크기 필드');
  let method = 0, crc = 0, csize = 0, usize = 0;
  const varInt = async () => { const b = await c.bytes(w); let v = 0; for (let i = w - 1; i >= 0; i--) v = v * 256 + b[i]; return v; };
  if (w > 0) {
    method = await c.u8();
    await c.u8();
    crc = await c.u32();
    csize = await varInt();
    usize = await varInt();
  }
  if (nameLen === 0 || nameLen > 4096) throw corrupt('파일 이름 길이');
  const rawName = await c.bytes(nameLen);
  const check = desc & DESC_ENCRYPTED ? await c.bytes(12) : null;
  const pos = c.pos;
  c.skip(csize);
  const d = decodeName(rawName, false);
  return {
    path: d.name.replace(/\\/g, '/').replace(/[\x00-\x1F\x7F]/g, ''),
    usize, csize, isDir: (attr & ATTR_DIR) !== 0, encrypted: (desc & DESC_ENCRYPTED) !== 0,
    repaired: d.repaired, encoding: d.encoding, mtime: dosToDate(time),
    method: METHODS[method] || `method ${method}`, cipher: desc & DESC_ENCRYPTED ? 'ZipCrypto' : null,
    _method: method, _crc: crc, _time: time, _dataDescr: (desc & DESC_DATA_DESCR) !== 0, _check: check, _pos: pos,
  };
}
