// Filename decoding and repair: the Korean-specific part of unpacking.
// - ZIPs made on Korean Windows store names in CP949 without the UTF-8 flag → garbled elsewhere.
// - macOS stores Hangul decomposed (NFD: ㅎ+ㅏ+ㄴ) → looks split on Windows.
// - Tools that already decoded CP949 bytes as Latin-1/CP437 leave mojibake like "ÇÑ±Û".

const dec = {};
function decoder(label) {
  if (!(label in dec)) {
    try { dec[label] = new TextDecoder(label, { fatal: true }); } catch { dec[label] = null; }
  }
  return dec[label];
}

function tryDecode(bytes, label) {
  if (label === 'euc-kr' || label === 'cp949') return decodeCp949(bytes);
  const d = decoder(label);
  if (!d) return null;
  try { return d.decode(bytes); } catch { return null; }
}

// CP437 (the ZIP spec's default code page) high half, for the "no flag, not CP949" case.
const CP437_HI = 'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■\u00a0';
function cp437(bytes) {
  let s = '';
  for (const b of bytes) s += b < 128 ? String.fromCharCode(b) : CP437_HI[b - 128];
  return s;
}

/* ── CP949 (UHC) codec, built from strict EUC-KR + the UHC extension rule ──
   Platforms disagree: browsers' "euc-kr" is full UHC, Node's ICU one drops the 8,822 extension
   syllables (뷁, 똠 …) silently even with fatal:true. Our own table makes both behave the same. */
let KS = null, KS_REV = null, EXT = null, EXT_REV = null;
function buildCp949() {
  KS = new Map(); KS_REV = new Map();
  const d = new TextDecoder('euc-kr');
  const ksSyll = new Set();
  for (let lead = 0xA1; lead <= 0xFE; lead++) for (let trail = 0xA1; trail <= 0xFE; trail++) {
    const s = d.decode(Uint8Array.of(lead, trail));
    if (s.length !== 1 || s === '\uFFFD' || s.charCodeAt(0) < 0x80) continue;
    const code = (lead << 8) | trail;
    KS.set(code, s);
    if (!KS_REV.has(s)) KS_REV.set(s, code);
    const c = s.charCodeAt(0);
    if (c >= 0xAC00 && c <= 0xD7A3) ksSyll.add(c);
  }
  for (const [code, ch] of [[0xA2E6, '€'], [0xA2E7, '®']]) { KS.set(code, ch); KS_REV.set(ch, code); } // added to CP949 later; ICU lacks them
  EXT = [];
  for (let c = 0xAC00; c <= 0xD7A3; c++) if (!ksSyll.has(c)) EXT.push(String.fromCharCode(c));
  EXT_REV = new Map(EXT.map((ch, i) => [ch, i]));
}
const trailIndex = t => t >= 0x41 && t <= 0x5A ? t - 0x41 : t >= 0x61 && t <= 0x7A ? 26 + t - 0x61 : t >= 0x81 && t <= 0xFE ? 52 + t - 0x81 : -1;
const TRAILS = [...Array(26).keys()].map(i => 0x41 + i).concat([...Array(26).keys()].map(i => 0x61 + i), [...Array(126).keys()].map(i => 0x81 + i));
function extIndex(lead, trail) {
  const t = trailIndex(trail);
  if (t < 0) return -1;
  if (lead >= 0x81 && lead <= 0xA0) return (lead - 0x81) * 178 + t;
  if (lead >= 0xA1 && lead <= 0xC6 && trail <= 0xA0) return 32 * 178 + (lead - 0xA1) * 84 + t;
  return -1;
}
/** Decode CP949 bytes; returns null on any invalid sequence. */
export function decodeCp949(bytes) {
  if (!KS) buildCp949();
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    if (b < 0x80) { out += String.fromCharCode(b); continue; }
    const t = bytes[i + 1];
    if (t === undefined || b === 0x80 || b === 0xFF) return null;
    const code = (b << 8) | t;
    let ch = KS.get(code);
    if (ch === undefined) {
      const k = extIndex(b, t);
      ch = k >= 0 && k < EXT.length ? EXT[k] : undefined;
    }
    if (ch === undefined) return null;
    out += ch; i++;
  }
  return out;
}
/** Encode to CP949 (used by tests and by "repair" previews); throws on characters CP949 lacks. */
export function encodeCp949(str) {
  if (!KS) buildCp949();
  const out = [];
  for (const ch of str) {
    const c = ch.charCodeAt(0);
    if (c < 0x80) { out.push(c); continue; }
    const ks = KS_REV.get(ch);
    if (ks !== undefined) { out.push(ks >> 8, ks & 0xFF); continue; }
    const k = EXT_REV.get(ch);
    if (k === undefined) throw new Error(`CP949로 표현 못 하는 글자: ${ch}`);
    let lead, t;
    if (k < 32 * 178) { lead = 0x81 + Math.floor(k / 178); t = k % 178; }
    else { const r = k - 32 * 178; lead = 0xA1 + Math.floor(r / 84); t = r % 84; }
    out.push(lead, TRAILS[t]);
  }
  return Uint8Array.from(out);
}
export function cp949ExtCount() { if (!KS) buildCp949(); return EXT.length; }
const isKsSyllable = ch => { if (!KS) buildCp949(); return KS_REV.has(ch); };

