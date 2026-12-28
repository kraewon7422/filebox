// v10: a PDF page's words, lines and tables → document blocks (paragraphs, headings, tables) for PDF → Word/HWPX.
// Pure functions; input from js/lib/pdfjs.js pageWordsAndLines (points, top-left origin).
//
// - Tables come from tables.js; their words are taken out of the running text.
// - Two-column pages: an empty vertical band through the middle (the gutter) splits the page. Text is read down the
//   left column, then the right; a line or table that crosses the gutter (a title, a wide table) cuts both columns.
// - Lines join into a paragraph while they follow each other at the page's usual line pitch, start at about the same
//   place and are of about the same size. A bigger gap, an indent, a size change or a short previous line starts a
//   new one. A paragraph can run on from the foot of the left column to the top of the right one.
// - Text clearly bigger than the page's usual size becomes a heading (3 levels by size).
// - A short line centred on the page (or column) is centred. Page numbers alone at the top or bottom are dropped.
import { findTables, textLines } from './tables.js';

const cy = w => (w.y0 + w.y1) / 2;
const hgt = l => Math.max(1, l.y1 - l.y0);
const median = a => { const s = [...a].sort((x, y) => x - y); return s.length ? s[s.length >> 1] : 0; };
/** a line's text size: the middle of its words' heights (a superscript or a tall math sign does not make it big) */
const lineSize = l => median(l.words.map(w => w.y1 - w.y0)) || hgt(l);
// a heading is short and does not end like a sentence
const headingLike = t => [...t].length <= 60 && !/(다|요|함|음|됨|임)\.$|[.。,;:]$/.test(t.trim());

/** the text of one line: words joined with a space where there is a visible gap */
export function lineText(line) {
  let s = '', last = null;
  for (const w of line.words) {
    if (last) s += w.x0 - last.x1 > 0.12 * Math.min(w.y1 - w.y0, last.y1 - last.y0) ? ' ' : '';
    s += w.s;
    last = w;
  }
  return s.trim();
}

const ROMAN = /^(?=[mdclxvi])m{0,3}(cm|cd|d?c{0,3})(xc|xl|l?x{0,3})(ix|iv|v?i{0,3})$/i;
export function isPageNumber(t) {
  const c = t.replace(/^[-–—\s]+|[-–—\s]+$/g, '');
  return /^\d{1,4}(\s*\/\s*\d{1,4})?$/.test(c) || /^\d{1,4}\s*쪽$/.test(c) || ROMAN.test(c);
}

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
/** two lines of one paragraph → one text */
export function joinLines(a, b) {
  if (/[A-Za-z]-$/.test(a) && /^[a-z]/.test(b)) return a.slice(0, -1) + b; // "exam-" + "ple" → "example"
  if (/\S-$/.test(a)) return a + b; // "COVID-" + "19" keeps its hyphen
  if (CJK.test(a.slice(-1)) && CJK.test(b[0] || '')) return a + b; // Chinese and Japanese have no spaces
  return `${a} ${b}`;
}

/**
 * Two-column bands of a page. lines: textLines() of the page's words, top to bottom. Returns
 * [{ x, top, bottom, lines: Set }]: for each band, the split x and the lines in it, read as a left and a right column.
 *
 * A band is the longest run of consecutive lines (at least 8) that no word crosses at some x in the middle 30–70 %,
 * with a clear gap (≥ about one letter) between the two sides, at least 8 lines on each side next to each other,
 * columns of about the same width, and prose
 * on both sides (most lines fill their column), so a table whose columns leave a gap is not taken for one. The lines
 * above and below a band are searched again, so a full-width title and abstract over two columns, or a figure caption
 * across the middle, are found. Everything outside the bands is read across the page.
 */
