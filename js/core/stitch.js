// v11: screenshot stitching. Several screenshots of one scrolled screen (a chat, a long web page) → one tall image.
// Pure functions over ImageData-like objects { width, height, data (RGBA) }; the op draws the pieces on a canvas.
//
// How it works:
// 1. Each row of pixels becomes a short brightness profile (BINS averages across the width).
// 2. Fixed bars: rows that are the same in two neighbouring shots at the same height, counted from the top (status
//    bar, app bar) and from the bottom (input box, navigation bar). They are kept once: the top bar of the first shot,
//    the bottom bar of the last.
// 3. Scroll: between the bars, the second shot's rows are the first shot's rows moved up by d pixels. Every d is
//    tried (coarse on every 4th row, then exact around the best), scoring only rows with something on them (a blank
//    background matches anything). A row's score skips its worst quarter of bins (a floating button over the
//    text), and a shot's score skips its worst 10 % of rows (a blinking cursor, a clock).
// 4. Each later shot adds only the d new rows that scrolled in.
// 5. Floating things (a round 'write' button, a 'new messages' badge) stay at one place on the screen while the
//    content moves under them. They are where two aligned shots disagree but the same screen spot agrees. Every
//    copy but the last is covered with the content from the next shot, which has scrolled out from under it.
export const BINS = 64;
const CLOSE = 3; // a row 'matches' when its difference is under this (JPEG noise stays well below)

