// v14: small pure helpers for the video editing tools (no engine, unit-tested).

/* ───────────── MP4 / MOV boxes ───────────── */

const fourcc = (b, o) => String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);
const u32 = (b, o) => ((b[o] << 24) >>> 0) + (b[o + 1] << 16) + (b[o + 2] << 8) + b[o + 3];
const u64 = (b, o) => u32(b, o) * 2 ** 32 + u32(b, o + 4);
const i32 = (b, o) => (b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3];
const i64 = (b, o) => i32(b, o) * 2 ** 32 + u32(b, o + 4);

/** Child boxes of bytes[start, end): [{ type, start (of the body), end }] */
function boxes(b, start = 0, end = b.length) {
  const out = [];
  let o = start;
  while (o + 8 <= end) {
    let size = u32(b, o), head = 8;
    const type = fourcc(b, o + 4);
    if (size === 1) { if (o + 16 > end) break; size = u64(b, o + 8); head = 16; }
    else if (size === 0) size = end - o;
    if (size < head || o + size > end) break;
    out.push({ type, start: o + head, end: o + size });
    o += size;
  }
  return out;
}
const child = (b, box, type) => boxes(b, box.start, box.end).find(x => x.type === type);

/** A short fingerprint of some bytes (FNV-1a, 2 x 32 bit): equal configs give equal strings. */
export function fingerprint(b) {
  let h1 = 0x811c9dc5, h2 = 0x01000193 ^ b.length;
  for (let i = 0; i < b.length; i++) { h1 = Math.imul(h1 ^ b[i], 16777619); h2 = Math.imul(h2 ^ b[i], 2246822519); }
  return `${(h1 >>> 0).toString(16)}${(h2 >>> 0).toString(16)}:${b.length}`;
}

const u16 = (b, o) => (b[o] << 8) | b[o + 1];
/** MPEG-4 descriptor walk inside esds: → { objectType, dsi (AudioSpecificConfig bytes) } */
function esdsConfig(b, start, end) {
  let objectType = 0, dsi = new Uint8Array(0);
  const walk = (o, stop) => {
    while (o + 2 <= stop) {
      const tag = b[o++];
      let len = 0, k = 0;
      do { len = (len << 7) | (b[o] & 0x7f); } while (b[o++] & 0x80 && ++k < 4);
      const body = o, next = Math.min(stop, o + len);
      if (tag === 0x03) walk(body + 3 + (b[body + 2] & 0x80 ? 2 : 0) + (b[body + 2] & 0x40 ? 1 + b[body + 3] : 0) + (b[body + 2] & 0x20 ? 2 : 0), next);
      else if (tag === 0x04) { objectType = b[body]; walk(body + 13, next); }
      else if (tag === 0x05) dsi = b.subarray(body, next);
      o = next;
    }
  };
  walk(start + 4, end); // after version/flags
  return { objectType, dsi };
}
/**
 * What a decoder needs to know about a track, as a fingerprint: the codec, the picture size or the sound's
 * channels and rate, and the codec's set-up box (avcC/hvcC/av1C/vpcC; for AAC the AudioSpecificConfig).
 * Leaves out what differs between otherwise identical files: bit rate boxes (btrt), esds bit rates, names.
 */
function sampleConfig(b, stsd, kind) {
  const entry = boxes(b, stsd.start + 8, stsd.end)[0]; // version/flags + entry count, then the entries
  if (!entry) return null;
  const type = fourcc(b, entry.start - 4);
  const parts = [type];
  let kids = entry.start;
  if (kind === 'vide') { parts.push(u16(b, entry.start + 24), u16(b, entry.start + 26)); kids = entry.start + 78; }
  else if (kind === 'soun') {
    const ver = u16(b, entry.start + 8);
    parts.push(u16(b, entry.start + 16), u16(b, entry.start + 18), u32(b, entry.start + 24) >>> 16);
    kids = entry.start + 28 + (ver === 1 ? 16 : ver === 2 ? 36 : 0);
  } else return fingerprint(b.subarray(entry.start, entry.end));
  const bytes = [];
  for (const k of boxes(b, kids, entry.end)) {
    if (k.type === 'btrt') continue;
    if (k.type === 'wave') { // QuickTime keeps the AAC set-up one level down
      for (const w of boxes(b, k.start, k.end)) if (w.type === 'esds') { const e = esdsConfig(b, w.start, w.end); parts.push(`esds${e.objectType}`); bytes.push(...e.dsi); }
      continue;
    }
    if (k.type === 'esds') { const e = esdsConfig(b, k.start, k.end); parts.push(`esds${e.objectType}`); bytes.push(...e.dsi); continue; }
    if (/^(avcC|hvcC|av1C|vpcC|dOps|dfLa|alac|dac3|dec3|colr|pasp|fiel|clap)$/.test(k.type)) { parts.push(k.type); bytes.push(...b.subarray(k.start, k.end)); }
  }
  return `${parts.join('/')}#${fingerprint(new Uint8Array(bytes))}`;
}

