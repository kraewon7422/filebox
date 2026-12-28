// v10: find tables on a PDF page from where its words sit and from the lines drawn on it.
// Pure functions (no PDF library): the caller gives words and line segments in page units, top-left origin.
//
// Two kinds of tables:
// 1. Ruled: drawn lines that cross each other. Row edges = horizontal lines, column edges = vertical lines;
//    each word goes to the grid cell its centre is in. A table with only horizontal rules (common in reports)
//    takes its rows from the rules and its columns from the gaps between words.
// 2. Unruled: runs of lines that each split into two or more cells at wide gaps. Columns are the bands that the
//    commonest kind of line in the run uses; the other lines' cells join the nearest band.
//
// words: [{ s, x0, y0, x1, y1 }]   segs: [{ x0, y0, x1, y1 }] (thin, axis-aligned; anything else is ignored)
// → [{ x0, y0, x1, y1, rows: [[string]], ruled: bool }] in reading order.

const TOL = 2; // page units (points): lines this close are the same line
const REACH = 4; // a rule that stops this short of another still meets it (cell borders are often drawn inset)

/** thin boxes → horizontal { y, x0, x1 } and vertical { x, y0, y1 } rules, merged where they continue each other */
export function rulesFrom(segs) {
  const h = [], v = [];
  for (const s of segs) {
    const w = Math.abs(s.x1 - s.x0), ht = Math.abs(s.y1 - s.y0);
    const x0 = Math.min(s.x0, s.x1), x1 = Math.max(s.x0, s.x1), y0 = Math.min(s.y0, s.y1), y1 = Math.max(s.y0, s.y1);
    if (ht <= 3 && w >= 6) h.push({ y: (y0 + y1) / 2, x0, x1 });
    else if (w <= 3 && ht >= 6) v.push({ x: (x0 + x1) / 2, y0, y1 });
  }
  // first gather the pieces on one line (same position), then join pieces along it that touch
  const merge = (list, at, a, b) => {
    list.sort((p, q) => p[at] - q[at]);
    const lines = [];
    for (const l of list) {
      const g = lines[lines.length - 1];
      if (g && l[at] - g[g.length - 1][at] <= TOL) g.push(l); else lines.push([l]);
    }
    const out = [];
    for (const g of lines) {
      const pos = g.reduce((s, l) => s + l[at], 0) / g.length;
      g.sort((p, q) => p[a] - q[a]);
      let cur = null;
      for (const l of g) {
        if (cur && l[a] <= cur[b] + REACH) cur[b] = Math.max(cur[b], l[b]);
        else { cur = { ...l, [at]: pos }; out.push(cur); }
      }
    }
    return out;
  };
  return { h: merge(h, 'y', 'x0', 'x1'), v: merge(v, 'x', 'y0', 'y1') };
}

/** values within TOL of each other → one value (their mean), sorted */
function clusterValues(vals) {
  const s = [...vals].sort((a, b) => a - b), out = [];
  let group = [];
  for (const x of s) {
    if (group.length && x - group[group.length - 1] > TOL) { out.push(group.reduce((a, b) => a + b) / group.length); group = []; }
    group.push(x);
  }
  if (group.length) out.push(group.reduce((a, b) => a + b) / group.length);
  return out;
}

const cx = w => (w.x0 + w.x1) / 2, cy = w => (w.y0 + w.y1) / 2;
const hgt = w => Math.max(1, w.y1 - w.y0);

/** words → text lines (top to bottom), each sorted left to right */
export function textLines(words) {
  const sorted = [...words].sort((a, b) => cy(a) - cy(b));
  const lines = [];
  for (const w of sorted) {
    // same line: the vertical overlap is at least half the smaller height
    const line = lines.find(l => Math.min(l.y1, w.y1) - Math.max(l.y0, w.y0) >= 0.5 * Math.min(hgt(l), hgt(w)));
    if (line) { line.words.push(w); line.y0 = Math.min(line.y0, w.y0); line.y1 = Math.max(line.y1, w.y1); }
    else lines.push({ y0: w.y0, y1: w.y1, words: [w] });
  }
  for (const l of lines) l.words.sort((a, b) => a.x0 - b.x0);
  return lines.sort((a, b) => a.y0 - b.y0);
}

/**
 * a line's words → cells. A gap is a cell break when it is wider than about one letter AND clearly wider than
 * this line's usual gap (or plainly huge): justified text stretches every space, so its gaps are all alike.
 */
export function lineCells(line) {
  const ws = line.words;
  const gaps = ws.slice(1).map((w, i) => w.x0 - ws[i].x1).sort((a, b) => a - b);
  const med = gaps.length ? gaps[(gaps.length - 1) >> 1] : 0; // lower median: a 2-gap line keeps its smaller gap as "usual"
  const cells = [];
  for (const w of ws) {
    const last = cells[cells.length - 1];
    const gap = last ? w.x0 - last.x1 : Infinity;
    const h = last ? Math.min(hgt(w), hgt(last)) : hgt(w);
    const isBreak = !last || (gap > Math.max(0.8 * h, 3) && (gap > 2 * med || gap > 3 * h));
    if (!isBreak) {
      last.s += (gap > 0.15 * hgt(w) ? ' ' : '') + w.s;
      last.x1 = Math.max(last.x1, w.x1);
    } else cells.push({ s: w.s, x0: w.x0, x1: w.x1, y0: w.y0, y1: w.y1 });
  }
  return cells;
}

