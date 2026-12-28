// "Phone photo of paper → clean scan": find the sheet, straighten it, flatten uneven light.
// Works on plain RGBA images { data: Uint8ClampedArray|Uint8Array, width, height } — no DOM.

const gray = (d, i) => (d[i] * 299 + d[i + 1] * 587 + d[i + 2] * 114) / 1000;

/** Downscale to about `target` px on the long side (box average) → { g: Float32Array, w, h, s } */
function smallGray(img, target = 360) {
  const s = Math.min(1, target / Math.max(img.width, img.height));
  const w = Math.max(1, Math.round(img.width * s)), h = Math.max(1, Math.round(img.height * s));
  const g = new Float32Array(w * h);
  const sx = img.width / w, sy = img.height / h;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let sum = 0, n = 0;
      const x0 = Math.floor(x * sx), x1 = Math.max(x0 + 1, Math.floor((x + 1) * sx));
      const y0 = Math.floor(y * sy), y1 = Math.max(y0 + 1, Math.floor((y + 1) * sy));
      for (let yy = y0; yy < y1; yy += 2) for (let xx = x0; xx < x1; xx += 2) { sum += gray(img.data, (yy * img.width + xx) * 4); n++; }
      g[y * w + x] = sum / n;
    }
  }
  return { g, w, h, s: w / img.width };
}

function otsu(g) {
  const hist = new Float64Array(256);
  for (const v of g) hist[Math.min(255, v | 0)]++;
  const total = g.length;
  let sum = 0;
  for (let i = 0; i < 256; i++) sum += i * hist[i];
  let sumB = 0, wB = 0, best = 0, t = 128;
  for (let i = 0; i < 256; i++) {
    wB += hist[i];
    if (!wB) continue;
    const wF = total - wB;
    if (!wF) break;
    sumB += i * hist[i];
    const mB = sumB / wB, mF = (sum - sumB) / wF;
    const between = wB * wF * (mB - mF) ** 2;
    if (between > best) { best = between; t = i; }
  }
  return t;
}

/**
 * Find the paper: the largest bright region, closed over the dark text on it; its corners are the
 * extreme points along the two diagonals. Returns [[x,y] TL, TR, BR, BL] in image pixels, or null.
 */
export function detectQuad(img) {
  const { g, w, h, s } = smallGray(img);
  const t = otsu(g);
  const mask = new Uint8Array(w * h);
  for (let i = 0; i < g.length; i++) mask[i] = g[i] > t ? 1 : 0;
  // largest 4-connected bright component
  const label = new Int32Array(w * h);
  const queue = new Int32Array(w * h);
  let bestId = 0, bestSize = 0, id = 0;
  for (let i = 0; i < mask.length; i++) {
    if (!mask[i] || label[i]) continue;
    id++;
    let qh = 0, qt = 0, size = 0;
    queue[qt++] = i; label[i] = id;
    while (qh < qt) {
      const p = queue[qh++]; size++;
      const x = p % w, y = (p - x) / w;
      if (x > 0 && mask[p - 1] && !label[p - 1]) { label[p - 1] = id; queue[qt++] = p - 1; }
      if (x < w - 1 && mask[p + 1] && !label[p + 1]) { label[p + 1] = id; queue[qt++] = p + 1; }
      if (y > 0 && mask[p - w] && !label[p - w]) { label[p - w] = id; queue[qt++] = p - w; }
      if (y < h - 1 && mask[p + w] && !label[p + w]) { label[p + w] = id; queue[qt++] = p + w; }
    }
    if (size > bestSize) { bestSize = size; bestId = id; }
  }
  if (bestSize < w * h * 0.08) return null; // nothing paper-like
  let tl = [0, 0, Infinity], br = [0, 0, -Infinity], tr = [0, 0, -Infinity], bl = [0, 0, Infinity];
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (label[y * w + x] !== bestId) continue;
    const a = x + y, b = x - y;
    if (a < tl[2]) tl = [x, y, a];
    if (a > br[2]) br = [x, y, a];
    if (b > tr[2]) tr = [x, y, b];
    if (b < bl[2]) bl = [x, y, b];
  }
  const up = p => [(p[0] + 0.5) / s, (p[1] + 0.5) / s];
  const quad = [up(tl), up(tr), up(br), up(bl)];
  // a "sheet" that fills the whole frame is just the photo: let the user pick
  const area = polyArea(quad);
  if (area > img.width * img.height * 0.985) return null;
  return quad;
}