/**
 * The tracks of an MP4/MOV moov box: [{ kind: 'vide'|'soun'|…, timescale, config (fingerprint of what a
 * decoder needs: codec, size, set-up), skip (s): media skipped at the start by an edit list }].
 */
export function parseMoov(b, moov = { start: 0, end: b.length }) {
  const tracks = [];
  for (const trak of boxes(b, moov.start, moov.end).filter(x => x.type === 'trak')) {
    const mdia = child(b, trak, 'mdia');
    if (!mdia) continue;
    const hdlr = child(b, mdia, 'hdlr'), mdhd = child(b, mdia, 'mdhd');
    const kind = hdlr ? fourcc(b, hdlr.start + 8) : '?';
    const timescale = mdhd ? (b[mdhd.start] === 1 ? u32(b, mdhd.start + 20) : u32(b, mdhd.start + 12)) : 0;
    const stbl = child(b, child(b, mdia, 'minf') || { start: 0, end: 0 }, 'stbl');
    const stsd = stbl && child(b, stbl, 'stsd');
    let skip = 0;
    const edts = child(b, trak, 'edts'), elst = edts && child(b, edts, 'elst');
    if (elst && timescale) {
      const v1 = b[elst.start] === 1, n = u32(b, elst.start + 4), size = v1 ? 20 : 12;
      for (let k = 0, o = elst.start + 8; k < n && o + size <= elst.end; k++, o += size) {
        const mediaTime = v1 ? i64(b, o + 8) : i32(b, o + 4);
        if (mediaTime >= 0) { skip = mediaTime / timescale; break; } // the first edit that shows media
      }
    }
    // the display matrix (tkhd): how players turn or mirror the picture. [a, b, c, d] rounded to -1/0/1
    const tkhd = child(b, trak, 'tkhd');
    let matrix = null;
    if (tkhd) {
      const m = tkhd.start + (b[tkhd.start] === 1 ? 52 : 40);
      if (m + 36 <= tkhd.end) matrix = [i32(b, m), i32(b, m + 4), i32(b, m + 12), i32(b, m + 16)].map(x => Math.round(x / 65536));
    }
    tracks.push({ kind, timescale, config: stsd ? sampleConfig(b, stsd, kind) : null, skip, matrix });
  }
  return tracks;
}

/**
 * Read the tracks of an MP4/MOV Blob without loading its media data: walks the top-level boxes by their
 * headers and reads only the moov box. → tracks (see parseMoov) or null (not MP4/MOV, or no moov).
 */
export async function mp4Tracks(blob, { maxMoov = 64 * 2 ** 20 } = {}) {
  const read = async (a, n) => new Uint8Array(await blob.slice(a, a + n).arrayBuffer());
  let o = 0;
  const first = await read(0, 12);
  if (first.length < 12 || !/^(ftyp|moov|free|skip|wide|mdat|pnot)$/.test(fourcc(first, 4))) return null;
  while (o + 8 <= blob.size) {
    const h = await read(o, 16);
    let size = u32(h, 0), head = 8;
    const type = fourcc(h, 4);
    if (size === 1) { size = u64(h, 8); head = 16; } else if (size === 0) size = blob.size - o;
    if (size < head) return null;
    if (type === 'moov') {
      if (size > maxMoov) return null;
      const b = await read(o, size);
      return parseMoov(b, { start: head, end: b.length });
    }
    o += size;
  }
  return null;
}

/**
 * Can these files be joined by copying (no new compression)? Only when every file has the same video and sound
 * set-up byte for byte (same codec, size and decoder settings: clips from one phone or one export) and none
 * was cut with an edit list (its hidden lead-in frames would show).
 */
export function canCopyJoin(list) {
  if (list.length < 2 || list.some(t => !t)) return false;
  const sig = tr => {
    const v = tr.filter(x => x.kind === 'vide'), s = tr.filter(x => x.kind === 'soun');
    if (v.length !== 1 || s.length > 1) return null;
    if (v[0].skip > 0.15) return null; // a cut with lead-in frames (B-frame delay is shorter than this)
    // the display matrix too: a portrait and a landscape clip from one phone share the same set-up
    return `${v[0].config}|${v[0].matrix?.join(',') ?? '-'}|${s[0]?.config ?? '-'}`;
  };
  const sigs = list.map(sig);
  return sigs.every(x => x && x === sigs[0]);
}

/** a mirrored picture (display matrix with a negative determinant) */
export const isMirrored = m => !!m && m[0] * m[3] - m[1] * m[2] < 0;

/* ───────────── codecs ───────────── */

const MP4_VIDEO = new Set(['h264', 'hevc', 'av1', 'vp9', 'mpeg4']);
const MP4_AUDIO = new Set(['aac', 'mp3', 'opus', 'flac', 'alac', 'ac3', 'eac3']);
/** Can these streams be copied into an MP4 as they are? (probe codec names; null = no such stream) */
export function mp4Copyable(video, audio) {
  return (!video || MP4_VIDEO.has(video.codec)) && (!audio || MP4_AUDIO.has(audio.codec));
}

