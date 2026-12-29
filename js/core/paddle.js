// v15: the plain-math parts of accurate text recognition (PaddleOCR PP-OCRv5 models, run in
// js/workers/paddleocr.worker.js). Pure functions, tested in Node (tests/unit-v15-paddle.mjs).
// The steps follow RapidOCR's processing (Apache-2.0, https://github.com/RapidAI/RapidOCR): a text-finding network
// gives each pixel a "text here" probability; connected areas above 0.3 become boxes (smallest rotated rectangle,
// kept when the mean probability is at least 0.5, then grown by area x 1.6 / perimeter); each box is cut out
// straightened and read by a second network whose output is decoded CTC-style (best class per step, repeats and
// blanks dropped).

/**
 * the text finder's input size, both sides multiples of 32: a small picture is enlarged until its shorter side is
 * `min` (RapidOCR's default, so small text is found), a large one shrunk until its longer side is `limit` (pages)
 */
export function detSize(w, h, limit = 2048, min = 736) {
  const r = Math.min(limit / Math.max(w, h), Math.max(1, min / Math.min(w, h)));
  return [Math.max(32, Math.round(Math.floor(w * r) / 32) * 32), Math.max(32, Math.round(Math.floor(h * r) / 32) * 32)];
}

/** convex hull (monotone chain) of [x, y] points, counter-clockwise */
export function convexHull(pts) {
  const p = [...pts].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (p.length < 3) return p;
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lo = [], hi = [];
  for (const q of p) { while (lo.length >= 2 && cross(lo[lo.length - 2], lo[lo.length - 1], q) <= 0) lo.pop(); lo.push(q); }
  for (let i = p.length - 1; i >= 0; i--) { const q = p[i]; while (hi.length >= 2 && cross(hi[hi.length - 2], hi[hi.length - 1], q) <= 0) hi.pop(); hi.push(q); }
  return lo.slice(0, -1).concat(hi.slice(0, -1));
}

/**
 * Smallest rectangle around a convex hull (one side lies on a hull edge): { cx, cy, w, h, angle }, angle in
 * radians within (-45°, 45°] and w the side along it, so a box is never read turned on its side.
 */
export function minAreaRect(hull) {
  if (hull.length === 1) return { cx: hull[0][0], cy: hull[0][1], w: 0, h: 0, angle: 0 };
  let best = null;
  for (let i = 0; i < hull.length; i++) {
    const a = hull[i], b = hull[(i + 1) % hull.length];
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (!len) continue;
    const ux = (b[0] - a[0]) / len, uy = (b[1] - a[1]) / len;
    let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
    for (const q of hull) {
      const u = q[0] * ux + q[1] * uy, v = -q[0] * uy + q[1] * ux;
      if (u < u0) u0 = u; if (u > u1) u1 = u; if (v < v0) v0 = v; if (v > v1) v1 = v;
    }
    const area = (u1 - u0) * (v1 - v0);
    if (!best || area < best.area - 1e-9) {
      const cu = (u0 + u1) / 2, cv = (v0 + v1) / 2;
      best = { area, cx: cu * ux - cv * uy, cy: cu * uy + cv * ux, w: u1 - u0, h: v1 - v0, angle: Math.atan2(uy, ux) };
    }
  }
  if (!best) return { cx: hull[0][0], cy: hull[0][1], w: 0, h: 0, angle: 0 };
  let { cx, cy, w, h, angle } = best;
  // bring the angle into (-90°, 90°], then into (-45°, 45°] by swapping the sides
  while (angle > Math.PI / 2) angle -= Math.PI;
  while (angle <= -Math.PI / 2) angle += Math.PI;
  if (angle > Math.PI / 4) { angle -= Math.PI / 2; [w, h] = [h, w]; }
  else if (angle <= -Math.PI / 4) { angle += Math.PI / 2; [w, h] = [h, w]; }
  return { cx, cy, w, h, angle };
}

/** the four corners of a rectangle, clockwise from top-left (in image coordinates) */
export function corners({ cx, cy, w, h, angle }) {
  const c = Math.cos(angle), s = Math.sin(angle);
  return [[-w / 2, -h / 2], [w / 2, -h / 2], [w / 2, h / 2], [-w / 2, h / 2]].map(([u, v]) => [cx + u * c - v * s, cy + u * s + v * c]);
}