/** text of the words in one cell: lines top to bottom, joined by a line break */
function cellText(words) {
  return textLines(words).map(l => lineCells(l).map(c => c.s).join(' ')).join('\n').trim();
}

/** drop rows and columns with nothing in them */
function tidy(rows) {
  const width = rows.reduce((m, r) => Math.max(m, r.length), 0);
  const keepCol = Array.from({ length: width }, (_, c) => rows.some(r => (r[c] ?? '') !== ''));
  return rows.map(r => Array.from({ length: width }, (_, c) => r[c] ?? '').filter((_, c) => keepCol[c])).filter(r => r.some(v => v !== ''));
}

/** column bands of an unruled block of lines: from the commonest cell count, as [x0, x1] pairs */
function bandsOf(lineCellsList) {
  const counts = new Map();
  for (const cells of lineCellsList) counts.set(cells.length, (counts.get(cells.length) || 0) + 1);
  const best = [...counts.entries()].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0][0];
  const model = lineCellsList.filter(c => c.length === best);
  const bands = [];
  for (let i = 0; i < best; i++) bands.push([Math.min(...model.map(c => c[i].x0)), Math.max(...model.map(c => c[i].x1))]);
  return bands;
}
const nearestBand = (bands, x) => {
  let best = 0, d = Infinity;
  bands.forEach(([a, b], i) => { const dd = x < a ? a - x : x > b ? x - b : 0; if (dd < d) { d = dd; best = i; } });
  return best;
};

/** rows of an unruled block: each line's cells go to the band their centre is nearest */
function blockRows(lines) {
  const cl = lines.map(lineCells);
  const bands = bandsOf(cl);
  // real columns line up: their bands are apart. Stretched (justified) prose makes bands that overlap.
  for (let i = 0; i + 1 < bands.length; i++) if (bands[i][1] >= bands[i + 1][0]) return null;
  return cl.map(cells => {
    const row = Array(bands.length).fill('');
    for (const c of cells) { const i = nearestBand(bands, (c.x0 + c.x1) / 2); row[i] = row[i] ? `${row[i]} ${c.s}` : c.s; }
    return row;
  });
}