export function findColumns(lines, size, depth = 0) {
  if (lines.length < 8 || depth > 3) return [];
  let L = Infinity, R = -Infinity;
  for (const l of lines) for (const w of l.words) { L = Math.min(L, w.x0); R = Math.max(R, w.x1); }
  const W = R - L;
  if (!(W > size * 20)) return [];
  let best = null;
  // a run of lines s..e split at x, if it passes as two columns: { x, s, e, n, gap, lx, g1 }; else null
  const judge = (x, s, e) => {
    const run = lines.slice(s, e);
    let g0 = -Infinity, g1 = Infinity, lx = Infinity, rx = -Infinity, nL = 0, nR = 0;
    let topL = Infinity, botL = -Infinity, topR = Infinity, botR = -Infinity;
    const sides = run.map(l => {
      const lw = l.words.filter(w => w.x1 <= x), rw = l.words.filter(w => w.x0 >= x);
      if (lw.length) { nL++; g0 = Math.max(g0, lw[lw.length - 1].x1); lx = Math.min(lx, lw[0].x0); topL = Math.min(topL, l.y0); botL = Math.max(botL, l.y1); }
      if (rw.length) { nR++; g1 = Math.min(g1, rw[0].x0); rx = Math.max(rx, rw[rw.length - 1].x1); topR = Math.min(topR, l.y0); botR = Math.max(botR, l.y1); }
      return [lw, rw];
    });
    const min = Math.max(8, run.length * 0.2);
    if (nL < min || nR < min || g1 - g0 < Math.max(size * 0.9, 5)) return null;
    if (g0 - lx < W * 0.25 || rx - g1 < W * 0.25) return null; // each column is a real width
    // columns of a page are about as wide as each other (text beside a figure, or a two-part table, is not)
    if (Math.min(g0 - lx, rx - g1) / Math.max(g0 - lx, rx - g1) < 0.75) return null;
    // side by side, not one under the other (the two columns' baselines need not line up)
    if (Math.min(botL, botR) - Math.max(topL, topR) < 0.5 * Math.min(botL - topL, botR - topR)) return null;
    const fillL = [], fillR = [];
    for (const [lw, rw] of sides) {
      if (lw.length) fillL.push((lw[lw.length - 1].x1 - lw[0].x0) / (g0 - lx));
      if (rw.length) fillR.push((rw[rw.length - 1].x1 - rw[0].x0) / (rx - g1));
    }
    const prose = a => a.length > 0 && a.filter(f => f >= 0.6).length / a.length >= 0.5;
    if (!prose(fillL) || !prose(fillR)) return null;
    return { x: (g0 + g1) / 2, s, e, n: e - s, gap: g1 - g0, lx, g1 };
  };
  const consider = (x, s, e) => {
    const c = judge(x, s, e);
    if (c && (!best || c.n > best.n || (c.n === best.n && c.gap > best.gap))) best = c;
  };
  for (let x = Math.floor(L + W * 0.3); x <= Math.ceil(L + W * 0.7); x++) {
    let s = -1;
    for (let i = 0; i <= lines.length; i++) {
      const open = i < lines.length && !lines[i].words.some(w => w.x0 < x && w.x1 > x);
      if (open) { if (s < 0) s = i; continue; }
      if (s >= 0 && i - s >= 8 && (!best || i - s >= best.n)) consider(x, s, i);
      s = -1;
    }
  }
  if (!best) return [];
  // a line at the band's top or bottom that starts at neither column's left edge (a centred title that happens to
  // clear the gutter) is read across the page instead
  const atEdge = l => {
    if (Math.abs(l.words[0].x0 - best.lx) < size * 3 || Math.abs(l.words[0].x0 - best.g1) < size * 3) return true;
    // a centred heading in the left column beside ordinary right-column text still belongs to the band
    const r = l.words.find(w => w.x0 >= best.x);
    return !!r && l.words[0].x1 <= best.x && Math.abs(r.x0 - best.g1) < size * 0.5;
  };
  const s0 = best.s, e0 = best.e;
  while (best.s < best.e && !atEdge(lines[best.s])) best.s++;
  while (best.e > best.s && !atEdge(lines[best.e - 1])) best.e--;
  // what is left must pass again; if it does not, columns above or below this run are still looked for
  if (best.e - best.s < 8 || !(best = judge(best.x, best.s, best.e))) {
    return [...findColumns(lines.slice(0, s0), size, depth + 1), ...findColumns(lines.slice(e0), size, depth + 1)];
  }
  const band = lines.slice(best.s, best.e);
  return [
    ...findColumns(lines.slice(0, best.s), size, depth + 1),
    { x: best.x, top: band[0].y0, bottom: band[band.length - 1].y1, lines: new Set(band) },
    ...findColumns(lines.slice(best.e), size, depth + 1),
  ];
}