/** axis-aligned bounds of a rectangle: { x0, y0, x1, y1 } */
export function bounds(r) {
  const p = corners(r);
  return { x0: Math.min(...p.map(q => q[0])), y0: Math.min(...p.map(q => q[1])), x1: Math.max(...p.map(q => q[0])), y1: Math.max(...p.map(q => q[1])) };
}

/**
 * Text boxes from the finder's probability map (W × H floats): connected areas of probability > thresh (grown by
 * one pixel right and down, as RapidOCR's 2 × 2 dilation), as rotated rectangles scaled to the picture (sw × sh).
 * Returns [{ cx, cy, w, h, angle, score }].
 */
export function detBoxes(prob, W, H, sw, sh, { thresh = 0.3, boxThresh = 0.5, unclip = 1.6, maxBoxes = 1000 } = {}) {
  const on = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x;
    if (prob[i] > thresh) { on[i] = 1; if (x + 1 < W) on[i + 1] = 1; if (y + 1 < H) { on[i + W] = 1; if (x + 1 < W) on[i + W + 1] = 1; } }
  }
  const label = new Int32Array(W * H);
  const out = [];
  const stack = [];
  let next = 0;
  for (let start = 0; start < on.length && out.length < maxBoxes; start++) {
    if (!on[start] || label[start]) continue;
    next++;
    // the area's extreme points per row (enough for its hull) and its mean probability
    const rowMin = new Map(), rowMax = new Map();
    let sum = 0, n = 0;
    label[start] = next; stack.push(start);
    while (stack.length) {
      const i = stack.pop(), x = i % W, y = (i - x) / W;
      sum += prob[i]; n++;
      if (!(rowMin.get(y) <= x)) rowMin.set(y, x);
      if (!(rowMax.get(y) >= x)) rowMax.set(y, x);
      if (x > 0 && on[i - 1] && !label[i - 1]) { label[i - 1] = next; stack.push(i - 1); }
      if (x + 1 < W && on[i + 1] && !label[i + 1]) { label[i + 1] = next; stack.push(i + 1); }
      if (y > 0 && on[i - W] && !label[i - W]) { label[i - W] = next; stack.push(i - W); }
      if (y + 1 < H && on[i + W] && !label[i + W]) { label[i + W] = next; stack.push(i + W); }
    }
    const pts = [];
    for (const [y, x0] of rowMin) { const x1 = rowMax.get(y); pts.push([x0, y], [x1 + 1, y], [x0, y + 1], [x1 + 1, y + 1]); }
    const r = minAreaRect(convexHull(pts));
    if (Math.min(r.w, r.h) < 3) continue;
    const score = sum / n;
    if (score < boxThresh) continue;
    const d = (r.w * r.h * unclip) / (2 * (r.w + r.h));
    const core = { w: r.w, h: r.h }; // the text itself, before the margin the reader needs (for reading order)
    r.w += 2 * d; r.h += 2 * d;
    if (Math.min(r.w, r.h) < 5) continue;
    const kx = sw / W, ky = sh / H;
    // scale to the picture (the finder ran on a resized copy); the angle changes only if kx ≠ ky (tiny)
    const ex = [Math.cos(r.angle) * r.w * kx, Math.sin(r.angle) * r.w * ky];
    const ey = [-Math.sin(r.angle) * r.h * kx, Math.cos(r.angle) * r.h * ky];
    const sc = Math.hypot(...ey) / r.h; // picture pixels per finder pixel across the line
    out.push({ cx: r.cx * kx, cy: r.cy * ky, w: Math.hypot(...ex), h: Math.hypot(...ey), angle: Math.atan2(ex[1], ex[0]), score,
      coreW: core.w * Math.hypot(...ex) / r.w, coreH: core.h * sc });
  }
  return out;
}

/** the reader's input width for a batch: 48 high, at least 320 wide, as wide as the widest box needs */
export function recWidth(boxes) {
  return Math.ceil(48 * Math.max(320 / 48, ...boxes.map(b => b.w / Math.max(1, b.h))));
}

