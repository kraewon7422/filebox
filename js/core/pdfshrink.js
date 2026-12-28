// v9.1 PDF size reduction the way Acrobat's "Reduce File Size" and Ghostscript's /ebook work:
// only the photos are re-encoded, each to the resolution it is actually shown at on the page; text, lines and
// fonts are left exactly as they were (still selectable and sharp).
//
//   shrinkPdf(bytes, { target, gray, codec, onProgress, signal }) → { bytes, dpi, quality, changed, kept, total } | null
//
// codec.encode(src, w, h, newW, newH, quality, gray) → Uint8Array (a baseline JPEG)
//   src = { jpeg: Uint8Array } | { raw: Uint8Array, channels: 1 | 3 }   (8 bits per channel)
// The page / worker supplies the codec (OffscreenCanvas); Node tests pass a fake one.
// null means "no photo here can be made smaller": the caller falls back to something else.
import { PDFDocument, PDFName, PDFRawStream, PDFDict, PDFArray, PDFNumber, PDFRef, PDFBool, decodePDFRawStream } from '../../vendor/pdf-lib/pdf-lib.esm.min.js';

/** From best to smallest. dpi is the resolution a photo keeps at the size it is shown. */
export const LEVELS = [[220, 0.86], [180, 0.82], [150, 0.8], [150, 0.7], [120, 0.7], [100, 0.65], [85, 0.6], [72, 0.55], [60, 0.5], [50, 0.42]];
const MIN_BYTES = 12 * 1024;   // photos smaller than this are not worth touching
const GAIN = 0.9;              // a new copy is used only when it is at least 10% smaller

const N = s => PDFName.of(s);
const aborted = () => new DOMException('cancelled', 'AbortError');

/* ───────── content streams: where is each image drawn, and how big ───────── */

