// v12: our own GIF encoder (no engine download, runs in parallel workers).
//
// ffmpeg's two-pass recipe, rebuilt for the browser:
//   1. palette  — median cut over pixels sampled from every frame (255 colours; index 255 = transparent)
//   2. dither   — ordered 8×8 Bayer, the strength of ffmpeg's `paletteuse=dither=bayer:bayer_scale=4`
//                 (stable from frame to frame, so it does not shimmer and compresses well)
//   3. frames   — only the rectangle that changed is stored, and its unchanged pixels are transparent
//                 (what ffmpeg's GIF muxer does with `transdiff`)
//   4. LZW      — GIF's variable-width LZW with a hash table for the dictionary
// Every function here is pure: the worker and the tests call them directly.

export const TRANSPARENT = 255;

/** Median cut: up to `max` colours from RGBA pixel samples (Uint8Array/Uint8ClampedArray, 4 bytes per pixel). */
export function medianCut(samples, max = 255) {
  const n = samples.length >> 2;
  if (!n) return [[0, 0, 0]];
  const px = new Uint32Array(n);
  for (let i = 0; i < n; i++) px[i] = (samples[i * 4] << 16) | (samples[i * 4 + 1] << 8) | samples[i * 4 + 2];
  const boxes = [{ lo: 0, hi: n }];
  const range = b => {
    let r0 = 255, r1 = 0, g0 = 255, g1 = 0, b0 = 255, b1 = 0;
    for (let i = b.lo; i < b.hi; i++) {
      const v = px[i], r = v >> 16, g = (v >> 8) & 255, bl = v & 255;
      if (r < r0) r0 = r; if (r > r1) r1 = r; if (g < g0) g0 = g; if (g > g1) g1 = g; if (bl < b0) b0 = bl; if (bl > b1) b1 = bl;
    }
    // perceptual weights: the eye sees green steps most, blue least
    const dr = (r1 - r0) * 0.8, dg = (g1 - g0) * 1.0, db = (b1 - b0) * 0.6;
    b.axis = dg >= dr && dg >= db ? 8 : dr >= db ? 16 : 0;
    b.score = Math.max(dr, dg, db) * Math.sqrt(b.hi - b.lo);
    return b;
  };
  range(boxes[0]);
  while (boxes.length < max) {
    let k = -1;
    for (let i = 0; i < boxes.length; i++) if (boxes[i].hi - boxes[i].lo > 1 && boxes[i].score > 0 && (k < 0 || boxes[i].score > boxes[k].score)) k = i;
    if (k < 0) break;
    const b = boxes[k], sh = b.axis;
    const part = px.subarray(b.lo, b.hi).sort((x, y) => ((x >> sh) & 255) - ((y >> sh) & 255));
    const mid = b.lo + (part.length >> 1);
    boxes.splice(k, 1, range({ lo: b.lo, hi: mid }), range({ lo: mid, hi: b.hi }));
  }
  return boxes.map(b => {
    let r = 0, g = 0, bl = 0;
    for (let i = b.lo; i < b.hi; i++) { const v = px[i]; r += v >> 16; g += (v >> 8) & 255; bl += v & 255; }
    const c = b.hi - b.lo;
    return [Math.round(r / c), Math.round(g / c), Math.round(bl / c)];
  });
}

/**
 * Lloyd (k-means) passes over the samples, starting from the median-cut palette: every colour moves to the
 * mean of the samples nearest to it. Median cut splits boxes by count; this pulls each colour onto the
 * pixels it actually stands for, which is where most of the remaining error is.
 */
export function refinePalette(samples, palette, passes = 3) {
  const n = samples.length >> 2;
  let pal = palette.map(c => c.slice());
  for (let p = 0; p < passes; p++) {
    const look = makeLookup(pal), k = pal.length;
    const sum = new Float64Array(k * 3), cnt = new Uint32Array(k);
    for (let i = 0; i < n; i++) {
      const r = samples[i * 4], g = samples[i * 4 + 1], b = samples[i * 4 + 2], j = look(r, g, b);
      sum[j * 3] += r; sum[j * 3 + 1] += g; sum[j * 3 + 2] += b; cnt[j]++;
    }
    pal = pal.map((c, j) => cnt[j] ? [Math.round(sum[j * 3] / cnt[j]), Math.round(sum[j * 3 + 1] / cnt[j]), Math.round(sum[j * 3 + 2] / cnt[j])] : c);
  }
  return pal;
}