/**
 * Best-path CTC decoding of one box's output (T steps × C classes of probabilities; class 0 = blank, then keys,
 * then a space). → { text, conf (mean probability of the kept characters, 0–1), steps (the step of each char) }
 */
export function ctcDecode(probs, T, C, keys) {
  let text = '', last = -1, sum = 0;
  const steps = [];
  for (let t = 0; t < T; t++) {
    let best = 0, bp = -1;
    const row = t * C;
    for (let c = 0; c < C; c++) if (probs[row + c] > bp) { bp = probs[row + c]; best = c; }
    if (best !== 0 && best !== last) {
      const ch = best <= keys.length ? keys[best - 1] : ' ';
      text += ch; steps.push(t); sum += bp;
    }
    last = best;
  }
  return { text, conf: steps.length ? sum / steps.length : 0, steps };
}

/**
 * Words of a read line, each with a box in the picture: the line's text split at spaces; a word spans from its
 * first to its last character's step (a step covers `stepW` pixels of the reader's input, which was the box
 * scaled by `scale`). Characters not shown by a step (spaces) are skipped.
 * Two boxes per word: `box` is snug (from half a step before the first step to 1.5 steps after the last), so a
 * searchable PDF's text layer keeps the gaps a PDF reader turns into spaces; `cover` is for painting over a value:
 * a step marks a point inside its character (near its middle), not its edges, so each end is widened by 0.75 of the
 * line's character advance (the median step distance between neighbouring characters; 36 of the 48 px height for
 * a one-character line) and the whole first and last character is covered.
 */
export function wordBoxes(line, { steps, stepW, scale, conf }) {
  const out = [];
  const chars = [...line.text];
  const d = [];
  for (let k = 1; k < chars.length; k++) if (chars[k] !== ' ' && chars[k - 1] !== ' ') d.push(steps[k] - steps[k - 1]);
  d.sort((p, q) => p - q);
  const adv = d.length ? Math.max(1, d[d.length >> 1]) * stepW : 36;
  let i = 0;
  while (i < chars.length) {
    if (chars[i] === ' ') { i++; continue; }
    let j = i;
    while (j < chars.length && chars[j] !== ' ') j++;
    const c = Math.cos(line.angle), s = Math.sin(line.angle);
    const along = (a0, a1) => {
      const u0 = Math.max(0, a0 / scale), u1 = Math.min(line.w, a1 / scale), mid = (u0 + u1) / 2 - line.w / 2;
      return bounds({ cx: line.cx + mid * c, cy: line.cy + mid * s, w: Math.max(1, u1 - u0), h: line.h, angle: line.angle });
    };
    out.push({ text: chars.slice(i, j).join(''), conf: conf * 100,
      box: along((steps[i] - 0.5) * stepW, (steps[j - 1] + 1.5) * stepW),
      cover: along((steps[i] + 0.5) * stepW - 0.75 * adv, (steps[j - 1] + 0.5) * stepW + 0.75 * adv) });
    i = j;
  }
  return out;
}

/**
 * A box much taller than wide (1.5x, as RapidOCR) is a line written top to bottom (a page turned a quarter
 * clockwise, a margin stamp): its reading direction becomes its long side, so it is cut out turned and read.
 */
export function upright(b) {
  if (b.h < 1.5 * b.w) return b;
  return { ...b, w: b.h, h: b.w, angle: b.angle + Math.PI / 2, coreW: b.coreH, coreH: b.coreW };
}

/**
 * Reading order by recursive XY-cut: split the boxes at the widest empty horizontal band (rows no box covers),
 * else at the widest empty vertical band (a column gap), and read the parts top-to-bottom / left-to-right. Two
 * columns are read one after the other, not across. Small overlaps (a tenth of a line) are ignored.
 * → the indices of the boxes ({ x0, y0, x1, y1 }, or rotated { cx, cy, w, h, angle }) in reading order.
 */