/** rows → { p: Float32Array(height × BINS) brightness, ink: Uint8Array(height) 1 when the row has detail } */
export function rowProfiles({ width, height, data }) {
  const p = new Float32Array(height * BINS), ink = new Uint8Array(height);
  const edges = Array.from({ length: BINS + 1 }, (_, b) => Math.round(b * width / BINS));
  for (let y = 0; y < height; y++) {
    let lo = 255, hi = 0, row = y * width * 4;
    for (let b = 0; b < BINS; b++) {
      const x0 = edges[b], x1 = Math.max(x0 + 1, edges[b + 1]);
      let s = 0;
      for (let x = x0; x < x1; x++) { const i = row + x * 4; s += data[i] * 0.299 + data[i + 1] * 0.587 + data[i + 2] * 0.114; }
      const v = s / (x1 - x0);
      p[y * BINS + b] = v;
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    ink[y] = hi - lo > 6 ? 1 : 0;
  }
  return { p, ink, height, width };
}

const scratch = new Float32Array(BINS);
const KEEP = Math.round(BINS * 0.75);
/**
 * how different row ya of a is from row yb of b: the mean difference of the best 75 % of the bins, so a floating
 * button, a badge or a cursor over a few bins does not spoil a true match
 */
export function rowDiff(a, ya, b, yb) {
  const oa = ya * BINS, ob = yb * BINS;
  for (let k = 0; k < BINS; k++) scratch[k] = Math.abs(a.p[oa + k] - b.p[ob + k]);
  scratch.sort();
  let s = 0;
  for (let k = 0; k < KEEP; k++) s += scratch[k];
  return s / KEEP;
}

/**
 * the same row in two shots (a bar): at most 30 % of the row may differ by more than tol (a clock or a battery icon in a
 * corner changes; compression noise stays under tol)
 */
export function sameRow(a, ya, b, yb, tol = 8) {
  let off = 0;
  const oa = ya * BINS, ob = yb * BINS, most = BINS * 0.3;
  for (let k = 0; k < BINS; k++) if (Math.abs(a.p[oa + k] - b.p[ob + k]) > tol && ++off > most) return false;
  return true;
}

/** fixed bars shared by two shots of the same height: { top, bottom } rows (each at most 30 % of the height) */
export function fixedBars(a, b) {
  const h = Math.min(a.height, b.height), cap = Math.floor(h * 0.3);
  let top = 0, bottom = 0;
  while (top < cap && sameRow(a, top, b, top)) top++;
  while (bottom < cap && sameRow(a, a.height - 1 - bottom, b, b.height - 1 - bottom)) bottom++;
  return { top, bottom };
}

/**
 * The scroll between two shots: { d, err, rows } with d = how many pixels the content moved up, or null when no
 * overlap is found. top/bottom: the fixed bars (rows excluded from both shots).
 */
export function findScroll(a, b, { top = 0, bottom = 0, maxErr = 8 } = {}) {
  const bodyA = a.height - top - bottom, bodyB = b.height - top - bottom;
  const body = Math.min(bodyA, bodyB);
  if (body < 16) return null;
  const minOverlap = Math.max(12, Math.round(body * 0.04));
  // score one d: rows of b's body [top, top + n) against a's [top + d, top + d + n)
  const score = (d, step) => {
    const n = Math.min(bodyA - d, bodyB);
    if (n < minOverlap) return null;
    const errs = [];
    for (let k = 0; k < n; k += step) {
      const ya = top + d + k, yb = top + k;
      if (!a.ink[ya] && !b.ink[yb]) continue;
      errs.push(rowDiff(a, ya, b, yb));
    }
    if (errs.length * step < Math.max(8, minOverlap * 0.25)) return null; // too little to go on (all blank)
    errs.sort((x, y) => x - y);
    const keep = Math.max(1, Math.ceil(errs.length * 0.9));
    let s = 0, close = 0;
    for (let i = 0; i < keep; i++) s += errs[i];
    for (const e of errs) if (e < CLOSE) close++;
    return { err: s / keep, rows: errs.length * step, close: close / errs.length };
  };
  let best = null;
  for (let d = 1; d <= bodyA - minOverlap; d++) {
    const r = score(d, 4);
    if (r && (!best || r.err < best.err - 1e-9)) best = { d, ...r };
  }
  if (!best) return null;
  // exact around the coarse best
  let fine = null;
  for (let d = Math.max(1, best.d - 4); d <= best.d + 4; d++) {
    const r = score(d, 1);
    if (r && (!fine || r.err < fine.err - 1e-9)) fine = { d, ...r };
  }
  // a true overlap matches almost every row; look-alike screens (chat bubbles) match only some (measured: 1.0 vs 0.64–0.70)
  return fine && fine.err <= maxErr && fine.close >= 0.85 ? fine : null;
}

/**
 * The whole plan for shots (same width, in order): pieces [{ img, y0, y1 }] to stack, and per join what was found.
 * A join with no overlap adds the next shot's whole body (and says so).
 */
export function stitchPlan(profiles) {
  const joins = [];
  for (let i = 1; i < profiles.length; i++) joins.push(findJoin(profiles[i - 1], profiles[i]));
  return planFromJoins(profiles, joins);
}

/**
 * what joins shot a to the next shot b: { top, bottom, d, err, close } (d null when no overlap was found; d 0 with
 * same: true when b is the same screen again, as when one more shot is taken at the end of a chat)
 */
export function findJoin(a, b) {
  const bars = fixedBars(a, b); // counts from each shot's own top and bottom, so different heights work too
  if (a.height === b.height) { // the same screen again?
    let ink = 0, same = 0;
    for (let y = 0; y < a.height; y++) {
      if (!a.ink[y] && !b.ink[y]) continue;
      ink++;
      if (sameRow(a, y, b, y)) same++;
    }
    if (!ink || same / ink >= 0.97) return { top: 0, bottom: 0, d: 0, err: 0, close: 1, same: true };
  }
  const s = findScroll(a, b, bars);
  return { ...bars, d: s ? s.d : null, err: s ? s.err : null, close: s ? s.close : null };
}

/**
 * pieces from joins already found (the op finds them one by one, with progress and Stop). Each piece starts exactly
 * where the last one ended and ends above the bottom bar its own join found (a bar found too tall only moves the seam;
 * one found too short would lose rows, so each join's own bar is used, never the smallest of all).
 */
export function planFromJoins(profiles, joins) {
  const n = profiles.length;
  const real = joins.filter(j => !j.same);
  const fallback = { top: real.length ? Math.min(...real.map(j => j.top)) : 0, bottom: real.length ? Math.min(...real.map(j => j.bottom)) : 0 };
  const bar = i => (joins[i] && !joins[i].same ? joins[i] : fallback); // bars of the join after shot i
  const barIn = i => (joins[i - 1] && !joins[i - 1].same ? joins[i - 1] : fallback); // bars of the join before shot i
  const T = fallback.top;
  const lastBottom = n > 1 ? barIn(n - 1).bottom : 0;
  const endOf = i => profiles[i].height - (i < n - 1 ? bar(i).bottom : lastBottom);
  const pieces = [{ img: 0, y0: 0, y1: endOf(0) }];
  let prevEnd = endOf(0); // in the previous shot's rows
  for (let i = 1; i < n; i++) {
    const j = joins[i - 1], end = endOf(i), top = barIn(i).top;
    // with a scroll d, the previous shot's row r is this shot's row r - d; with no overlap, the whole body is new
    const start = j.d != null ? Math.max(top, prevEnd - j.d) : top;
    pieces.push({ img: i, y0: start, y1: end });
    prevEnd = Math.max(start, end);
  }
  if (lastBottom && n > 1) pieces.push({ img: n - 1, y0: profiles[n - 1].height - lastBottom, y1: profiles[n - 1].height });
  if (n > 1) addPatches(profiles, joins, pieces, T);
  return { pieces: pieces.filter(p => p.y1 > p.y0), joins };
}

/**
 * Floating overlays in screen rows: [{ y0, y1, b0, b1 }] (bins b0..b1). Found on each join with a scroll: bins where
 * the content-aligned rows differ but the same screen rows agree, in bands of at least 6 rows.
 */
export function findOverlays(profiles, joins, T, tol = 10) {
  const H = Math.min(...profiles.map(p => p.height));
  const mask = Array.from({ length: H }, () => new Uint8Array(BINS));
  joins.forEach((j, i) => {
    if (!j.d) return; // no overlap, or the same screen again
    const a = profiles[i], b = profiles[i + 1];
    for (let y = T + j.d; y < Math.min(H, a.height - j.bottom); y++) {
      const oa = y * BINS, oc = (y - j.d) * BINS, of = y * BINS;
      for (let k = 0; k < BINS; k++) {
        const moved = Math.abs(a.p[oa + k] - b.p[oc + k]) > tol; // aligned content disagrees here…
        const fixed = Math.abs(a.p[oa + k] - b.p[of + k]) < 3; // …but the same screen spot agrees
        if (moved && fixed) mask[y][k] = 1;
      }
    }
  });
  const out = [];
  let cur = null;
  for (let y = 0; y <= H; y++) {
    let b0 = BINS, b1 = -1;
    if (y < H) for (let k = 0; k < BINS; k++) if (mask[y][k]) { if (k < b0) b0 = k; b1 = k; }
    if (b1 >= 0) {
      if (cur) { cur.y1 = y + 1; cur.b0 = Math.min(cur.b0, b0); cur.b1 = Math.max(cur.b1, b1); } else cur = { y0: y, y1: y + 1, b0, b1 };
    } else if (cur) {
      if (cur.y1 - cur.y0 >= 6) out.push(cur);
      cur = null;
    }
  }
  // the edges of a round button blend into the background: widen by a bin and a few rows
  return out.map(o => ({ y0: Math.max(T, o.y0 - 3), y1: Math.min(H, o.y1 + 3), b0: Math.max(0, o.b0 - 1), b1: Math.min(BINS - 1, o.b1 + 1) }));
}

/** piece.patches = [{ img, sy, y0, y1, b0, b1 }]: rows y0..y1 of the piece, bins b0..b1, drawn from img at row sy */
function addPatches(profiles, joins, pieces, T) {
  const overlays = findOverlays(profiles, joins, T);
  if (!overlays.length) return;
  const last = profiles.length - 1;
  for (const pc of pieces) {
    if (pc.img === last) continue; // the last shot keeps its button: that is how the screen really looks
    for (const o of overlays) {
      const y0 = Math.max(pc.y0, o.y0), y1 = Math.min(pc.y1, o.y1);
      if (y1 <= y0) continue;
      // the same content in a later shot, scrolled out from under the button (the next one, or one after it when a
      // short last scroll left it still covered)
      let shift = 0;
      for (let k = pc.img; k < last; k++) {
        const j = joins[k];
        if (j.d == null) break;
        shift += j.d;
        const sy = y0 - shift;
        if (sy < T) break;
        if (overlays.every(q => sy + (y1 - y0) <= q.y0 || sy >= q.y1)) {
          (pc.patches ||= []).push({ img: k + 1, sy, y0, y1, b0: o.b0, b1: o.b1 });
          break;
        }
      }
    }
  }
}