const WS = new Uint8Array(256); for (const c of [0, 9, 10, 12, 13, 32]) WS[c] = 1;
const DL = new Uint8Array(256); for (const c of '()<>[]{}/%') DL[c.charCodeAt(0)] = 1;
const latin1 = (b, s, e) => { let r = ''; for (let i = s; i < e; i++) r += String.fromCharCode(b[i]); return r; };
const unescapeName = s => s.includes('#') ? s.replace(/#([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16))) : s;

/**
 * Walk a content stream, calling onOp(op, operands) for every operator. Operands are numbers and
 * { name } objects; strings, arrays and dictionaries are kept as placeholders. Inline images are skipped.
 */
export function walkContent(b, onOp) {
  const n = b.length;
  let i = 0;
  let stack = [];
  while (i < n) {
    const c = b[i];
    if (WS[c]) { i++; continue; }
    if (c === 0x25) { while (i < n && b[i] !== 10 && b[i] !== 13) i++; continue; } // % comment
    if (c === 0x28) { // (string) with nesting and escapes
      let depth = 1; i++;
      while (i < n && depth) { const d = b[i]; if (d === 0x5c) i += 2; else { if (d === 0x28) depth++; else if (d === 0x29) depth--; i++; } }
      stack.push(null); continue;
    }
    if (c === 0x3c) {
      if (b[i + 1] === 0x3c) { i += 2; stack.push(null); continue; }
      while (i < n && b[i] !== 0x3e) i++;
      i++; stack.push(null); continue;
    }
    if (c === 0x3e) { i += b[i + 1] === 0x3e ? 2 : 1; continue; }
    if (c === 0x5b || c === 0x5d || c === 0x7b || c === 0x7d) { i++; continue; }
    if (c === 0x2f) {
      let j = i + 1; while (j < n && !WS[b[j]] && !DL[b[j]]) j++;
      stack.push({ name: unescapeName(latin1(b, i + 1, j)) }); i = j; continue;
    }
    let j = i; while (j < n && !WS[b[j]] && !DL[b[j]]) j++;
    if (j === i) { i++; continue; }
    const first = b[i];
    if ((first >= 0x30 && first <= 0x39) || first === 0x2d || first === 0x2b || first === 0x2e) {
      stack.push(parseFloat(latin1(b, i, j))); i = j; continue;
    }
    const op = latin1(b, i, j); i = j;
    if (op === 'ID') { // inline image data: up to whitespace + "EI" + (whitespace | end)
      i++;
      while (i < n - 2 && !(WS[b[i]] && b[i + 1] === 0x45 && b[i + 2] === 0x49 && (i + 3 >= n || WS[b[i + 3]] || DL[b[i + 3]]))) i++;
      i += 3; stack = []; continue;
    }
    onOp(op, stack);
    stack = [];
  }
}

const mul = (m, n) => [
  m[0] * n[0] + m[1] * n[2], m[0] * n[1] + m[1] * n[3],
  m[2] * n[0] + m[3] * n[2], m[2] * n[1] + m[3] * n[3],
  m[4] * n[0] + m[5] * n[2] + n[4], m[4] * n[1] + m[5] * n[3] + n[5]];

/** Resources dict → Map(name → ref) for its XObjects. */
function xobjects(ctx, res) {
  const out = new Map();
  const r = res instanceof PDFDict ? res : ctx.lookup(res);
  if (!(r instanceof PDFDict)) return out;
  const xo = ctx.lookup(r.get(N('XObject')));
  if (!(xo instanceof PDFDict)) return out;
  for (const [k, v] of xo.entries()) if (v instanceof PDFRef) out.set(k.decodeText(), v);
  return out;
}

function streamBytes(s) {
  try { return s instanceof PDFRawStream ? decodePDFRawStream(s).decode() : s.getContents?.() ?? null; } catch { return null; }
}

/**
 * Largest size (in points) each image XObject is drawn at, over every page and form. Map(ref.tag → {w, h}).
 * Images that are drawn some other way (patterns, annotations, type-3 fonts) are not in the map.
 */
export function placements(doc) {
  const ctx = doc.context;
  const sizes = new Map();
  const note = (ref, m) => {
    const w = Math.hypot(m[0], m[1]), h = Math.hypot(m[2], m[3]);
    const k = ref.tag, o = sizes.get(k);
    if (!o) sizes.set(k, { w, h }); else { o.w = Math.max(o.w, w); o.h = Math.max(o.h, h); }
  };
  const run = (bytes, res, ctm0, depth, seen) => {
    if (!bytes || depth > 12) return;
    const names = xobjects(ctx, res);
    let ctm = ctm0;
    const saved = [];
    walkContent(bytes, (op, a) => {
      if (op === 'q') saved.push(ctm);
      else if (op === 'Q') ctm = saved.pop() ?? ctm0;
      else if (op === 'cm' && a.length >= 6 && a.slice(-6).every(x => typeof x === 'number')) ctm = mul(a.slice(-6), ctm);
      else if (op === 'Do' && a.length && a[a.length - 1]?.name) {
        const ref = names.get(a[a.length - 1].name);
        const obj = ref && ctx.lookup(ref);
        if (!obj?.dict) return;
        const sub = obj.dict.get(N('Subtype'));
        if (sub === N('Image')) note(ref, ctm);
        else if (sub === N('Form') && !seen.has(ref.tag)) {
          const mx = ctx.lookup(obj.dict.get(N('Matrix')));
          const m = mx instanceof PDFArray && mx.size() === 6 ? mx.asArray().map(x => ctx.lookup(x)?.asNumber?.() ?? 0) : [1, 0, 0, 1, 0, 0];
          seen.add(ref.tag);
          run(streamBytes(obj), obj.dict.get(N('Resources')) ?? res, mul(m, ctm), depth + 1, seen);
          seen.delete(ref.tag);
        }
      }
    });
  };
  for (const page of doc.getPages()) {
    const node = page.node;
    const res = node.Resources();
    const c = node.Contents();
    const parts = c instanceof PDFArray ? c.asArray().map(x => ctx.lookup(x)) : c ? [c] : [];
    const chunks = parts.map(streamBytes).filter(Boolean);
    // a page's content streams are one stream cut into pieces: join them (with a space between)
    const total = chunks.reduce((s, x) => s + x.length + 1, 0);
    const all = new Uint8Array(total);
    let o = 0; for (const x of chunks) { all.set(x, o); o += x.length; all[o++] = 32; }
    run(all, res, [1, 0, 0, 1, 0, 0], 0, new Set());
    // annotation appearances (stamps, signatures): the form's BBox is stretched onto the annotation's Rect
    const annots = ctx.lookup(node.get(N('Annots')));
    for (const a of annots instanceof PDFArray ? annots.asArray() : []) {
      const ad = ctx.lookup(a);
      const ap = ad instanceof PDFDict ? ctx.lookup(ad.get(N('AP'))) : null;
      let n = ap instanceof PDFDict ? ctx.lookup(ap.get(N('N'))) : null;
      if (n instanceof PDFDict && !n.dict) n = [...n.values()].map(v => ctx.lookup(v)).find(v => v?.dict); // appearance states
      const rect = ctx.lookup(ad?.get?.(N('Rect'))), bbox = ctx.lookup(n?.dict?.get(N('BBox')));
      if (!n?.dict || !(rect instanceof PDFArray) || !(bbox instanceof PDFArray)) continue;
      const num = (arr, i) => ctx.lookup(arr.get(i))?.asNumber?.() ?? 0;
      const bw = Math.abs(num(bbox, 2) - num(bbox, 0)) || 1, bh = Math.abs(num(bbox, 3) - num(bbox, 1)) || 1;
      const rw = Math.abs(num(rect, 2) - num(rect, 0)), rh = Math.abs(num(rect, 3) - num(rect, 1));
      const mx = ctx.lookup(n.dict.get(N('Matrix')));
      const m = mx instanceof PDFArray && mx.size() === 6 ? mx.asArray().map(x => ctx.lookup(x)?.asNumber?.() ?? 0) : [1, 0, 0, 1, 0, 0];
      run(streamBytes(n), n.dict.get(N('Resources')) ?? res, mul(m, [rw / bw, 0, 0, rh / bh, 0, 0]), 1, new Set());
    }
  }
  return sizes;
}

/* ───────── images that can be re-encoded ───────── */

function nameOf(ctx, v) { const x = ctx.lookup(v); return x instanceof PDFName ? x.decodeText() : null; }
function numOf(ctx, v, d = null) { const x = ctx.lookup(v); return x instanceof PDFNumber ? x.asNumber() : d; }

/** Number of colour channels if the colour space is plain gray or RGB (ICC-based and calibrated count), else 0. */
function channels(ctx, cs) {
  const x = ctx.lookup(cs);
  if (x instanceof PDFName) return { DeviceGray: 1, CalGray: 1, DeviceRGB: 3, CalRGB: 3 }[x.decodeText()] || 0;
  if (x instanceof PDFArray && x.size() >= 1) {
    const kind = nameOf(ctx, x.get(0));
    if (kind === 'ICCBased') { const s = ctx.lookup(x.get(1)); const n = numOf(ctx, s?.dict?.get(N('N'))); return n === 1 || n === 3 ? n : 0; }
    if (kind === 'CalRGB') return 3;
    if (kind === 'CalGray') return 1;
  }
  return 0;
}

/** Every image we may re-encode, with what is needed to decode it. Others are counted as kept. */
export function candidates(doc) {
  const ctx = doc.context;
  const list = [];
  let others = 0;
  // Images that are another image's soft mask (/SMask) or stencil (/Mask) must stay DeviceGray and lossless.
  // A parent whose soft mask carries /Matte must keep its size (the mask has to match it exactly).
  const masks = new Set(), pinned = new Set();
  for (const [ref, obj] of ctx.enumerateIndirectObjects()) {
    const d = obj?.dict;
    if (!(d instanceof PDFDict) || d.get(N('Subtype')) !== N('Image')) continue;
    for (const k of ['SMask', 'Mask']) {
      const m = d.get(N(k));
      if (m instanceof PDFRef) {
        masks.add(m.tag);
        if (k === 'SMask' && ctx.lookup(m)?.dict?.get(N('Matte'))) pinned.add(ref.tag);
      }
    }
  }
  const first = v => { const x = ctx.lookup(v); return x instanceof PDFArray ? ctx.lookup(x.get(0)) : x; };
  for (const [ref, obj] of ctx.enumerateIndirectObjects()) {
    if (!(obj instanceof PDFRawStream)) continue;
    const d = obj.dict;
    if (d.get(N('Subtype')) !== N('Image')) continue;
    const skip = () => { others++; };
    if (masks.has(ref.tag) || pinned.has(ref.tag)) { skip(); continue; }
    if (ctx.lookup(d.get(N('ImageMask'))) === PDFBool.True) { skip(); continue; }
    if (d.get(N('Decode')) || ctx.lookup(d.get(N('Mask'))) instanceof PDFArray) { skip(); continue; } // inverted or colour-keyed
    const f = ctx.lookup(d.get(N('Filter')));
    const filters = f instanceof PDFArray ? f.asArray().map(x => nameOf(ctx, x)) : f ? [nameOf(ctx, f)] : [];
    if (filters.length !== 1 || !['DCTDecode', 'FlateDecode'].includes(filters[0])) { skip(); continue; }
    const ch = channels(ctx, d.get(N('ColorSpace')));
    const bpc = numOf(ctx, d.get(N('BitsPerComponent')), 8);
    const w = numOf(ctx, d.get(N('Width'))), h = numOf(ctx, d.get(N('Height')));
    if (!ch || bpc !== 8 || !(w > 0) || !(h > 0)) { skip(); continue; }
    let pred = null;
    const dp = first(d.get(N('DecodeParms'))); // one filter: a one-entry array is the same as the dictionary
    if (filters[0] === 'DCTDecode' && dp instanceof PDFDict && dp.get(N('ColorTransform'))) { skip(); continue; }
    if (filters[0] === 'FlateDecode') {
      const p = dp instanceof PDFDict ? numOf(ctx, dp.get(N('Predictor')), 1) : 1;
      if (p >= 10) pred = { colors: numOf(ctx, dp.get(N('Colors')), 1), columns: numOf(ctx, dp.get(N('Columns')), 1) };
      else if (p !== 1) { skip(); continue; }
      if (pred && (pred.colors !== ch || pred.columns !== w)) { skip(); continue; }
    }
    if (obj.contents.length < MIN_BYTES) { skip(); continue; }
    list.push({ ref, obj, w, h, ch, filter: filters[0], pred, size: obj.contents.length, cs: d.get(N('ColorSpace')) });
  }
  return { list, others };
}

/**
 * The JPEG without its EXIF block (APP1 "Exif"). PDF viewers ignore EXIF orientation, but a browser decoder
 * may apply it: a phone photo would come back turned and squeezed into the wrong size.
 */
export function withoutExif(jpg) {
  if (jpg[0] !== 0xFF || jpg[1] !== 0xD8) return jpg;
  const keep = [jpg.subarray(0, 2)];
  let p = 2, cut = false;
  while (p + 4 <= jpg.length && jpg[p] === 0xFF) {
    const m = jpg[p + 1];
    if (m === 0xDA || m === 0xD9) break; // image data starts: the rest as is
    const len = (jpg[p + 2] << 8) | jpg[p + 3];
    if (len < 2 || p + 2 + len > jpg.length) return jpg;
    const seg = jpg.subarray(p, p + 2 + len);
    const exif = m === 0xE1 && seg[4] === 0x45 && seg[5] === 0x78 && seg[6] === 0x69 && seg[7] === 0x66;
    if (exif) cut = true; else keep.push(seg);
    p += 2 + len;
  }
  if (!cut) return jpg;
  keep.push(jpg.subarray(p));
  const out = new Uint8Array(keep.reduce((n, x) => n + x.length, 0));
  let o = 0; for (const x of keep) { out.set(x, o); o += x.length; }
  return out;
}

/** Undo PNG row filters (Predictor 10–15). */
export function unpredict(data, w, h, bpp) {
  const stride = w * bpp;
  const out = new Uint8Array(stride * h);
  let p = 0;
  for (let y = 0; y < h; y++) {
    const type = data[p++];
    const row = y * stride, up = row - stride;
    for (let x = 0; x < stride; x++) {
      const raw = data[p++] ?? 0;
      const a = x >= bpp ? out[row + x - bpp] : 0;
      const b = y ? out[up + x] : 0;
      const c = x >= bpp && y ? out[up + x - bpp] : 0;
      let v;
      switch (type) {
        case 0: v = raw; break;
        case 1: v = raw + a; break;
        case 2: v = raw + b; break;
        case 3: v = raw + ((a + b) >> 1); break;
        case 4: { const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c); v = raw + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c); break; }
        default: throw new Error('bad PNG row filter');
      }
      out[row + x] = v & 0xFF;
    }
  }
  return out;
}