export function readingOrder(input) {
  // rotated lines ({ cx, cy, w, h, angle }, as found): measured in the page's own tilt — turned back by the median
  // angle — so the lines of a photographed (tilted) page do not overlap and cut as on a straight page
  let bs = input;
  if (input.length && 'cx' in input[0]) {
    const a = input.map(r => r.angle).sort((p, q) => p - q)[input.length >> 1], c = Math.cos(-a), s = Math.sin(-a);
    bs = input.map(r => {
      const x = r.cx * c - r.cy * s, y = r.cx * s + r.cy * c, d = r.angle - a;
      r = { ...r, w: r.coreW ?? r.w, h: r.coreH ?? r.h }; // the text's own extent: grown boxes overlap the next line
      const hw = (Math.abs(Math.cos(d)) * r.w + Math.abs(Math.sin(d)) * r.h) / 2, hh = (Math.abs(Math.sin(d)) * r.w + Math.abs(Math.cos(d)) * r.h) / 2;
      return { x0: x - hw, y0: y - hh, x1: x + hw, y1: y + hh };
    });
  }
  const lineH = bs.length ? bs.map(b => b.y1 - b.y0).sort((a, b) => a - b)[bs.length >> 1] : 0;
  const slack = lineH * 0.1;
  const cut = (idx, axis) => {
    const [a0, a1] = axis === 'y' ? ['y0', 'y1'] : ['x0', 'x1'];
    const sorted = [...idx].sort((p, q) => bs[p][a0] - bs[q][a0]);
    let reach = -Infinity, bestGap = 0, at = -1;
    for (let k = 0; k < sorted.length; k++) {
      const b = bs[sorted[k]];
      if (k > 0 && b[a0] - reach > Math.max(bestGap, -slack)) { bestGap = b[a0] - reach; at = k; }
      reach = Math.max(reach, b[a1] - slack);
    }
    // a column gap must be real: wider than a line is high (not the space between two words of one line)
    if (at < 0 || (axis === 'x' && bestGap < lineH)) return null;
    return [sorted.slice(0, at), sorted.slice(at)];
  };
  const medW = idx => { const w = idx.map(i => bs[i].x1 - bs[i].x0).sort((a, b) => a - b); return w[w.length >> 1]; };
  const order = idx => {
    if (idx.length <= 1) return idx;
    // text columns first: a gap with lines on both sides much wider than it (2x). Table cells are short next to
    // their gaps (1–2x), so a table is cut into rows instead and read row by row.
    const col = cut(idx, 'x');
    if (col) {
      const gap = Math.min(...col[1].map(i => bs[i].x0)) - Math.max(...col[0].map(i => bs[i].x1));
      if (Math.min(medW(col[0]), medW(col[1])) >= 2 * Math.max(gap, 1)) return [...order(col[0]), ...order(col[1])];
    }
    const byY = cut(idx, 'y');
    if (byY) return [...order(byY[0]), ...order(byY[1])];
    const byX = cut(idx, 'x');
    if (byX) return [...order(byX[0]), ...order(byX[1])];
    // no clean cut: one row (centres within half a line) left to right, else top to bottom
    const yc = i => (bs[i].y0 + bs[i].y1) / 2, ys = idx.map(yc);
    if (Math.max(...ys) - Math.min(...ys) < lineH * 0.5) return [...idx].sort((p, q) => bs[p].x0 - bs[q].x0);
    return [...idx].sort((p, q) => yc(p) - yc(q) || bs[p].x0 - bs[q].x0);
  };
  return order(bs.map((_, i) => i));
}

/** Otsu's threshold of grey values (0–255) */
export function otsu(gray) {
  const hist = new Float64Array(256);
  for (const v of gray) hist[v]++;
  const n = gray.length;
  let sum = 0;
  for (let i = 0; i < 256; i++) sum += i * hist[i];
  let sumB = 0, wB = 0, best = 0, thr = 127;
  for (let t = 0; t < 256; t++) {
    wB += hist[t]; if (!wB) continue;
    const wF = n - wB; if (!wF) break;
    sumB += t * hist[t];
    const mB = sumB / wB, mF = (sum - sumB) / wF, v = wB * wF * (mB - mF) ** 2;
    if (v > best) { best = v; thr = t; }
  }
  return thr;
}

