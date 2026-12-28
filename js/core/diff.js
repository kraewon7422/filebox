// v7: text difference (Myers' O(ND) algorithm) for the document compare tool. No DOM, runs anywhere.

/**
 * Shortest edit script between arrays a and b (compared with ===).
 * Returns runs: [{ op: '=' | '-' | '+', items: [...] }] in order ('-' before '+' where both occur).
 * maxD bounds the work: past it, the remaining middle is reported as one delete + one insert
 * (still a correct, just not minimal, difference).
 */
export function diffArrays(a, b, { maxD = 4000 } = {}) {
  // trim common head and tail: most documents differ in a few places
  let s = 0;
  while (s < a.length && s < b.length && a[s] === b[s]) s++;
  let ea = a.length, eb = b.length;
  while (ea > s && eb > s && a[ea - 1] === b[eb - 1]) { ea--; eb--; }
  const runs = [];
  const push = (op, items) => {
    if (!items.length) return;
    const last = runs.at(-1);
    if (last && last.op === op) last.items.push(...items); else runs.push({ op, items: [...items] });
  };
  push('=', a.slice(0, s));
  for (const [op, items] of middle(a.slice(s, ea), b.slice(s, eb), maxD)) push(op, items);
  push('=', a.slice(ea));
  // every changed block between kept parts becomes one '-' run then one '+' run
  const out = [];
  for (let i = 0; i < runs.length;) {
    if (runs[i].op === '=') { out.push(runs[i++]); continue; }
    const del = [], add = [];
    while (i < runs.length && runs[i].op !== '=') { (runs[i].op === '-' ? del : add).push(...runs[i].items); i++; }
    if (del.length) out.push({ op: '-', items: del });
    if (add.length) out.push({ op: '+', items: add });
  }
  return out;
}

function middle(a, b, maxD) {
  const n = a.length, m = b.length;
  if (!n) return [['+', b]];
  if (!m) return [['-', a]];
  const max = Math.min(n + m, maxD);
  const off = max + 1;
  const v = new Int32Array(2 * max + 3);
  const trace = [];
  let found = -1;
  for (let d = 0; d <= max && found < 0; d++) {
    trace.push(v.slice(off - d - 1, off + d + 2)); // only the band this round can read
    for (let k = -d; k <= d; k += 2) {
      let x = (k === -d || (k !== d && v[off + k - 1] < v[off + k + 1])) ? v[off + k + 1] : v[off + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) { x++; y++; }
      v[off + k] = x;
      if (x >= n && y >= m) { found = d; break; }
    }
  }
  if (found < 0) return [['-', a], ['+', b]]; // too different: say so plainly
  // walk back through the saved bands
  const ops = [];
  let x = n, y = m;
  for (let d = found; d > 0; d--) {
    const band = trace[d]; // v as it was before round d, indices k = -d-1 … d+1
    const at = k => band[k + d + 1];
    const k = x - y;
    const down = k === -d || (k !== d && at(k - 1) < at(k + 1));
    const pk = down ? k + 1 : k - 1;
    const px = at(pk), py = px - pk;
    while (x > px && y > py) { ops.push(['=', a[x - 1]]); x--; y--; }
    if (down) { ops.push(['+', b[y - 1]]); y--; } else { ops.push(['-', a[x - 1]]); x--; }
  }
  while (x > 0 && y > 0) { ops.push(['=', a[x - 1]]); x--; y--; }
  ops.reverse();
  const out = [];
  for (const [op, item] of ops) {
    const last = out.at(-1);
    if (last && last[0] === op) last[1].push(item); else out.push([op, [item]]);
  }
  return out;
}

/** Normalise a line for comparing: unify line ends, NFC, and optionally squash spaces. */
export const normLine = (s, { ignoreSpace = false } = {}) => {
  s = s.normalize('NFC').replace(/\r$/, '');
  return ignoreSpace ? s.replace(/\s+/g, ' ').trim() : s;
};

/**
 * Compare two texts line by line, then character by character inside changed lines that pair up.
 * Returns { rows, stats } where rows are:
 *   { type: 'same', a, b, an, bn }                  an/bn = 1-based line numbers
 *   { type: 'del', a, an } | { type: 'add', b, bn }
 *   { type: 'change', a, b, an, bn, parts: [{ op, text }] }   parts: '=' kept, '-' removed, '+' added
 * stats: { same, added, removed, changed }
 */