export function polyArea(q) {
  let a = 0;
  for (let i = 0; i < q.length; i++) { const [x1, y1] = q[i], [x2, y2] = q[(i + 1) % q.length]; a += x1 * y2 - x2 * y1; }
  return Math.abs(a) / 2;
}

/** Output size that keeps the sheet's proportions (average of opposite edges), capped at maxSide. */
export function outputSize(quad, maxSide = 2480) {
  const d = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  let w = (d(quad[0], quad[1]) + d(quad[3], quad[2])) / 2;
  let h = (d(quad[0], quad[3]) + d(quad[1], quad[2])) / 2;
  const k = Math.min(1, maxSide / Math.max(w, h));
  return { width: Math.max(1, Math.round(w * k)), height: Math.max(1, Math.round(h * k)) };
}

/** Homography mapping the unit rectangle (0..W, 0..H) to the quad. Returns 3x3 as 9 numbers. */
function homography(W, H, q) {
  const src = [[0, 0], [W, 0], [W, H], [0, H]];
  const A = [], b = [];
  for (let i = 0; i < 4; i++) {
    const [x, y] = src[i], [u, v] = q[i];
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]); b.push(u);
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y]); b.push(v);
  }
  const m = solve(A, b);
  return [...m, 1];
}
function solve(A, b) {
  const n = b.length;
  const M = A.map((r, i) => [...r, b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    [M[c], M[p]] = [M[p], M[c]];
    if (Math.abs(M[c][c]) < 1e-12) throw new Error('모서리 네 점이 한 줄에 있어요. 다시 잡아 주세요.');
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = M[r][c] / M[c][c];
      for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
    }
  }
  return M.map((r, i) => r[n] / r[i]);
}

/** Straighten: sample the quad into a width×height rectangle (bilinear). */
export function warp(img, quad, { width, height } = outputSize(quad)) {
  const Hm = homography(width, height, quad);
  const out = new Uint8ClampedArray(width * height * 4);
  const { data: d, width: iw, height: ih } = img;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const X = x + 0.5, Y = y + 0.5;
      const z = Hm[6] * X + Hm[7] * Y + Hm[8];
      let sx = (Hm[0] * X + Hm[1] * Y + Hm[2]) / z - 0.5;
      let sy = (Hm[3] * X + Hm[4] * Y + Hm[5]) / z - 0.5;
      sx = Math.max(0, Math.min(iw - 1.001, sx)); sy = Math.max(0, Math.min(ih - 1.001, sy));
      const x0 = sx | 0, y0 = sy | 0, fx = sx - x0, fy = sy - y0;
      const i00 = (y0 * iw + x0) * 4, i10 = i00 + 4, i01 = i00 + iw * 4, i11 = i01 + 4;
      const o = (y * width + x) * 4;
      for (let c = 0; c < 3; c++) {
        out[o + c] = (d[i00 + c] * (1 - fx) + d[i10 + c] * fx) * (1 - fy) + (d[i01 + c] * (1 - fx) + d[i11 + c] * fx) * fy;
      }
      out[o + 3] = 255;
    }
  }
  return { data: out, width, height };
}

/**
 * Flatten lighting and whiten the paper. mode: 'color' | 'gray' | 'bw'.
 * Background = local maximum of brightness (paper between text), smoothed; each pixel is divided by it.
 */
