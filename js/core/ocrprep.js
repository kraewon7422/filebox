// v15: clean a page before text recognition. Pure functions on grey pixels (Uint8Array, w × h), so they run in
// Node tests as well as the page.
//
// Measured on bench/corpus/ocr2 (18 hard pages): Tesseract takes a ruled table for one picture and reads almost
// nothing in it (98% of characters wrong); with the thin rules erased the cells are ordinary words (1.8%). A
// screen capture's card edges go too (3.6% → 2.7%). Tried and dropped, because they measured worse or no better:
// flattening uneven light by dividing out the paper (JPEG grain in the shadow is amplified into fake letters),
// enlarging small text (Tesseract scales each line to its own height anyway), stretching pale ink, turning dark
// pages over (Tesseract 5 already reads light-on-dark lines), the larger "best" Korean model (same result, 2–3x
// slower).
//
// What did help photos is Tesseract's own Sauvola thresholding (a local threshold, window by window) instead of
// its default one-for-the-page Otsu: shadowed photos 10.7% → 5.5% wrong, Korean photo pages 1.0% → 0.2%. On flat
// screen captures it is worse (3.6% → 5.3%), so it is used only on pages whose paper is unevenly lit
// (unevenLight).

/** RGBA → grey (Rec. 601 weights) */
export function toGray(rgba, w, h) {
  const g = new Uint8Array(w * h);
  for (let i = 0, j = 0; i < g.length; i++, j += 4) g[i] = (rgba[j] * 77 + rgba[j + 1] * 150 + rgba[j + 2] * 29) >> 8;
  return g;
}

/**
 * Table rules out: long straight runs of ink (much longer than any stroke of a letter) that are thin (paper close
 * on both sides) are erased, horizontal and vertical. A solid bar (a coloured header with white text on it) is not
 * thin and stays. Changes the page in place; returns the number of rule pixels erased.
 */
export function removeRules(g, w, h, { thr = 170, minLen = Math.max(60, Math.round(Math.max(w, h) / 25)) } = {}) {
  if (mostlyDark(g)) return 0; // light text on dark: its background is all "ink"; nothing to do
  const hit = new Uint8Array(w * h);
  const thick = Math.max(4, Math.round(Math.max(w, h) / 400));
  const light = (x, y) => x < 0 || y < 0 || x >= w || y >= h || g[y * w + x] >= thr;
  const thin = (x, y, dx, dy) => {
    let a = false, b = false;
    for (let d = 1; d <= thick && !(a && b); d++) { a ||= light(x - dx * d, y - dy * d); b ||= light(x + dx * d, y + dy * d); }
    return a && b;
  };
  // how thick the ink is across a run at (x, y): ink pixels in a row along (dx, dy), capped
  const across = (x, y, dx, dy) => {
    let t = 1;
    for (let d = 1; d <= 40; d++) { if (light(x + dx * d, y + dy * d)) break; t++; }
    for (let d = 1; d <= 40; d++) { if (light(x - dx * d, y - dy * d)) break; t++; }
    return t;
  };
  // a rule is long for its thickness (40 times): the bar of a big heading letter ('ㅡ' in a 150 px title is about
  // 130 px long and 10 px thick) is not, a 2 px table rule of 140 px is. Thickness is the median of 5 samples.
  const longEnough = (len, sample) => {
    const t = [0.1, 0.3, 0.5, 0.7, 0.9].map(f => sample(Math.floor(len * f))).sort((p, q) => p - q)[2];
    return len >= Math.max(minLen, 40 * t);
  };
  for (let y = 0; y < h; y++) {
    let start = -1;
    for (let x = 0; x <= w; x++) {
      if (x < w && g[y * w + x] < thr) { if (start < 0) start = x; }
      else if (start >= 0) {
        if (x - start >= minLen && longEnough(x - start, k => across(start + k, y, 0, 1)))
          for (let k = start; k < x; k++) if (thin(k, y, 0, 1)) hit[y * w + k] = 1;
        start = -1;
      }
    }
  }
  for (let x = 0; x < w; x++) {
    let start = -1;
    for (let y = 0; y <= h; y++) {
      if (y < h && g[y * w + x] < thr) { if (start < 0) start = y; }
      else if (start >= 0) {
        if (y - start >= minLen && longEnough(y - start, k => across(x, start + k, 1, 0)))
          for (let k = start; k < y; k++) if (thin(x, k, 1, 0)) hit[k * w + x] = 1;
        start = -1;
      }
    }
  }
  let n = 0;
  for (let i = 0; i < hit.length; i++) {
    if (!hit[i]) continue;
    g[i] = 255; n++;
    // the soft edge of a rule (anti-aliasing): one pixel either side
    for (const j of [i - 1, i + 1, i - w, i + w]) if (j >= 0 && j < g.length && !hit[j] && g[j] < 220) g[j] = 255;
  }
  return n;
}

/**
 * Most of the page is dark: light text on a dark background. Measured: dark-mode pages have 98% of pixels under 90,
 * photos of paper at most 28% (even in shadow), scans and screens under 3%.
 */
export function mostlyDark(g) {
  let dark = 0, seen = 0;
  for (let i = 0; i < g.length; i += 7) { seen++; if (g[i] < 90) dark++; }
  return dark > seen * 0.6;
}

/**
 * The paper is unevenly lit (a photographed page, a shadow): the brightest pixel of each block of the page varies a
 * lot. Spread between the 95th and 20th percentile of the block maxima: photos measured 67–171, scans and screen
 * captures 0–13. Dark pages are not counted (their blank blocks are dark by design).
 */
export function unevenLight(g, w, h, limit = 40) {
  if (mostlyDark(g)) return false;
  const b = Math.max(16, Math.round(Math.min(w, h) / 50));
  const W = Math.floor(w / b), H = Math.floor(h / b);
  if (W < 2 || H < 2) return false;
  const mx = new Uint8Array(W * H);
  for (let by = 0; by < H; by++) for (let y = by * b; y < (by + 1) * b; y++) {
    const row = y * w;
    for (let bx = 0; bx < W; bx++) {
      let m = mx[by * W + bx];
      for (let x = bx * b, e = x + b; x < e; x += 2) if (g[row + x] > m) m = g[row + x];
      mx[by * W + bx] = m;
    }
  }
  const s = Array.from(mx).sort((p, q) => p - q);
  return s[Math.floor(s.length * 0.95)] - s[Math.floor(s.length * 0.2)] >= limit;
}

/**
 * A row with no ink near the middle of a page, or 0: the middle of the longest blank run between 35% and 65% of
 * the height (where a page can be cut in two for two readers). Pages under 1000 px are not worth cutting.
 */
export function blankRow(g, w, h) {
  if (h < 1000) return 0;
  const lo = Math.floor(h * 0.35), hi = Math.ceil(h * 0.65);
  let best = 0, bestLen = 0, start = -1;
  for (let y = lo; y <= hi; y++) {
    let ink = 0;
    if (y < hi) { const row = y * w; for (let x = 0; x < w; x += 2) if (g[row + x] < 160) { ink++; if (ink > 1) break; } }
    if (y < hi && ink <= 1) { if (start < 0) start = y; }
    else if (start >= 0) { const len = y - start; if (len > bestLen) { bestLen = len; best = start + (len >> 1); } start = -1; }
  }
  return bestLen >= 3 ? best : 0;
}
