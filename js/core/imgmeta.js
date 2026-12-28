// Read and remove photo metadata (EXIF incl. GPS, XMP, IPTC, comments) without re-encoding the image:
// pixels stay bit-for-bit identical. JPEG, PNG and WebP. No DOM.
//
// Orientation is the one EXIF tag that changes how a photo looks, so it is kept (as a tiny EXIF block).

import { crc32 } from './bytes.js';

const u16 = (b, o, le) => le ? b[o] | (b[o + 1] << 8) : (b[o] << 8) | b[o + 1];
const u32 = (b, o, le) => le ? (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0 : ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
const ascii = (b, o, n) => String.fromCharCode(...b.subarray(o, o + n));

/** Parse a TIFF-structured EXIF block (starting at "II*\0"/"MM\0*"). Returns a short summary. */
export function readExif(tiff) {
  const out = { gps: null, make: '', model: '', date: '', orientation: 1, software: '' };
  if (tiff.length < 8) return out;
  const le = tiff[0] === 0x49;
  const str = (type, count, valOff) => {
    if (type !== 2) return '';
    const off = count <= 4 ? valOff : u32(tiff, valOff, le);
    if (off + count > tiff.length) return '';
    return new TextDecoder().decode(tiff.subarray(off, off + count)).replace(/\0+$/, '').trim();
  };
  const rational = off => { const n = u32(tiff, off, le), d = u32(tiff, off + 4, le); return d ? n / d : 0; };
  const ifd = (off, fn) => {
    if (off + 2 > tiff.length) return;
    const n = Math.min(u16(tiff, off, le), 500);
    for (let i = 0; i < n; i++) {
      const e = off + 2 + i * 12;
      if (e + 12 > tiff.length) return;
      fn(u16(tiff, e, le), u16(tiff, e + 2, le), u32(tiff, e + 4, le), e + 8);
    }
  };
  ifd(u32(tiff, 4, le), (tag, type, count, vo) => {
    if (tag === 0x010F) out.make = str(type, count, vo);
    else if (tag === 0x0110) out.model = str(type, count, vo);
    else if (tag === 0x0131) out.software = str(type, count, vo);
    else if (tag === 0x0132) out.date = str(type, count, vo);
    else if (tag === 0x0112) out.orientation = u16(tiff, vo, le) || 1;
    else if (tag === 0x8825) {
      const g = {};
      ifd(u32(tiff, vo, le), (t, ty, c, v) => {
        if (t === 1 || t === 3) g[t] = str(ty, c, v);
        if ((t === 2 || t === 4) && ty === 5 && c === 3) {
          const o = u32(tiff, v, le);
          if (o + 24 <= tiff.length) g[t] = rational(o) + rational(o + 8) / 60 + rational(o + 16) / 3600;
        }
      });
      if (g[2] != null && g[4] != null) out.gps = { lat: g[1] === 'S' ? -g[2] : g[2], lon: g[3] === 'W' ? -g[4] : g[4] };
      else if (Object.keys(g).length) out.gps = { lat: null, lon: null };
    }
  });
  return out;
}

/** Minimal big-endian EXIF block holding only Orientation. */
function orientationExif(o) {
  const b = new Uint8Array(26);
  b.set([0x4D, 0x4D, 0, 0x2A, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, o, 0, 0, 0, 0, 0, 0]);
  return b;
}

/* ───────── JPEG ───────── */
/**
 * Every marker segment, the entropy-coded scan data between them, and anything after EOI.
 * Phones append whole extra images after EOI (MPF depth/HDR gain maps, Samsung trailers, motion-photo
 * MP4s) and those carry their own EXIF/GPS, so they are reported as `trailer` and dropped on strip.
 */
function jpegSegments(b) {
  if (b[0] !== 0xFF || b[1] !== 0xD8) throw new Error('JPEG가 아니에요.');
  const segs = [{ m: 0xD8, start: 0, end: 2 }];
  let p = 2, trailer = null;
  while (p < b.length) {
    if (b[p] !== 0xFF) throw new Error('JPEG 구조가 깨졌어요.');
    const m = b[p + 1];
    if (m === 0xFF) { p++; continue; } // fill byte
    if (m === 0xD9) { segs.push({ m, start: p, end: p + 2 }); if (p + 2 < b.length) trailer = { start: p + 2, end: b.length }; break; }
    if ((m >= 0xD0 && m <= 0xD7) || m === 0x01) { segs.push({ m, start: p, end: p + 2 }); p += 2; continue; }
    if (p + 4 > b.length) throw new Error('JPEG 구조가 깨졌어요.');
    const len = u16(b, p + 2);
    if (len < 2 || p + 2 + len > b.length) throw new Error('JPEG 구조가 깨졌어요.');
    segs.push({ m, start: p, end: p + 2 + len });
    p += 2 + len;
    if (m === 0xDA) {
      // scan data runs until a real marker: FF followed by anything but 00 (stuffing), RSTn or FF (fill)
      let q = p;
      while (q + 1 < b.length && !(b[q] === 0xFF && b[q + 1] !== 0x00 && b[q + 1] !== 0xFF && (b[q + 1] < 0xD0 || b[q + 1] > 0xD7))) q++;
      if (q + 1 >= b.length) { segs.push({ m: 'data', start: p, end: b.length }); p = b.length; break; } // truncated: no EOI
      segs.push({ m: 'data', start: p, end: q });
      p = q;
    }
  }
  return { segs, trailer };
}

const isExifSeg = (b, s) => s.m === 0xE1 && ascii(b, s.start + 4, 6) === 'Exif\0\0';
const isJfif = (b, s) => s.m === 0xE0 && ascii(b, s.start + 4, 5) === 'JFIF\0';
const isIcc = (b, s) => s.m === 0xE2 && ascii(b, s.start + 4, 12) === 'ICC_PROFILE\0';
const isAdobe = (b, s) => s.m === 0xEE && ascii(b, s.start + 4, 5) === 'Adobe';

function jpegInfo(b) {
  const found = [];
  let exif = null;
  const { segs, trailer } = jpegSegments(b);
  for (const s of segs) {
    if (isExifSeg(b, s)) { exif = readExif(b.subarray(s.start + 10, s.end)); found.push('EXIF'); }
    else if (s.m === 0xE1) found.push('XMP');
    else if (s.m === 0xED) found.push('IPTC');
    else if (s.m === 0xFE) found.push('설명(comment)');
    else if (s.m === 0xE0 && !isJfif(b, s)) found.push('작은 미리보기 사진');
    else if (typeof s.m === 'number' && s.m >= 0xE2 && s.m <= 0xEF && !isIcc(b, s) && !isAdobe(b, s)) found.push(`APP${s.m - 0xE0}`);
  }
  if (trailer) found.push('뒤에 붙은 데이터(추가 사진·영상)');
  return { exif, found: [...new Set(found)] };
}

function jpegStrip(b) {
  const { segs } = jpegSegments(b);
  const keep = [];
  let orientation = 1;
  for (const s of segs) {
    if (isExifSeg(b, s)) { orientation = readExif(b.subarray(s.start + 10, s.end)).orientation; continue; }
    // keep: JFIF (APP0), ICC colour profile, Adobe (colour transform), and all image data; nothing after EOI
    const app = typeof s.m === 'number' && s.m >= 0xE0 && s.m <= 0xEF;
    const drop = (app && !isJfif(b, s) && !isIcc(b, s) && !isAdobe(b, s)) || s.m === 0xFE;
    if (!drop) keep.push(b.subarray(s.start, s.end));
  }
  if (orientation > 1 && orientation <= 8) {
    const ex = orientationExif(orientation);
    const seg = new Uint8Array(4 + 6 + ex.length);
    seg.set([0xFF, 0xE1, (seg.length - 2) >> 8, (seg.length - 2) & 255]);
    seg.set([0x45, 0x78, 0x69, 0x66, 0, 0], 4);
    seg.set(ex, 10);
    // right after SOI (and JFIF if present)
    const at = keep[1] && keep[1][1] === 0xE0 ? 2 : 1;
    keep.splice(at, 0, seg);
  }
  return concatAll(keep);
}

/* ───────── PNG ───────── */
const PNG_SIG = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];
// text, EXIF, time, and C2PA provenance (caBX) chunks
const PNG_META = new Set(['tEXt', 'zTXt', 'iTXt', 'eXIf', 'tIME', 'caBX']);
function pngChunks(b) {
  if (!PNG_SIG.every((v, i) => b[i] === v)) throw new Error('PNG가 아니에요.');
  const out = [];
  let p = 8;
  while (p + 12 <= b.length) {
    const len = u32(b, p);
    const type = ascii(b, p + 4, 4);
    if (p + 12 + len > b.length) throw new Error('PNG 구조가 깨졌어요.');
    out.push({ type, start: p, end: p + 12 + len, data: b.subarray(p + 8, p + 8 + len) });
    p += 12 + len;
    if (type === 'IEND') break;
  }
  return out;
}
function pngInfo(b) {
  const found = [];
  let exif = null;
  for (const c of pngChunks(b)) {
    if (c.type === 'eXIf') { exif = readExif(c.data); found.push('EXIF'); }
    else if (c.type === 'iTXt' && ascii(c.data, 0, 17) === 'XML:com.adobe.xmp') found.push('XMP');
    else if (c.type === 'tIME') found.push('수정 시각');
    else if (c.type === 'caBX') found.push('출처 기록(C2PA)');
    else if (PNG_META.has(c.type)) found.push('글 정보(text)');
  }
  return { exif, found: [...new Set(found)] };
}
function pngChunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)) >>> 0);
  return out;
}
function pngStrip(b) {
  const chunks = pngChunks(b);
  const ex = chunks.find(c => c.type === 'eXIf');
  const o = ex ? readExif(ex.data).orientation : 1;
  const parts = [b.subarray(0, 8)];
  for (const c of chunks) {
    if (PNG_META.has(c.type)) continue;
    if (c.type === 'IDAT' && o > 1 && o <= 8 && !parts.done) { parts.push(pngChunk('eXIf', orientationExif(o))); parts.done = true; }
    parts.push(b.subarray(c.start, c.end));
  }
  return concatAll(parts);
}