export function diffText(textA, textB, { ignoreSpace = false, maxLines = 50000, maxPairs = 3000 } = {}) {
  // one form for both sides: NFC (Mac file names, some HWP text are NFD) and no CR from Windows line ends
  const lines = s => { const l = s.normalize('NFC').replace(/\r\n?/g, '\n').split('\n'); if (l.at(-1) === '') l.pop(); return l; };
  const fullA = lines(textA), fullB = lines(textB);
  const la = fullA.slice(0, maxLines), lb = fullB.slice(0, maxLines);
  let pairBudget = maxPairs; // character comparisons are the slow part: a hard cap keeps huge rewrites quick
  // compare by id, so the inner loop compares numbers
  const ids = new Map();
  const id = s => { const k = normLine(s, { ignoreSpace }); let v = ids.get(k); if (v === undefined) { v = ids.size; ids.set(k, v); } return v; };
  const ia = la.map(id), ib = lb.map(id);
  const runs = diffArrays(ia, ib);
  const rows = [];
  const stats = { same: 0, added: 0, removed: 0, changed: 0 };
  let an = 0, bn = 0;
  for (let r = 0; r < runs.length; r++) {
    const run = runs[r];
    if (run.op === '=') {
      for (let i = 0; i < run.items.length; i++) { rows.push({ type: 'same', a: la[an], b: lb[bn], an: an + 1, bn: bn + 1 }); an++; bn++; stats.same++; }
      continue;
    }
    if (run.op === '-' && runs[r + 1]?.op === '+') {
      // a replaced block: pair each removed line with the next added line that looks like it (in order,
      // looking a few lines ahead, so a line inserted above an edit does not hide the edit)
      const nd = run.items.length, na = runs[r + 1].items.length;
      let j = 0;
      const addRow = k => { rows.push({ type: 'add', b: lb[bn + k], bn: bn + k + 1 }); stats.added++; };
      for (let i = 0; i < nd; i++) {
        const A = la[an + i];
        let hit = -1;
        for (let k = j; k < Math.min(na, j + 6) && pairBudget > 0; k++) { pairBudget--; if (similar(A, lb[bn + k])) { hit = k; break; } }
        if (hit < 0) { rows.push({ type: 'del', a: A, an: an + i + 1 }); stats.removed++; continue; }
        while (j < hit) addRow(j++);
        const B = lb[bn + hit];
        rows.push({ type: 'change', a: A, b: B, an: an + i + 1, bn: bn + hit + 1, parts: charDiff(A, B) });
        stats.changed++;
        j = hit + 1;
      }
      while (j < na) addRow(j++);
      an += nd; bn += na; r++;
      continue;
    }
    for (let i = 0; i < run.items.length; i++) {
      if (run.op === '-') { rows.push({ type: 'del', a: la[an], an: an + 1 }); an++; stats.removed++; }
      else { rows.push({ type: 'add', b: lb[bn], bn: bn + 1 }); bn++; stats.added++; }
    }
  }
  return { rows, stats, truncated: fullA.length > maxLines || fullB.length > maxLines, pairCapped: pairBudget <= 0 };
}

/** Two lines are "the same line, edited" when at least 40 % of their characters survive. */
function similar(a, b) {
  if (!a.trim() || !b.trim()) return false;
  if (a.length > 3000 || b.length > 3000) return false;
  const runs = diffArrays([...a], [...b], { maxD: 600 });
  const kept = runs.filter(r => r.op === '=').reduce((s, r) => s + r.items.length, 0);
  return kept / Math.max([...a].length, [...b].length) >= 0.4;
}

/** Character difference of two lines, merged into readable parts (tiny kept bits between changes are absorbed). */
export function charDiff(a, b) {
  const runs = diffArrays([...a], [...b], { maxD: 600 });
  const parts = runs.map(r => ({ op: r.op, text: r.items.join('') }));
  // a single kept character between two changes reads as noise: fold it into the change
  for (let i = 1; i + 1 < parts.length; i++) {
    const p = parts[i];
    if (p.op === '=' && [...p.text].length === 1 && parts[i - 1].op !== '=' && parts[i + 1].op !== '=') {
      parts.splice(i, 1, { op: '-', text: p.text }, { op: '+', text: p.text });
    }
  }
  const out = [];
  // regroup: all '-' then all '+' between kept parts
  let dels = '', adds = '';
  const flush = () => { if (dels) out.push({ op: '-', text: dels }); if (adds) out.push({ op: '+', text: adds }); dels = adds = ''; };
  for (const p of parts) {
    if (p.op === '=') { flush(); out.push(p); } else if (p.op === '-') dels += p.text; else adds += p.text;
  }
  flush();
  return out;
}

/** A plain-text report (like "diff -u" but with line numbers and both sides), for saving. */
export function diffReport(result, nameA, nameB, { context = 2 } = {}) {
  const { rows, stats } = result;
  const lines = [`--- ${nameA}`, `+++ ${nameB}`, `# same ${stats.same}, changed ${stats.changed}, removed ${stats.removed}, added ${stats.added}`];
  if (result.truncated) lines.push('# only the first 50,000 lines of each document were compared');
  lines.push('');
  const keep = new Set();
  rows.forEach((r, i) => { if (r.type !== 'same') for (let j = i - context; j <= i + context; j++) keep.add(j); });
  let gap = false;
  rows.forEach((r, i) => {
    if (!keep.has(i)) { if (!gap) lines.push('…'); gap = true; return; }
    gap = false;
    if (r.type === 'same') lines.push(`  ${r.an}:${r.bn}  ${r.a}`);
    else if (r.type === 'del') lines.push(`- ${r.an}     ${r.a}`);
    else if (r.type === 'add') lines.push(`+    ${r.bn}  ${r.b}`);
    else { lines.push(`- ${r.an}     ${r.a}`); lines.push(`+    ${r.bn}  ${r.b}`); }
  });
  return lines.join('\n') + '\n';
}