export function enhance(img, mode = 'color') {
  const { data: d, width: W, height: H } = img;
  // background estimate on a 1/4 grid
  const f = 4, w = Math.ceil(W / f), h = Math.ceil(H / f);
  const g = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let m = 0;
    for (let yy = y * f; yy < Math.min(H, y * f + f); yy++) for (let xx = x * f; xx < Math.min(W, x * f + f); xx++) m = Math.max(m, gray(d, (yy * W + xx) * 4));
    g[y * w + x] = m;
  }
  const r = Math.max(2, Math.round(Math.max(w, h) / 60)); // ~ text line height
  const bg = boxBlur(maxFilter(g, w, h, r), w, h, r * 2);
  // white balance (colour mode): average colour of clearly-paper pixels → per-channel gain, so cream paper turns white
  const gain = [1, 1, 1];
  if (mode === 'color') {
    const sum = [0, 0, 0];
    let n = 0;
    for (let i = 0, step = Math.max(1, Math.floor(W * H / 40000)); i < W * H; i += step) {
      const x = i % W, y = (i - x) / W;
      const b = bg[Math.min(h - 1, (y / f) | 0) * w + Math.min(w - 1, (x / f) | 0)];
      const p = i * 4, gv = gray(d, p);
      if (gv > b * 0.92) { sum[0] += d[p]; sum[1] += d[p + 1]; sum[2] += d[p + 2]; n++; }
    }
    if (n > 50) {
      const avg = sum.map(v => v / n), ga = (avg[0] * 299 + avg[1] * 587 + avg[2] * 114) / 1000;
      for (let c = 0; c < 3; c++) gain[c] = Math.min(1.6, Math.max(0.6, ga / Math.max(1, avg[c])));
    }
  }
  const out = new Uint8ClampedArray(W * H * 4);
  for (let y = 0; y < H; y++) {
    const gy = Math.min(h - 1.001, Math.max(0, y / f - 0.5));
    const y0 = gy | 0, fy = gy - y0;
    for (let x = 0; x < W; x++) {
      const gx = Math.min(w - 1.001, Math.max(0, x / f - 0.5));
      const x0 = gx | 0, fx = gx - x0;
      const b = (bg[y0 * w + x0] * (1 - fx) + bg[y0 * w + x0 + 1] * fx) * (1 - fy) + (bg[(y0 + 1) * w + x0] * (1 - fx) + bg[(y0 + 1) * w + x0 + 1] * fx) * fy;
      const k = 255 / Math.max(24, b);
      const i = (y * W + x) * 4;
      if (mode === 'color') {
        for (let c = 0; c < 3; c++) out[i + c] = levels(d[i + c] * k * gain[c]);
      } else {
        const v = levels(gray(d, i) * k);
        const o = mode === 'bw' ? (v > 170 ? 255 : 0) : v;
        out[i] = out[i + 1] = out[i + 2] = o;
      }
      out[i + 3] = 255;
    }
  }
  return { data: out, width: W, height: H };
}
// paper (≈ 1.0 after division) → pure white; darker ink gets a little more contrast
const levels = v => v >= 235 ? 255 : Math.max(0, (v - 20) * 255 / 215);

function maxFilter(a, w, h, r) {
  const t = new Float32Array(a.length), o = new Float32Array(a.length);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let m = 0;
    for (let k = Math.max(0, x - r); k <= Math.min(w - 1, x + r); k++) m = Math.max(m, a[y * w + k]);
    t[y * w + x] = m;
  }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let m = 0;
    for (let k = Math.max(0, y - r); k <= Math.min(h - 1, y + r); k++) m = Math.max(m, t[k * w + x]);
    o[y * w + x] = m;
  }
  return o;
}
function boxBlur(a, w, h, r) {
  const t = new Float32Array(a.length), o = new Float32Array(a.length);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let s = 0, n = 0;
    for (let k = Math.max(0, x - r); k <= Math.min(w - 1, x + r); k++) { s += a[y * w + k]; n++; }
    t[y * w + x] = s / n;
  }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let s = 0, n = 0;
    for (let k = Math.max(0, y - r); k <= Math.min(h - 1, y + r); k++) { s += t[k * w + x]; n++; }
    o[y * w + x] = s / n;
  }
  return o;
}

/** Default corners when nothing is found: a small inset of the whole photo. */
export function defaultQuad(img, inset = 0.04) {
  const x0 = img.width * inset, y0 = img.height * inset, x1 = img.width * (1 - inset), y1 = img.height * (1 - inset);
  return [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
}