/* ───────── WebP (RIFF) ───────── */
function webpChunks(b) {
  if (ascii(b, 0, 4) !== 'RIFF' || ascii(b, 8, 4) !== 'WEBP') throw new Error('WebP가 아니에요.');
  const out = [];
  let p = 12;
  const end = Math.min(b.length, 8 + u32(b, 4, true));
  while (p + 8 <= end) {
    const type = ascii(b, p, 4), len = u32(b, p + 4, true);
    const next = p + 8 + len + (len & 1);
    if (p + 8 + len > b.length) throw new Error('WebP 구조가 깨졌어요.');
    out.push({ type, start: p, end: Math.min(next, b.length), data: b.subarray(p + 8, p + 8 + len) });
    p = next;
  }
  return out;
}
const webpExif = c => ascii(c.data, 0, 6) === 'Exif\0\0' ? c.data.subarray(6) : c.data;
function webpInfo(b) {
  const found = [];
  let exif = null;
  for (const c of webpChunks(b)) {
    if (c.type === 'EXIF') { exif = readExif(webpExif(c)); found.push('EXIF'); }
    if (c.type === 'XMP ') found.push('XMP');
  }
  return { exif, found };
}
function webpStrip(b) {
  const all = webpChunks(b);
  const ex = all.find(c => c.type === 'EXIF');
  const o = ex ? readExif(webpExif(ex)).orientation : 1;
  const keepO = o > 1 && o <= 8;
  const parts = [];
  for (const c of all) {
    if (c.type === 'EXIF' || c.type === 'XMP ') continue;
    if (c.type !== 'VP8X') { parts.push(b.subarray(c.start, c.end)); continue; }
    const copy = b.slice(c.start, c.end);
    copy[8] &= ~(0x08 | 0x04); // clear EXIF and XMP flags
    if (keepO) copy[8] |= 0x08;
    parts.push(copy);
  }
  if (keepO && all.some(c => c.type === 'VP8X')) {
    // an orientation-only EXIF chunk at the end (EXIF goes after the image data in WebP)
    const t = orientationExif(o);
    const ch = new Uint8Array(8 + t.length + (t.length & 1));
    ch.set([0x45, 0x58, 0x49, 0x46]);
    new DataView(ch.buffer).setUint32(4, t.length, true);
    ch.set(t, 8);
    parts.push(ch);
  }
  const body = concatAll(parts);
  const out = new Uint8Array(12 + body.length);
  out.set(b.subarray(0, 12));
  new DataView(out.buffer).setUint32(4, 4 + body.length, true);
  out.set(body, 12);
  return out;
}