const inside = (w, t) => cy(w) > t.y0 - 1 && cy(w) < t.y1 + 1 && (w.x0 + w.x1) / 2 > t.x0 - 1 && (w.x0 + w.x1) / 2 < t.x1 + 1;

/**
 * One page → blocks. body: the usual text height of the whole document (so headings are judged the same on
 * every page); give null to use this page's own.
 */
export function pageBlocks({ words, segs = [], width, height }, body = null) {
  const clean = words.filter(w => w.s && w.s.trim() && w.x1 > w.x0 && w.y1 > w.y0);
  const size = body || bodySize([{ words: clean }]);
  let tables = findTables(clean, segs);
  const ruled = tables.filter(t => t.ruled);
  const free = clean.filter(w => !ruled.some(t => inside(w, t)));
  // Wide rules and wide ruled tables cut the page into parts, each searched for columns on its own (a full-width
  // table or divider between two-column text). A narrower rule across the gap inside a band means a table, not two
  // columns of text.
  const rules = segs.filter(g => Math.abs(g.y1 - g.y0) < 3 && Math.abs(g.x1 - g.x0) > 20);
  let tx0 = Infinity, tx1 = -Infinity;
  for (const w of clean) { tx0 = Math.min(tx0, w.x0); tx1 = Math.max(tx1, w.x1); }
  const wide = (a, b) => Math.max(a, b) - Math.min(a, b) > (tx1 - tx0) * 0.6;
  // a ruled table that is wide, or that sits across the middle of the text, cuts the page like a wide rule
  const mid = (tx0 + tx1) / 2;
  const cutting = ruled.filter(t => wide(t.x0, t.x1) || (t.x0 < mid && t.x1 > mid));
  const cuts = [...rules.filter(g => wide(g.x0, g.x1)).map(g => (g.y0 + g.y1) / 2), ...cutting.flatMap(t => [t.y0, t.y1])]
    .sort((a, b) => a - b);
  // rules that belong to a table already found do not count against a band (they are that table's own lines)
  const ownRule = g => ruled.some(t => (g.y0 + g.y1) / 2 >= t.y0 - 2 && (g.y0 + g.y1) / 2 <= t.y1 + 2 && Math.min(g.x0, g.x1) >= t.x0 - 2 && Math.max(g.x0, g.x1) <= t.x1 + 2);
  const parts = [];
  for (const l of textLines(free)) {
    let k = 0;
    while (k < cuts.length && cuts[k] < (l.y0 + l.y1) / 2) k++;
    (parts[k] ||= []).push(l);
  }
  const bands = parts.filter(Boolean).flatMap(ls => findColumns(ls, size)).filter(b => !rules.some(g => !wide(g.x0, g.x1) && !ownRule(g)
    && Math.min(g.x0, g.x1) < b.x - 5 && Math.max(g.x0, g.x1) > b.x + 5 && (g.y0 + g.y1) / 2 > b.top + 2 && (g.y0 + g.y1) / 2 < b.bottom - 2))
    .sort((a, b) => a.top - b.top);

  // lines, each with its column (-1 = across the page, 0 = left, 1 = right) and two-column band
  const make = (ws, col, band = -1) => textLines(ws).map(l => ({ ...l, col, band, text: lineText(l), x0: l.words[0].x0, x1: l.words[l.words.length - 1].x1 })).filter(l => l.text);
  let lines;
  if (!bands.length) {
    for (const t of tables) { t.col = -1; t.band = -1; }
    lines = make(clean.filter(w => !tables.some(t => inside(w, t))), -1);
  } else {
    // loose tables are looked for again inside each column (prose in two columns looks like a 2-column table)
    const bandOf = new Map();
    bands.forEach((b, i) => { for (const l of b.lines) for (const w of l.words) bandOf.set(w, i); });
    const across = free.filter(w => !bandOf.has(w));
    const sides = bands.map((b, i) => {
      const ws = free.filter(w => bandOf.get(w) === i);
      return [ws.filter(w => w.x1 <= b.x), ws.filter(w => w.x1 > b.x)];
    });
    for (const t of ruled) {
      const i = bands.findIndex(b => (t.y0 + t.y1) / 2 >= b.top && (t.y0 + t.y1) / 2 <= b.bottom && (t.x1 <= b.x || t.x0 >= b.x));
      t.band = i; t.col = i < 0 ? -1 : t.x1 <= bands[i].x ? 0 : 1;
    }
    tables = [...ruled];
    // tables without lines across the page, looked for between the bands (one cannot reach into a band)
    const gaps = [];
    for (const w of across) {
      let k = 0;
      while (k < bands.length && bands[k].bottom < cy(w)) k++;
      (gaps[k] ||= []).push(w);
    }
    for (const ws of gaps.filter(Boolean)) for (const t of findTables(ws, [])) tables.push({ ...t, col: -1, band: -1 });
    sides.forEach(([l, r], i) => {
      for (const t of findTables(l, [])) tables.push({ ...t, col: 0, band: i });
      for (const t of findTables(r, [])) tables.push({ ...t, col: 1, band: i });
    });
    const out = ws => ws.filter(w => !tables.some(t => inside(w, t)));
    lines = [...make(out(across), -1), ...sides.flatMap(([l, r], i) => [...make(out(l), 0, i), ...make(out(r), 1, i)])];
  }
  // page numbers and lone running heads at the very top or bottom
  lines = lines.filter(l => !((l.y1 < height * 0.08 || l.y0 > height * 0.92) && isPageNumber(l.text)));

  // each column's left edge (most lines start there), right edge and middle. On a page with columns, text across
  // the page is measured against the whole text area (a lone centred title must still look centred).
  const geo = {}, gk = l => `${l.band}:${l.col}`;
  for (const k of new Set(lines.map(gk))) {
    const ls = lines.filter(l => gk(l) === k), col = ls[0].col;
    if (col === -1 && bands.length) {
      const all = clean.filter(w => !tables.some(t => inside(w, t)));
      const left = Math.min(...all.map(w => w.x0)), right = Math.max(...all.map(w => w.x1));
      geo[k] = { left, right, mid: width / 2, w: width };
      continue;
    }
    const left = median(ls.map(l => l.x0)), start = Math.min(...ls.map(l => l.x0)), right = Math.max(...ls.map(l => l.x1), left + 1);
    geo[k] = col === -1 ? { left, right, mid: width / 2, w: width } : { left, right, mid: (start + right) / 2, w: right - start };
  }

  const items = [];
  for (const l of lines) {
    const g = geo[gk(l)], ratio = lineSize(l) / size;
    const level = !headingLike(l.text) ? 0 : ratio >= 1.55 ? 1 : ratio >= 1.28 ? 2 : ratio >= 1.14 ? 3 : 0;
    const mid = (l.x0 + l.x1) / 2;
    const centred = Math.abs(mid - g.mid) < g.w * 0.04 && l.x1 - l.x0 < (g.right - g.left) * 0.75 && l.x0 - g.left > size * 2;
    items.push({ y0: l.y0, y1: l.y1, col: l.col, band: l.band, line: l, level, align: centred ? 'center' : 'left' });
  }
  for (const t of tables) items.push({ y0: t.y0, y1: t.y1, col: t.col, band: t.band, table: t.rows });

  // reading order: units top to bottom, each either one thing across the page or one two-column band (its left
  // column, then its right)
  const units = [...bands.map((b, i) => ({ y: b.top, band: i })), ...items.filter(i => i.col === -1).map(it => ({ y: it.y0, it }))]
    .sort((a, b) => a.y - b.y);
  units.forEach((u, k) => { if (u.it) u.it.key = [k, 0]; });
  const unitOfBand = new Map(units.map((u, k) => [u.band, k]).filter(([b]) => b !== undefined));
  for (const it of items) if (it.col !== -1) it.key = [unitOfBand.get(it.band), it.col];
  items.sort((a, b) => a.key[0] - b.key[0] || a.key[1] - b.key[1] || a.y0 - b.y0);
  // the first and last item of each column (a paragraph may go on from the left column's foot to the right's top)
  items.forEach((it, k) => {
    const same = j => items[j] && items[j].key[0] === it.key[0] && items[j].key[1] === it.key[1];
    it.first = !same(k - 1);
    it.last = !same(k + 1);
  });

  // the usual distance from one line to the next, per column
  const lead = {};
  for (const k of Object.keys(geo)) {
    const ls = items.filter(i => i.line && gk(i) === k), p = [];
    for (let j = 1; j < ls.length; j++) {
      const d = ls[j].y0 - ls[j - 1].y0, h = lineSize(ls[j].line);
      if (d > 0 && d < 3 * h) p.push(d);
    }
    lead[k] = median(p);
  }

  const blocks = [];
  let cur = null, prev = null;
  const flush = () => { if (cur) blocks.push(cur); cur = null; };
  for (const it of items) {
    if (it.table) { flush(); blocks.push({ type: 'table', rows: it.table }); prev = null; continue; }
    const l = it.line, h = lineSize(l);
    let cont = false;
    if (cur && prev && !it.level && !cur.level && it.align === (cur.align || 'left') && Math.abs(h - lineSize(prev.line)) < 0.15 * h) {
      const gp = geo[gk(prev)], gl = geo[gk(it)], pitch = l.y0 - prev.line.y0;
      // across-the-page lines follow each other in order; column lines must be in the same column of the same band
      const sameRun = gk(prev) === gk(it) && (l.col === -1 || prev.key[0] === it.key[0]);
      const near = sameRun
        ? pitch > 0 && pitch <= Math.max(1.9 * h, (lead[gk(it)] || 0) * 1.15) && pitch <= 3.2 * h // the next line at the usual pitch
        : prev.col === 0 && l.col === 1 && prev.key[0] === it.key[0] && prev.last && it.first; // left foot → right top
      const dl = l.x0 - gl.left, dp = prev.line.x0 - gp.left;
      cont = near
        && dl - dp < size * 1.5 && dp - dl < size * 3 // no new indent (a hanging first line may start further right)
        && prev.line.x1 > gp.right - size * 3; // the previous line ran to the right edge (else it ended the paragraph)
    }
    if (cont) cur.text = joinLines(cur.text, l.text);
    else {
      flush();
      cur = { type: 'p', text: l.text, ...(it.level ? { level: it.level } : {}), ...(it.align === 'center' ? { align: 'center' } : {}) };
    }
    prev = it;
  }
  flush();
  return blocks;
}

/** the usual text height over several pages' words (for pageBlocks' body) */
export function bodySize(pages) {
  // the height most of the letters have: each word counts once per letter
  const hs = [];
  for (const p of pages) for (const w of p.words) { const h = w.y1 - w.y0; for (let i = [...w.s].length; i > 0; i--) hs.push(h); }
  return median(hs) || 10;
}