/** ruled tables: groups of crossing rules with at least 2 row edges */
function ruledTables(words, rules) {
  const { h, v } = rules;
  const all = [...h.map(l => ({ h: l })), ...v.map(l => ({ v: l }))];
  const parent = all.map((_, i) => i);
  const find = i => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  for (let i = 0; i < h.length; i++) {
    for (let j = 0; j < v.length; j++) {
      const a = h[i], b = v[j];
      if (b.x >= a.x0 - REACH && b.x <= a.x1 + REACH && a.y >= b.y0 - REACH && a.y <= b.y1 + REACH) parent[find(i)] = find(h.length + j);
    }
  }
  // a rules-only table: horizontal rules that cross no vertical rule join the NEXT rule below of the same width,
  // but only when the text between them is table-like (most lines split into cells) or there is none (a double
  // rule). Two tables on one page, or a page framed by two rules, stay apart.
  const crossed = h.map((_, i) => find(i) !== i || all.some((_, k) => k !== i && find(k) === find(i)));
  const free = h.map((l, i) => ({ l, i })).filter(({ i }) => !crossed[i]).sort((p, q) => p.l.y - q.l.y);
  for (let k = 0; k + 1 < free.length; k++) {
    const a = free[k], b = free.slice(k + 1).find(o => Math.abs(o.l.x0 - a.l.x0) <= 4 * TOL && Math.abs(o.l.x1 - a.l.x1) <= 4 * TOL);
    if (!b) continue;
    const between = textLines(words.filter(w => cy(w) > a.l.y && cy(w) < b.l.y && cx(w) > a.l.x0 - TOL && cx(w) < a.l.x1 + TOL));
    // anything else lying between the two rules (another rule) means they are not neighbours
    const other = h.some(o => o !== a.l && o !== b.l && o.y > a.l.y && o.y < b.l.y && o.x1 > a.l.x0 && o.x0 < a.l.x1); // any rule, grid rules too
    const tabular = between.length === 0 ? b.l.y - a.l.y < 6 : between.filter(l => lineCells(l).length >= 2).length >= 0.5 * between.length;
    if (!other && tabular) parent[find(a.i)] = find(b.i);
  }
  const groups = new Map();
  all.forEach((l, i) => { const g = find(i); if (!groups.has(g)) groups.set(g, { h: [], v: [] }); l.h ? groups.get(g).h.push(l.h) : groups.get(g).v.push(l.v); });
  const tables = [];
  for (const g of groups.values()) {
    const ys = clusterValues(g.h.map(l => l.y));
    if (ys.length < 2) continue;
    const x0 = Math.min(...g.h.map(l => l.x0), ...g.v.map(l => l.x)), x1 = Math.max(...g.h.map(l => l.x1), ...g.v.map(l => l.x));
    if (x1 - x0 < 20) continue;
    const inside = words.filter(w => cx(w) > x0 - TOL && cx(w) < x1 + TOL && cy(w) > ys[0] && cy(w) < ys[ys.length - 1]);
    let xs = clusterValues(g.v.map(l => l.x));
    let rows;
    if (xs.length >= 2) {
      // grid. Missing outer edges (open sides) are the rules' ends.
      if (xs[0] - x0 > 3 * TOL) xs.unshift(x0);
      if (x1 - xs[xs.length - 1] > 3 * TOL) xs.push(x1);
      rows = [];
      for (let r = 0; r + 1 < ys.length; r++) {
        const row = [];
        for (let c = 0; c + 1 < xs.length; c++) {
          row.push(cellText(inside.filter(w => cy(w) > ys[r] && cy(w) < ys[r + 1] && cx(w) > xs[c] && cx(w) < xs[c + 1])));
        }
        rows.push(row);
      }
    } else {
      // horizontal rules only: each band between rules is a row; columns from the word gaps of all its lines
      if (!inside.length) continue;
      const bandLines = [];
      for (let r = 0; r + 1 < ys.length; r++) {
        const ls = textLines(inside.filter(w => cy(w) > ys[r] && cy(w) < ys[r + 1]));
        bandLines.push(ls);
      }
      const flat = bandLines.flat();
      // most lines must split into cells: rules that only frame a page of prose are not a table
      if (flat.filter(l => lineCells(l).length >= 2).length < Math.max(2, 0.5 * flat.length)) continue;
      const bands = bandsOf(flat.map(lineCells));
      const toRow = ls => {
        const row = Array(bands.length).fill('');
        for (const l of ls) {
          for (const c of lineCells(l)) {
            const i = nearestBand(bands, (c.x0 + c.x1) / 2);
            row[i] = row[i] ? `${row[i]}\n${c.s}` : c.s;
          }
        }
        return row;
      };
      // a band whose every line has 2+ cells holds one row per line (a booktabs body);
      // otherwise its lines are one row with wrapped cells
      rows = bandLines.flatMap(ls => (ls.length > 1 && ls.every(l => lineCells(l).length >= 2) ? ls.map(l => toRow([l])) : [toRow(ls)]));
    }
    rows = tidy(rows);
    if (rows.length >= 2 && rows[0].length >= 2) tables.push({ x0, y0: ys[0], x1, y1: ys[ys.length - 1], rows, ruled: true });
  }
  return tables;
}

/** unruled tables: runs of lines that each have 2+ cells, close together, outside any ruled table */
function looseTables(words, taken) {
  const free = words.filter(w => !taken.some(t => cx(w) > t.x0 - TOL && cx(w) < t.x1 + TOL && cy(w) > t.y0 - TOL && cy(w) < t.y1 + TOL));
  const lines = textLines(free);
  const tables = [];
  let run = [];
  const flush = () => {
    // without lines, two rows are too little to tell a table from two lines of text
    const block = run.length >= 3 ? blockRows(run) : null;
    if (block) {
      const rows = tidy(block);
      // and are mostly filled in (stretched prose leaves many holes)
      const cellsN = rows.length * rows[0].length, filled = rows.flat().filter(v => v !== '').length;
      if (rows.length >= 3 && rows[0].length >= 2 && filled >= 0.6 * cellsN) {
        tables.push({
          x0: Math.min(...run.flatMap(l => l.words.map(w => w.x0))), x1: Math.max(...run.flatMap(l => l.words.map(w => w.x1))),
          y0: run[0].y0, y1: run[run.length - 1].y1, rows, ruled: false,
        });
      }
    }
    run = [];
  };
  for (const l of lines) {
    const multi = lineCells(l).length >= 2;
    const prev = run[run.length - 1];
    const close = !prev || l.y0 - prev.y1 < 1.6 * Math.max(hgt(prev), hgt(l));
    if (multi && close) run.push(l);
    else { flush(); if (multi) run.push(l); }
  }
  flush();
  return tables;
}

/** all tables on one page, top to bottom */
export function findTables(words, segs = []) {
  const clean = words.filter(w => w.s && w.s.trim() && w.x1 > w.x0 && w.y1 > w.y0);
  const ruled = ruledTables(clean, rulesFrom(segs));
  const loose = looseTables(clean, ruled);
  return [...ruled, ...loose].sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0);
}

/** one text item of a PDF → words, each placed in proportion to its share of the item's characters */
export function splitItem(s, x0, y0, x1, y1) {
  const chars = [...s], n = chars.length || 1, per = (x1 - x0) / n;
  const out = [];
  let i = 0;
  for (const part of s.split(/(\s+)/)) {
    const len = [...part].length;
    if (part.trim()) out.push({ s: part, x0: x0 + i * per, x1: x0 + (i + len) * per, y0, y1 });
    i += len;
  }
  return out;
}