/** Every `step`-th pixel of an RGBA frame (for the palette). */
export function sample(rgba, step = 7) {
  const n = Math.floor(rgba.length / 4 / step), out = new Uint8Array(n * 4);
  for (let i = 0; i < n; i++) { const s = i * step * 4; out[i * 4] = rgba[s]; out[i * 4 + 1] = rgba[s + 1]; out[i * 4 + 2] = rgba[s + 2]; out[i * 4 + 3] = 255; }
  return out;
}

const BAYER8 = (() => { // classic recursive 8×8 matrix, values 0..63
  const m = [[0]];
  let cur = m;
  for (let s = 1; s < 8; s *= 2) {
    const n = Array.from({ length: s * 2 }, () => new Array(s * 2));
    for (let y = 0; y < s; y++) for (let x = 0; x < s; x++) {
      const v = cur[y][x] * 4;
      n[y][x] = v; n[y][x + s] = v + 2; n[y + s][x] = v + 3; n[y + s][x + s] = v + 1;
    }
    cur = n;
  }
  return Int8Array.from(cur.flat(), v => v - 32); // centred
})();

/** Nearest palette entry for a 15-bit colour, built lazily (32768 entries). */
export function makeLookup(palette) {
  const lut = new Int16Array(32768).fill(-1);
  const P = palette.slice(0, TRANSPARENT).flat(); // never the transparent index, whatever colour sits there
  return (r, g, b) => {
    const key = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
    let v = lut[key];
    if (v >= 0) return v;
    const cr = ((r >> 3) << 3) + 4, cg = ((g >> 3) << 3) + 4, cb = ((b >> 3) << 3) + 4;
    let best = 0, bd = Infinity;
    for (let i = 0, j = 0; j < P.length; i++, j += 3) {
      const dr = cr - P[j], dg = cg - P[j + 1], db = cb - P[j + 2];
      const d = dr * dr * 3 + dg * dg * 4 + db * db * 2;
      if (d < bd) { bd = d; best = i; }
    }
    lut[key] = best;
    return best;
  };
}

/**
 * RGBA frame → palette indices with ordered dithering. `scale` = ffmpeg's bayer_scale (0..5): the dither
 * amplitude is 1 << (5 - scale) levels (scale 4 → ±1 step of a 15-bit colour, very light).
 */
export function quantize(rgba, width, height, palette, { lookup = makeLookup(palette), scale = 4 } = {}) {
  const out = new Uint8Array(width * height);
  const amp = (1 << Math.max(0, 5 - scale)) / 64 * 8; // in 0..255 units: ±amp/2 around each pixel
  const c = v => (v < 0 ? 0 : v > 255 ? 255 : v);
  for (let y = 0, k = 0; y < height; y++) {
    const row = (y & 7) * 8;
    for (let x = 0; x < width; x++, k++) {
      const d = BAYER8[row + (x & 7)] * amp / 8, s = k * 4;
      out[k] = lookup(c(rgba[s] + d) | 0, c(rgba[s + 1] + d) | 0, c(rgba[s + 2] + d) | 0);
    }
  }
  return out;
}

/**
 * Indices of this frame against the previous one → the changed rectangle, with unchanged pixels set to
 * TRANSPARENT. The first frame (prev = null) is the whole picture. An unchanged frame keeps a 1×1 box.
 */
export function diffFrame(cur, prev, width, height) {
  if (!prev) return { x: 0, y: 0, w: width, h: height, idx: cur };
  let x0 = width, y0 = height, x1 = -1, y1 = -1;
  for (let y = 0, k = 0; y < height; y++) for (let x = 0; x < width; x++, k++) {
    if (cur[k] !== prev[k]) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  }
  if (x1 < 0) return { x: 0, y: 0, w: 1, h: 1, idx: Uint8Array.of(TRANSPARENT) };
  const w = x1 - x0 + 1, h = y1 - y0 + 1, idx = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const k = (y + y0) * width + x + x0;
    idx[y * w + x] = cur[k] === prev[k] ? TRANSPARENT : cur[k];
  }
  return { x: x0, y: y0, w, h, idx };
}