/**
 * v15 spacing from the picture (our own step; the reader alone drops many spaces: "모두128명으로", "모았다.측정값은").
 * The line's cut-out (grey, w × h, h = 48) is split into ink and paper (Otsu; light text on dark is turned over);
 * the text's height is the rows with ink. Between each two neighbouring characters (centres from the reader's
 * steps) the widest run of ink-free columns is measured, as a share of the text height.
 * `chars`: [{ ch, step }] without spaces; `stepW`: input pixels per step. → the gap before each character (0 first).
 */
export function lineGaps(chars, gray, w, h, stepW) {
  if (chars.length < 2) return chars.map(() => 0);
  const thr = otsu(gray);
  let dark = 0;
  for (const v of gray) if (v <= thr) dark++;
  const flip = dark > gray.length / 2; // the ink is the smaller part
  const ink = i => (gray[i] <= thr) !== flip;
  // rows with ink (more than 1% of the width) → the text's top and bottom
  let top = h, bottom = -1;
  for (let y = 0; y < h; y++) {
    let k = 0;
    for (let x = 0; x < w; x++) if (ink(y * w + x)) k++;
    if (k > w * 0.01) { if (y < top) top = y; bottom = y; }
  }
  const th = bottom >= top ? bottom - top + 1 : h;
  const col = new Uint8Array(w);
  for (let x = 0; x < w; x++) for (let y = Math.max(0, top); y <= bottom; y++) if (ink(y * w + x)) { col[x] = 1; break; }
  const runs = [];
  for (let x = 0, s = -1; x <= w; x++) {
    if (x < w && !col[x]) { if (s < 0) s = x; }
    else if (s >= 0) { runs.push([s, x]); s = -1; }
  }
  const gaps = [0];
  for (let k = 1; k < chars.length; k++) {
    const xa = (chars[k - 1].step + 0.5) * stepW, xb = (chars[k].step + 0.5) * stepW;
    let gap = 0;
    for (const [s, e] of runs) { const c = (s + e) / 2; if (c > xa && c < xb) gap = Math.max(gap, e - s); }
    gaps.push(gap / th);
  }
  return gaps;
}

/**
 * Which gaps are word spaces. Within one line the gaps fall in two groups, syllable gaps and word gaps, but where
 * they sit depends on the font (measured: 0.06–0.31 vs 0.47–0.69 of the text height in a small serif, 0.23–0.39
 * vs 0.61–0.77 in a wide sans). So the line's own gaps are sorted and cut at the biggest jump (at least `minJump`)
 * between a gap of at most `maxLow` and one of at least `minHigh`; a line with fewer than `minN` gaps, or no clear
 * jump, uses the fixed cut. The reader's own spaces count from `modelK` × the cut.
 * Fitted on the 48 bench pages (spacing error 0.18% / 0.17%; the five best settings were all within 0.1%).
 * `gaps`: from lineGaps; `model`: the reader's spaces (before each character). → a space before each character?
 */
export function spaceRule(gaps, model = [], { minJump = 0.08, minHigh = 0.25, maxLow = 0.45, fixed = 0.45, minN = 5, modelK = 0.6 } = {}) {
  const g = gaps.slice(1).sort((a, b) => a - b);
  let cut = fixed;
  if (g.length >= minN) {
    let best = 0, at = -1;
    for (let k = 0; k + 1 < g.length; k++) {
      const j = g[k + 1] - g[k];
      if (g[k + 1] >= minHigh && g[k] <= maxLow && j > best) { best = j; at = k; }
    }
    if (at >= 0 && best >= minJump) cut = (g[at] + g[at + 1]) / 2;
  }
  return gaps.map((x, i) => i > 0 && (x >= cut || (!!model[i] && x >= cut * modelK)));
}

/** characters ([{ ch, step }]) with a space before each one marked in `space` → { text, steps } (a space takes the
 * step of the character before it) */
export function joinSpaced(chars, space) {
  let text = '';
  const steps = [];
  chars.forEach((c, i) => { if (i && space[i]) { text += ' '; steps.push(chars[i - 1].step); } text += c.ch; steps.push(c.step); });
  return { text, steps };
}
