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
  // a dark page (light text on dark): its background is all "ink"; nothing to do
  let dark = 0, seen = 0;
  for (let i = 0; i < g.length; i += 7) { seen++; if (g[i] < thr) dark++; }
  if (dark > seen * 0.5) return 0;
  const hit = new Uint8Array(w * h);
  const thick = Math.max(4, Math.round(Math.max(w, h) / 400));
  const light = (x, y) => x < 0 || y < 0 || x >= w || y >= h || g[y * w + x] >= thr;
  const thin = (x, y, dx, dy) => {
    let a = false, b = false;
    for (let d = 1; d <= thick && !(a && b); d++) { a ||= light(x - dx * d, y - dy * d); b ||= light(x + dx * d, y + dy * d); }
    return a && b;
  };
  for (let y = 0; y < h; y++) {
    let start = -1;
    for (let x = 0; x <= w; x++) {
      if (x < w && g[y * w + x] < thr) { if (start < 0) start = x; }
      else if (start >= 0) { if (x - start >= minLen) for (let k = start; k < x; k++) if (thin(k, y, 0, 1)) hit[y * w + k] = 1; start = -1; }
    }
  }
  for (let x = 0; x < w; x++) {
    let start = -1;
    for (let y = 0; y <= h; y++) {
      if (y < h && g[y * w + x] < thr) { if (start < 0) start = y; }
      else if (start >= 0) { if (y - start >= minLen) for (let k = start; k < y; k++) if (thin(x, k, 1, 0)) hit[k * w + x] = 1; start = -1; }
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