/** GIF LZW of 8-bit indices → data sub-blocks (each ≤ 255 bytes, then a 0 terminator). */
export function lzw(indices, minCode = 8) {
  const clear = 1 << minCode, eoi = clear + 1;
  const out = [];
  let buf = 0, nbits = 0, size = minCode + 1, next = eoi + 1;
  const bytes = new Uint8Array(Math.max(256, indices.length * 1.6 + 64) | 0);
  let bl = 0;
  const emit = code => {
    buf |= code << nbits; nbits += size;
    while (nbits >= 8) { if (bl >= bytes.length) throw new Error('lzw buffer'); bytes[bl++] = buf & 255; buf >>>= 8; nbits -= 8; }
  };
  // dictionary: open-addressed hash of (prefix code << 8 | byte) → code
  const HSIZE = 5003 * 2, hkey = new Int32Array(HSIZE).fill(-1), hval = new Int16Array(HSIZE);
  const reset = () => { hkey.fill(-1); next = eoi + 1; size = minCode + 1; };
  emit(clear);
  if (!indices.length) { emit(eoi); } else {
    let prefix = indices[0];
    for (let i = 1; i < indices.length; i++) {
      const c = indices[i], key = (prefix << 8) | c;
      let h = ((c << 12) ^ prefix) % HSIZE;
      while (hkey[h] !== -1 && hkey[h] !== key) h = h + 1 === HSIZE ? 0 : h + 1;
      if (hkey[h] === key) { prefix = hval[h]; continue; }
      emit(prefix);
      if (next < 4096) {
        hkey[h] = key; hval[h] = next++;
        if (next > (1 << size) && size < 12) size++;
      } else { emit(clear); reset(); }
      prefix = c;
    }
    emit(prefix);
    // a decoder adds a code for this last string too, and may widen before reading EOI: do the same
    if (next < 4096 && ++next > (1 << size) && size < 12) size++;
    emit(eoi);
  }
  if (nbits > 0) bytes[bl++] = buf & 255;
  // sub-blocks
  const blocks = new Uint8Array(bl + Math.ceil(bl / 255) + 1);
  let o = 0;
  for (let i = 0; i < bl; i += 255) {
    const n = Math.min(255, bl - i);
    blocks[o++] = n; blocks.set(bytes.subarray(i, i + n), o); o += n;
  }
  blocks[o++] = 0;
  out.push(blocks.subarray(0, o));
  return out[0];
}

/** One frame's bytes: graphic control (delay, transparency) + image descriptor + LZW data. */
export function frameBytes({ x, y, w, h, idx }, delayCs, lzwData = lzw(idx)) {
  const head = new Uint8Array(8 + 10 + 1);
  head.set([0x21, 0xf9, 4, (1 << 2) | 1, delayCs & 255, delayCs >> 8, TRANSPARENT, 0]); // dispose: keep; transparent on
  head.set([0x2c, x & 255, x >> 8, y & 255, y >> 8, w & 255, w >> 8, h & 255, h >> 8, 0], 8);
  head[18] = 8; // LZW minimum code size
  const out = new Uint8Array(head.length + lzwData.length);
  out.set(head); out.set(lzwData, head.length);
  return out;
}

/** Header + global palette (256 entries) + loop forever. */
export function gifHeader(width, height, palette) {
  const out = new Uint8Array(13 + 768 + 19);
  out.set([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, width & 255, width >> 8, height & 255, height >> 8, 0xf7, 0, 0]);
  palette.forEach(([r, g, b], i) => { out[13 + i * 3] = r; out[14 + i * 3] = g; out[15 + i * 3] = b; });
  out.set([0x21, 0xff, 11, ...[...'NETSCAPE2.0'].map(c => c.charCodeAt(0)), 3, 1, 0, 0, 0], 13 + 768);
  return out;
}

/** Delay in 1/100 s for frame k at `fps` (rounding spread so the total stays right, e.g. 12 fps → 8,8,9,8,…). */
export const delayOf = (k, fps) => Math.round((k + 1) * 100 / fps) - Math.round(k * 100 / fps);