async function inflate(bytes) {
  if (typeof DecompressionStream !== 'undefined') {
    try { return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate'))).arrayBuffer()); }
    catch { /* broken stream end: pdf-lib's reader is more forgiving */ }
  }
  return null;
}

async function sourceOf(img) {
  if (img.filter === 'DCTDecode') return { jpeg: img.obj.contents };
  let raw = await inflate(img.obj.contents);
  if (!raw) raw = decodePDFRawStream(img.obj).decode();
  const want = img.w * img.h * img.ch;
  if (img.pred) raw = unpredict(raw, img.w, img.h, img.ch);
  // without a predictor the data is exactly the pixels; PNG-filtered rows (one extra byte each) mean the
  // dictionary is lying about its predictor: decoding them as pixels would shear the picture
  else if (raw.length >= want + img.h) throw new Error('row-filtered data without a predictor');
  if (raw.length < want) throw new Error('image data too short');
  return { raw: raw.subarray(0, img.w * img.h * img.ch), channels: img.ch };
}

/* ───────── the search ───────── */

export async function shrinkPdf(bytes, { target, gray = false, codec, onProgress, signal, levels = LEVELS } = {}) {
  const doc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
  if (doc.isEncrypted) throw new Error('encrypted');
  const { list, others } = candidates(doc);
  if (!list.length) return null;
  const shown = placements(doc);
  // an image we could not find on a page is assumed to fill the largest page (never shrunk too far)
  const pages = doc.getPages();
  const big = pages.reduce((m, p) => { const { width, height } = p.getSize(); return { w: Math.max(m.w, width), h: Math.max(m.h, height) }; }, { w: 0, h: 0 });

  const cache = new Map(); // `${i}:${level}` → bytes | null
  let steps = 0;
  const encodeAt = async (img, i, li) => {
    const key = `${i}:${li}`;
    if (cache.has(key)) return cache.get(key);
    if (signal?.aborted) throw aborted();
    const [dpi, q] = levels[li];
    const s = shown.get(img.ref.tag) ?? big;
    const needW = s.w / 72 * dpi, needH = s.h / 72 * dpi;
    const scale = Math.min(1, Math.max(needW / img.w, needH / img.h));
    const nw = Math.max(1, Math.round(img.w * scale)), nh = Math.max(1, Math.round(img.h * scale));
    let out = null;
    // a JPEG that is already small enough is re-encoded only to lower its quality (never made bigger)
    if (scale < 0.92 || img.filter === 'FlateDecode' || gray || q < 0.8) {
      try { out = await codec.encode(await sourceOf(img), img.w, img.h, nw, nh, q, gray); }
      catch { out = null; } // undecodable image: keep it as it is
    }
    const r = out && (out.length < img.size * GAIN || (gray && img.ch === 3)) ? { bytes: out, w: nw, h: nh } : null;
    cache.set(key, r);
    onProgress?.(++steps);
    return r;
  };
  // the estimate starts from a clean save (old revisions and unused objects dropped), not the input size
  const base = (await doc.save({ useObjectStreams: true, addDefaultPage: false, updateFieldAppearances: false })).length;
  const estimate = async li => {
    let total = base;
    for (const [i, img] of list.entries()) { const r = await encodeAt(img, i, li); if (r) total -= img.size - r.bytes.length; }
    return total;
  };
  const build = async li => {
    let changed = 0;
    for (const [i, img] of list.entries()) {
      const r = await encodeAt(img, i, li);
      if (!r) continue;
      const d = PDFDict.withContext(doc.context);
      for (const [k, v] of img.obj.dict.entries()) {
        if (!['Filter', 'DecodeParms', 'Length', 'Width', 'Height', 'ColorSpace', 'BitsPerComponent', 'Decode'].includes(k.decodeText())) d.set(k, v);
      }
      d.set(N('Width'), PDFNumber.of(r.w)); d.set(N('Height'), PDFNumber.of(r.h));
      // 3-channel: keep its colour space (ICC profile, calibrated RGB), the pixel values are unchanged;
      // a gray source comes back as a 3-channel JPEG and becomes DeviceRGB
      d.set(N('ColorSpace'), img.ch === 3 ? img.cs : N('DeviceRGB')); d.set(N('BitsPerComponent'), PDFNumber.of(8)); d.set(N('Filter'), N('DCTDecode'));
      doc.context.assign(img.ref, PDFRawStream.of(d, r.bytes));
      changed++;
    }
    return changed;
  };

  // highest quality whose estimated size fits: the estimate is monotonic along LEVELS, so bisect
  // (the best level is tried first: when it fits, which is the usual case, nothing else is encoded)
  let lo = 0, hi = levels.length - 1, pick;
  if (await estimate(0) <= target) pick = 0;
  else if (await estimate(hi) > target) pick = hi; // nothing fits: give the smallest we can (the caller decides)
  else {
    lo = 1;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (await estimate(mid) <= target) hi = mid; else lo = mid + 1; }
    pick = lo;
  }
  for (let li = pick; li < levels.length; li++) {
    if (li !== pick) { // undo the previous try: put the original streams back
      for (const img of list) doc.context.assign(img.ref, img.obj);
    }
    const changed = await build(li);
    const out = await doc.save({ useObjectStreams: true, addDefaultPage: false, updateFieldAppearances: false });
    if (out.length <= target || li === levels.length - 1) {
      return { bytes: out, dpi: levels[li][0], quality: levels[li][1], changed, kept: list.length - changed + others, total: list.length + others };
    }
  }
  return null;
}