/* ───────────── rotation ───────────── */

/**
 * New display rotation (degrees counter-clockwise, as ffmpeg's -display_rotation takes it) after turning a
 * video that already shows turned by `current` (counter-clockwise, 0/90/180/270) by one more step.
 */
export function rotateBy(current, action) {
  const add = { cw: -90, ccw: 90, 180: 180 }[action] ?? 0;
  return (((current + add) % 360) + 360) % 360;
}

/* ───────────── crop ───────────── */

/** Centred crop of a w x h picture to aspect "9:16" etc. → { w, h, x, y } (even numbers), or null if it already fits. */
export function cropRect(w, h, aspect) {
  const [a, b] = String(aspect).split(':').map(Number);
  if (!(a > 0 && b > 0 && w > 0 && h > 0)) return null;
  const even = n => Math.max(2, Math.floor(n / 2) * 2);
  let cw = w, ch = h;
  if (w / h > a / b) cw = even(h * a / b); else ch = even(w * b / a);
  cw = Math.min(cw, even(w)); ch = Math.min(ch, even(h));
  if (Math.abs(cw - w) <= 2 && Math.abs(ch - h) <= 2) return null;
  const off = n => Math.max(0, Math.floor(n / 2) * 2);
  return { w: cw, h: ch, x: off((w - cw) / 2), y: off((h - ch) / 2) };
}

/** The crop ffmpeg's cropdetect settled on (its last report) → { w, h, x, y } or null. */
export function parseCropdetect(log) {
  const all = [...String(log).matchAll(/crop=(\d+):(\d+):(\d+):(\d+)/g)];
  if (!all.length) return null;
  const [, w, h, x, y] = all[all.length - 1];
  return { w: +w, h: +h, x: +x, y: +y };
}

/* ───────────── speed ───────────── */

/** atempo takes 0.5…2 per step (newer ffmpeg up to 100, but chained steps sound cleaner): 4 → "atempo=2,atempo=2" */
export function atempoChain(speed) {
  if (!(speed > 0)) throw new Error('speed');
  const parts = [];
  let s = speed;
  while (s > 2 + 1e-9) { parts.push(2); s /= 2; }
  while (s < 0.5 - 1e-9) { parts.push(0.5); s /= 0.5; }
  if (Math.abs(s - 1) > 1e-9 || !parts.length) parts.push(+s.toFixed(6));
  return parts.map(p => `atempo=${p}`).join(',');
}

/* ───────────── target size ───────────── */

const HEIGHTS = [2160, 1440, 1080, 720, 540, 480, 360, 240];
/**
 * Bit rates for a file of `bytes` from a video of `duration` s, w x h at `fps`, with or without sound.
 * Aims a little under the limit (the container takes a few %, and a one-pass encode lands within a few %).
 * Lowers the picture size when the bits per pixel would get too few to look good, and the sound rate when the
 * budget is very small. → { videoKbps, audioKbps, height (short side, null = keep) } or { tooSmall: minBytes }.
 */
export function targetPlan({ bytes, duration, width, height, fps = 30, sound = true }) {
  if (!(bytes > 0 && duration > 0)) throw new Error('target');
  const total = bytes * 8 * 0.95 / duration / 1000; // kbps for everything
  let audioKbps = !sound ? 0 : total > 3000 ? 160 : total > 600 ? 128 : total > 250 ? 96 : 64;
  const videoKbps = Math.floor(total - audioKbps);
  const minVideo = 80;
  if (videoKbps < minVideo) return { tooSmall: Math.ceil((minVideo + audioKbps) * 1000 * duration / 8 / 0.95) };
  // bits per pixel per frame: x264 (veryfast) needs about 0.05 for a clean picture; below 0.045 step the size down
  const short = Math.min(width, height), rate = fps > 0 && fps < 121 ? fps : 30;
  const bpp = s => videoKbps * 1000 / ((width * height) * (s / short) ** 2 * rate);
  let target = null;
  if (bpp(short) < 0.045) {
    for (const s of HEIGHTS) {
      if (s >= short) continue;
      target = s;
      if (bpp(s) >= 0.045) break;
    }
  }
  return { videoKbps, audioKbps, height: target };
}

/** "1:05", "65", "1:02:03.5" → seconds; '' → null; anything else → NaN. */
export function parseClock(v) {
  const s = String(v ?? '').trim();
  if (!s) return null;
  if (!/^\d+(:\d{1,2}){0,2}(\.\d+)?$/.test(s)) return NaN;
  return s.split(':').reduce((acc, part) => acc * 60 + Number(part), 0);
}

/** 75.5 → "1:15.5", 3725 → "1:02:05" (tenths only when there are any). */
export function clock(sec) {
  if (sec == null || !Number.isFinite(sec)) return '?';
  const t = Math.max(0, Math.round(sec * 10) / 10);
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
  const ss = (s < 10 ? '0' : '') + (Number.isInteger(s) ? String(s) : s.toFixed(1));
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}