function concatAll(parts) {
  const n = parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

const KINDS = { jpg: [jpegInfo, jpegStrip], png: [pngInfo, pngStrip], webp: [webpInfo, webpStrip] };
export const LOSSLESS_EXTS = Object.keys(KINDS);

/** What hidden information the photo carries: { exif: {gps, make, model, date, orientation}, found: [...] } */
export function metaInfo(bytes, ext) {
  const k = KINDS[ext];
  if (!k) return null;
  return k[0](bytes);
}

/** Remove metadata without touching pixels. Throws for formats it can't do losslessly. */
export function stripMeta(bytes, ext) {
  const k = KINDS[ext];
  if (!k) throw new Error(`${ext}는 무손실로 지울 수 없어요.`);
  return k[1](bytes);
}

/** Korean one-liner for the UI. */
export function describeMeta(info) {
  if (!info) return '';
  const bits = [];
  const e = info.exif;
  if (e?.gps) bits.push(e.gps.lat != null ? `위치(GPS ${e.gps.lat.toFixed(4)}, ${e.gps.lon.toFixed(4)})` : '위치(GPS)');
  if (e?.make || e?.model) bits.push(`기기 ${[e.make, e.model].filter(Boolean).join(' ')}`);
  if (e?.date) bits.push(`찍은 시각 ${e.date}`);
  for (const f of info.found) if (f !== 'EXIF') bits.push(f);
  return bits.join(' · ');
}
