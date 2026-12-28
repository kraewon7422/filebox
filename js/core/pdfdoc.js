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
 * The gutter of a two-column page: {g0, g1} (x from, x to), or null. It is the widest band in the middle 30–70 %
 * that almost no line crosses, with real prose on both sides (most lines fill their column), so a table whose columns
 * happen to leave a gap is not taken for one.
 */
export function findGutter(words, size) {
  const lines = textLines(words);
  if (lines.length < 8) return null;
  let L = Infinity, R = -Infinity;
  for (const w of words) { L = Math.min(L, w.x0); R = Math.max(R, w.x1); }
  const W = R - L;
  if (!(W > size * 20)) return null;
  const n = Math.ceil(W) + 1, cover = new Uint16Array(n), seen = new Uint8Array(n);
  for (const l of lines) {
    seen.fill(0);
    for (const w of l.words) for (let x = Math.max(0, Math.floor(w.x0 - L)); x <= Math.min(n - 1, Math.ceil(w.x1 - L)); x++) seen[x] = 1;
    for (let x = 0; x < n; x++) cover[x] += seen[x];
  }
  const free = Math.max(1, Math.floor(lines.length * 0.08));
  let best = null;
  for (let x = Math.floor(W * 0.3); x <= Math.ceil(W * 0.7); x++) {
    if (cover[x] > free) continue;
    let e = x;
    while (e + 1 < n && cover[e + 1] <= free) e++;
    if (!best || e - x > best[1] - best[0]) best = [x, e];
    x = e;
  }
  if (!best || best[1] - best[0] < Math.max(size * 0.9, 5)) return null;
  const g0 = L + best[0], g1 = L + best[1];
  if (g0 - L < W * 0.25 || R - g1 < W * 0.25) return null;
  // both sides carry prose: enough lines on each side, side by side (not one under the other), most filling their side.
  // (The two columns' baselines need not line up, so a line rarely has words on both sides.)
  let nL = 0, nR = 0, topL = Infinity, botL = -Infinity, topR = Infinity, botR = -Infinity;
  const fillL = [], fillR = [];
  for (const l of lines) {
    const lw = l.words.filter(w => w.x1 <= g0 + 0.5), rw = l.words.filter(w => w.x0 >= g1 - 0.5);
    if (lw.length) { nL++; topL = Math.min(topL, l.y0); botL = Math.max(botL, l.y1); fillL.push((lw[lw.length - 1].x1 - lw[0].x0) / (g0 - L)); }
    if (rw.length) { nR++; topR = Math.min(topR, l.y0); botR = Math.max(botR, l.y1); fillR.push((rw[rw.length - 1].x1 - rw[0].x0) / (R - g1)); }
  }
  const min = Math.max(4, lines.length * 0.2);
  if (nL < min || nR < min) return null;
  if (Math.min(botL, botR) - Math.max(topL, topR) < 0.5 * Math.min(botL - topL, botR - topR)) return null;
  const prose = a => a.length > 0 && a.filter(f => f >= 0.6).length / a.length >= 0.5;
  if (!prose(fillL) || !prose(fillR)) return null;
  return { g0, g1 };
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
  const gutter = findGutter(free, size);

  // lines, each with its column: -1 = across the page (or a one-column page), 0 = left, 1 = right
  const make = (ws, col) => textLines(ws).map(l => ({ ...l, col, text: lineText(l), x0: l.words[0].x0, x1: l.words[l.words.length - 1].x1 })).filter(l => l.text);
  let lines;
  if (!gutter) {
    for (const t of tables) t.col = -1;
    lines = make(clean.filter(w => !tables.some(t => inside(w, t))), -1);
  } else {
    // loose tables are looked for again inside each column (prose in two columns looks like a 2-column table)
    const { g0, g1 } = gutter;
    const crosses = w => w.x1 > g0 + 0.5 && w.x0 < g1 - 0.5;
    const spanWords = new Set(textLines(free).filter(l => l.words.some(crosses)).flatMap(l => l.words));
    const left = free.filter(w => !spanWords.has(w) && w.x1 <= g0 + 0.5);
    const right = free.filter(w => !spanWords.has(w) && w.x0 >= g1 - 0.5);
    const looseL = findTables(left, []), looseR = findTables(right, []);
    for (const t of ruled) t.col = t.x1 <= g1 ? 0 : t.x0 >= g0 ? 1 : -1;
    for (const t of looseL) t.col = 0;
    for (const t of looseR) t.col = 1;
    tables = [...ruled, ...looseL, ...looseR];
    const out = ws => ws.filter(w => !tables.some(t => inside(w, t)));
    lines = [...make(out([...spanWords]), -1), ...make(out(left), 0), ...make(out(right), 1)];
  }
  // page numbers and lone running heads at the very top or bottom
  lines = lines.filter(l => !((l.y1 < height * 0.08 || l.y0 > height * 0.92) && isPageNumber(l.text)));

  // each column's left edge (most lines start there), right edge and middle
  const geo = {};
  for (const col of [-1, 0, 1]) {
    const ls = lines.filter(l => l.col === col);
    if (!ls.length) continue;
    const left = median(ls.map(l => l.x0)), start = Math.min(...ls.map(l => l.x0)), right = Math.max(...ls.map(l => l.x1), left + 1);
    geo[col] = col === -1 ? { left, right, mid: width / 2, w: width } : { left, right, mid: (start + right) / 2, w: right - start };
  }

  const items = [];
  for (const l of lines) {
    const g = geo[l.col], ratio = lineSize(l) / size;
    const level = !headingLike(l.text) ? 0 : ratio >= 1.55 ? 1 : ratio >= 1.28 ? 2 : ratio >= 1.14 ? 3 : 0;
    const mid = (l.x0 + l.x1) / 2;
    const centred = Math.abs(mid - g.mid) < g.w * 0.04 && l.x1 - l.x0 < (g.right - g.left) * 0.75 && l.x0 - g.left > size * 2;
    items.push({ y0: l.y0, y1: l.y1, col: l.col, line: l, level, align: centred ? 'center' : 'left' });
  }
  for (const t of tables) items.push({ y0: t.y0, y1: t.y1, col: t.col, table: t.rows });

  // reading order: a line or table across the page closes the columns above it; between two of those, the left
  // column is read before the right one
  const across = items.filter(i => i.col === -1).map(i => i.y0).sort((a, b) => a - b);
  const above = y => { let k = 0; while (k < across.length && across[k] < y) k++; return k; };
  for (const it of items) it.key = it.col === -1 ? [2 * above(it.y0) + 1, 0] : [2 * above(it.y0), it.col];
  items.sort((a, b) => a.key[0] - b.key[0] || a.key[1] - b.key[1] || a.y0 - b.y0);
  // the first and last item of each column run (a paragraph may go on from the left column's foot to the right's top)
  items.forEach((it, k) => {
    const same = j => items[j] && items[j].key[0] === it.key[0] && items[j].key[1] === it.key[1];
    it.first = !same(k - 1);
    it.last = !same(k + 1);
  });

  // the usual distance from one line to the next, per column
  const lead = {};
  for (const col of Object.keys(geo)) {
    const ls = items.filter(i => i.line && String(i.col) === col), p = [];
    for (let k = 1; k < ls.length; k++) {
      const d = ls[k].y0 - ls[k - 1].y0, h = lineSize(ls[k].line);
      if ((col === '-1' || ls[k].key[0] === ls[k - 1].key[0]) && d > 0 && d < 3 * h) p.push(d);
    }
    lead[col] = median(p);
  }

  const blocks = [];
  let cur = null, prev = null;
  const flush = () => { if (cur) blocks.push(cur); cur = null; };
  for (const it of items) {
    if (it.table) { flush(); blocks.push({ type: 'table', rows: it.table }); prev = null; continue; }
    const l = it.line, h = lineSize(l);
    let cont = false;
    if (cur && prev && !it.level && !cur.level && it.align === (cur.align || 'left') && Math.abs(h - lineSize(prev.line)) < 0.15 * h) {
      const gp = geo[prev.col], gl = geo[l.col], pitch = l.y0 - prev.line.y0;
      // across-the-page lines follow each other in order; column lines must be in the same run
      const sameRun = prev.col === l.col && (l.col === -1 || prev.key[0] === it.key[0]);
      const near = sameRun
        ? pitch > 0 && pitch <= Math.max(1.9 * h, (lead[l.col] || 0) * 1.15) && pitch <= 3.2 * h // the next line at the usual pitch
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