/**
 * A decoded frame's raw YUV planes (I420 or NV12, as VideoFrame.copyTo gives them) → a smaller RGBA picture.
 * Area average: each output pixel is the mean of the source pixels it covers (luma) and of its chroma
 * samples, then YUV → RGB with the frame's own matrix and range (BT.709 HD, BT.601 SD). Rounding as libswscale.
 */
export function yuvToRgbaScaled(buf, layout, format, sw, sh, w, h, { matrix = 'bt709', fullRange = false } = {}) {
  const [Kr, Kb] = matrix === 'bt709' ? [0.2126, 0.0722] : matrix === 'bt2020-ncl' ? [0.2627, 0.0593] : [0.299, 0.114];
  const Kg = 1 - Kr - Kb;
  const ys = fullRange ? 1 : 255 / 219, yo = fullRange ? 0 : 16, cs = fullRange ? 1 : 255 / 224;
  const rv = 2 * (1 - Kr) * cs, bu = 2 * (1 - Kb) * cs, gu = -2 * Kb * (1 - Kb) / Kg * cs, gv = -2 * Kr * (1 - Kr) / Kg * cs;
  const Y = layout[0], nv12 = format === 'NV12';
  const U = layout[1], V = nv12 ? layout[1] : layout[2];
  const cw = (sw + 1) >> 1, ch = (sh + 1) >> 1;
  // column and row spans for the box filter (luma and chroma)
  // output pixel i covers source [lo[i], hi[i]): contiguous boxes when shrinking, the nearest pixel when the
  // plane is smaller than the output (chroma of a small video, or no resize at all)
  const spans = (n, m) => {
    const lo = new Int32Array(m), hi = new Int32Array(m);
    for (let i = 0; i < m; i++) { lo[i] = Math.min(n - 1, Math.floor(i * n / m)); hi[i] = Math.max(lo[i] + 1, Math.min(n, Math.floor((i + 1) * n / m))); }
    return [lo, hi];
  };
  const [lx0, lx1] = spans(sw, w), [ly0, ly1] = spans(sh, h), [cx0, cx1] = spans(cw, w), [cy0, cy1] = spans(ch, h);
  const out = new Uint8ClampedArray(w * h * 4);
  const rowY = new Float64Array(w), rowU = new Float64Array(w), rowV = new Float64Array(w);
  for (let oy = 0; oy < h; oy++) {
    rowY.fill(0); rowU.fill(0); rowV.fill(0);
    for (let y = ly0[oy]; y < ly1[oy]; y++) {
      const base = Y.offset + y * Y.stride;
      for (let ox = 0; ox < w; ox++) { let s = 0; for (let x = lx0[ox]; x < lx1[ox]; x++) s += buf[base + x]; rowY[ox] += s; }
    }
    for (let y = cy0[oy]; y < cy1[oy]; y++) {
      const bu0 = U.offset + y * U.stride, bv0 = V.offset + y * V.stride;
      for (let ox = 0; ox < w; ox++) {
        let su = 0, sv = 0;
        if (nv12) for (let x = cx0[ox]; x < cx1[ox]; x++) { su += buf[bu0 + 2 * x]; sv += buf[bu0 + 2 * x + 1]; }
        else for (let x = cx0[ox]; x < cx1[ox]; x++) { su += buf[bu0 + x]; sv += buf[bv0 + x]; }
        rowU[ox] += su; rowV[ox] += sv;
      }
    }
    const ny = ly1[oy] - ly0[oy], nc = cy1[oy] - cy0[oy];
    for (let ox = 0, o = oy * w * 4; ox < w; ox++, o += 4) {
      const yv = (rowY[ox] / (ny * (lx1[ox] - lx0[ox])) - yo) * ys;
      const nn = nc * (cx1[ox] - cx0[ox]);
      const u = rowU[ox] / nn - 128, v = rowV[ox] / nn - 128;
      out[o] = yv + rv * v + 0.5; out[o + 1] = yv + gu * u + gv * v + 0.5; out[o + 2] = yv + bu * u + 0.5; out[o + 3] = 255;
    }
  }
  return out;
}