const HANGUL = /[\uAC00-\uD7A3]/g;
const JAMO = /[\u1100-\u11FF\u3130-\u318F]/g;
const count = (s, re) => (s.match(re) || []).length;

/** Plausibility score of a decoded name: Hangul syllables good, rare CJK/symbols bad. */
function score(s) {
  if (s == null) return -Infinity;
  let v = 0;
  for (const ch of s.match(HANGUL) || []) v += isKsSyllable(ch) ? 3 : 0.3; // extension syllables are rare in real names
  v += count(s, /[\x20-\x7E]/g) * 1;
  v += count(s, /[\u3040-\u30FF]/g) * 1;  // full-width kana: genuine Japanese
  v -= count(s, /[\uFF61-\uFF9F]/g) * 3;  // half-width kana: CP949 bytes misread as Shift-JIS
  v -= count(s, /[\uFFFD\u0080-\u00BF\u00C0-\u00FF]/g) * 3;
  v -= count(s, /[\u2500-\u25FF]/g) * 4; // box drawing = CP437 mojibake
  v -= count(s, /[\x00-\x1F]/g) * 10;
  return v;
}

/**
 * Decode a raw archive filename.
 * @param {Uint8Array} bytes raw name bytes
 * @param {boolean} utf8Flag the ZIP general-purpose bit 11
 * @returns {{name:string, encoding:string, repaired:boolean}}
 */
export function decodeName(bytes, utf8Flag = false) {
  const ascii = bytes.every(b => b < 0x80);
  if (ascii) return { name: new TextDecoder().decode(bytes), encoding: 'ascii', repaired: false };
  const utf8 = tryDecode(bytes, 'utf-8');
  if (utf8Flag && utf8 != null) return normalize(utf8, 'utf-8', false);
  // No flag: valid UTF-8 that contains Hangul is almost always really UTF-8 (CP949 rarely validates).
  const cands = [];
  if (utf8 != null) cands.push([utf8, 'utf-8', 1.0]);
  const k = tryDecode(bytes, 'euc-kr'); // WHATWG "euc-kr" = Windows-949 (UHC), covers all 11,172 syllables
  if (k != null) cands.push([k, 'cp949', 0.9]);
  const j = tryDecode(bytes, 'shift_jis');
  if (j != null) cands.push([j, 'shift_jis', 0.5]);
  const g = tryDecode(bytes, 'gbk');
  if (g != null) cands.push([g, 'gbk', 0.4]);
  cands.push([cp437(bytes), 'cp437', 0.1]);
  let best = cands[0];
  for (const c of cands) if (score(c[0]) + c[2] > score(best[0]) + best[2]) best = c;
  return normalize(best[0], best[1], best[1] !== 'utf-8' && best[1] !== 'cp437');
}

function normalize(name, encoding, repaired) {
  const nfc = name.normalize('NFC');
  return { name: nfc, encoding, repaired: repaired || nfc !== name };
}

/** True if the string contains decomposed (NFD) Hangul jamo that NFC would join. */
export function hasDecomposedHangul(s) {
  return /[\u1100-\u11FF]/.test(s) && s.normalize('NFC') !== s;
}

/**
 * Repair an already-decoded name that is mojibake (CP949 bytes shown as Latin-1/CP1252/CP437).
 * Returns the repaired string, or the input unchanged if no better reading exists.
 */
export function fixMojibake(s) {
  let out = s.normalize('NFC');
  if (!/[\u0080-\u00FF\u2500-\u25FF\u0192\u20A7\u2310]/.test(out)) return out;
  const tries = [];
  // Latin-1 / CP1252 reading: code points < 256 are the bytes.
  if ([...out].every(c => c.charCodeAt(0) < 256)) tries.push(Uint8Array.from([...out].map(c => c.charCodeAt(0))));
  // CP437 reading.
  const back = [];
  let ok = true;
  for (const c of out) {
    const code = c.charCodeAt(0);
    if (code < 128) back.push(code);
    else { const i = CP437_HI.indexOf(c); if (i < 0) { ok = false; break; } back.push(i + 128); }
  }
  if (ok) tries.push(Uint8Array.from(back));
  let best = out, bestScore = score(out);
  for (const b of tries) {
    for (const label of ['euc-kr', 'utf-8']) {
      const t = tryDecode(b, label);
      if (t != null && score(t) > bestScore + 2) { best = t.normalize('NFC'); bestScore = score(t); }
    }
  }
  return best;
}

/** Make an archive path safe to write: no "..", no absolute or drive paths, no control chars. */
export function safePath(p) {
  const parts = p.replace(/\\/g, '/').split('/')
    .filter(x => !/^[A-Za-z]:$/.test(x.trim()))
    .map(x => x.replace(/[\x00-\x1F\u202A-\u202E\u2066-\u2069]/g, '').replace(/[<>:"|?*]/g, '_').trim().replace(/[. ]+$/, ''))
    .filter(x => x && x !== '.' && x !== '..');
  return parts.join('/');
}
