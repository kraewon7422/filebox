// v15: clean a page before text recognition. Pure functions on grey pixels (Uint8Array, w × h), so they run in
// Node tests as well as the page.
//
// Tesseract turns the page into black and white with one threshold for the whole page. That fails where the light
// is uneven (a phone photo with the shadow of the phone over a corner: the dark side goes all black), on light
// text on a dark screen, and on pale grey text on tinted paper. It also reads best when a line of text is about
// 30–40 pixels tall; screen captures and phone photos often have 14–18.
//
//   1. flatten: the paper's brightness is estimated over the page (the brightest pixels of each block, smoothed)
//      and divided out, so paper becomes white everywhere and the ink keeps its contrast with the paper around it;
//   2. dark pages (light text) are turned over first;
//   3. the ink is stretched to full black;
//   4. the typical line height is measured (rows of ink in narrow vertical strips) and the page enlarged so lines
//      come out about 36 px tall, or reduced when they are huge (faster, same result).

/** RGBA → grey (Rec. 601 weights) */
export function toGray(rgba, w, h) {
  const g = new Uint8Array(w * h);
  for (let i = 0, j = 0; i < g.length; i++, j += 4) g[i] = (rgba[j] * 77 + rgba[j + 1] * 150 + rgba[j + 2] * 29) >> 8;
  return g;
}

/** a page whose most common brightness is dark: light text on a dark background */
export function isDark(g) {
  const hist = new Uint32Array(16);
  for (let i = 0; i < g.length; i += 7) hist[g[i] >> 4]++;
  let mode = 0;
  for (let k = 1; k < 16; k++) if (hist[k] > hist[mode]) mode = k;
  return mode < 7; // background below ~112
}

export function invert(g) { for (let i = 0; i < g.length; i++) g[i] = 255 - g[i]; return g; }

/**
 * Paper brightness map: the maximum of each block (ink is darker than paper, so the maximum is paper unless the
 * block is all ink), widened by one block (a block inside a big heading still sees paper next to it), smoothed,
 * then the page is divided by it. Returns a new array.
 */
export function flatten(g, w, h, block = Math.max(16, Math.round(Math.min(w, h) / 50))) {
  const bw = Math.ceil(w / block), bh = Math.ceil(h / block);
  const mx = new Float32Array(bw * bh);
  for (let y = 0; y < h; y++) {
    const by = (y / block) | 0, row = y * w;
    for (let x = 0; x < w; x++) {
      const k = by * bw + ((x / block) | 0), v = g[row + x];
      if (v > mx[k]) mx[k] = v;
    }
  }
  // widen (3×3 maximum), then smooth twice (3×3 mean)
  const grid = (src, f) => {
    const out = new Float32Array(src.length);
    for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) {
      let acc = f === 'max' ? 0 : 0, n = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const yy = y + dy, xx = x + dx;
        if (yy < 0 || yy >= bh || xx < 0 || xx >= bw) continue;
        const v = src[yy * bw + xx];
        if (f === 'max') { if (v > acc) acc = v; } else { acc += v; n++; }
      }
      out[y * bw + x] = f === 'max' ? acc : acc / n;
    }
    return out;
  };
  let bg = grid(grid(grid(mx, 'max'), 'mean'), 'mean');
  // bilinear back to full size, divide
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const fy = Math.min(bh - 1, Math.max(0, (y + 0.5) / block - 0.5)), y0 = Math.floor(fy), y1 = Math.min(bh - 1, y0 + 1), ty = fy - y0;
    for (let x = 0; x < w; x++) {
      const fx = Math.min(bw - 1, Math.max(0, (x + 0.5) / block - 0.5)), x0 = Math.floor(fx), x1 = Math.min(bw - 1, x0 + 1), tx = fx - x0;
      const b = (bg[y0 * bw + x0] * (1 - tx) + bg[y0 * bw + x1] * tx) * (1 - ty) + (bg[y1 * bw + x0] * (1 - tx) + bg[y1 * bw + x1] * tx) * ty;
      const v = b > 8 ? g[y * w + x] * 255 / b : 255;
      out[y * w + x] = v > 255 ? 255 : v;
    }
  }
  bg = null;
  return out;
}

/** darkest ink to black: the level below which `p` of the non-paper pixels lie becomes 0, paper stays 255 */
export function stretch(g, p = 0.05) {
  const hist = new Uint32Array(256);
  let ink = 0;
  for (let i = 0; i < g.length; i++) if (g[i] < 200) { hist[g[i]]++; ink++; }
  if (ink < 50) return g;
  let lo = 0;
  for (let acc = 0; lo < 200; lo++) { acc += hist[lo]; if (acc >= ink * p) break; }
  if (lo < 8) return g;
  const k = 255 / (255 - lo);
  const lut = new Uint8Array(256);
  for (let v = 0; v < 256; v++) lut[v] = v <= lo ? 0 : Math.min(255, Math.round((v - lo) * k));
  for (let i = 0; i < g.length; i++) g[i] = lut[g[i]];
  return g;
}

/**
 * Typical height of a line of text, in pixels (0 if no text found): in vertical strips (narrow enough that a
 * slightly tilted line stays one band), rows holding ink form bands; the median band height of the strips' bands
 * that look like text (not rules or specks).
 */
export function lineHeight(g, w, h, { strips = 12, thr = 150 } = {}) {
  const sw = Math.max(8, Math.floor(w / strips));
  const heights = [];
  const minInk = Math.max(2, Math.round(sw * 0.01));
  for (let s = 0; s + sw <= w; s += sw) {
    let start = -1;
    for (let y = 0; y <= h; y++) {
      let ink = 0;
      if (y < h) { const row = y * w + s; for (let x = 0; x < sw; x++) if (g[row + x] < thr) ink++; }
      if (ink >= minInk) { if (start < 0) start = y; }
      else if (start >= 0) { const bandH = y - start; if (bandH >= 5) heights.push(bandH); start = -1; }
    }
  }
  if (heights.length < 3) return 0;
  heights.sort((a, b) => a - b);
  return heights[heights.length >> 1];
}

/** how much to enlarge (or reduce) for lines about `target` px tall, within the pixel budget */
export function scaleFor(lh, w, h, { target = 36, small = 26, big = 110, maxPixels = 24e6, maxScale = 3 } = {}) {
  if (!lh) return 1;
  let s = 1;
  if (lh < small) s = Math.min(maxScale, target / lh);
  else if (lh > big) s = Math.max(0.4, 70 / lh);
  const room = Math.sqrt(maxPixels / (w * h));
  return Math.max(0.25, Math.min(s, Math.max(1, room)));
}

/** the whole clean-up: grey page in, { gray, dark, lineHeight, scale } out (scale is applied by the caller) */
export function prepare(gray, w, h) {
  const dark = isDark(gray);
  if (dark) invert(gray);
  const flat = stretch(flatten(gray, w, h));
  const lh = lineHeight(flat, w, h);
  return { gray: flat, dark, lineHeight: lh, scale: scaleFor(lh, w, h) };
}
