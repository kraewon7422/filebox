// Korean text recognition (tesseract.js, LSTM). Everything is loaded from vendor/: no network.
//
// v9.4: two readers, one answer. The Korean-only model reads Hangul best (it never turns 실습을 into "MES") but
// cannot read English; the Korean + English model reads English and mixed lines but slips on some Hangul. Both read
// the page at the same time (two workers), their lines are matched by position, and each line keeps the reading
// the engine is surer of. On the benchmark pages this halves the character error rate (1.65% → 0.88%; Korean
// pages ~1% → 0.1–0.35%) for about 20% more time.
//
// Redaction must not trust one reading: recognize() also returns both raw readings (`raw.ko`, `raw.mix`), and the
// 개인정보 tools search all of them; the fused lines are what the OCR tool writes out.
//
// The workers are kept while the page is open (the language data is read once) and freed after 90 s unused.
// Runs are taken one at a time (both workers serve each run).

const V = new URL('../../vendor/tesseract/', import.meta.url);
let workersP = null;
let progressFn = null;
let idleTimer = null;
let active = 0;
let queue = Promise.resolve();
const IDLE_MS = 90_000; // free the engines (~200 MB) when they have not been used for a while
const LOAD_MS = 60_000; // tesseract.js swallows some load errors; never wait for ever

async function getWorkers() {
  workersP ||= (async () => {
    const { default: T } = await import(new URL('tesseract.esm.min.js', V).href);
    const make = (langs, report) => {
      let fail;
      const failed = new Promise((_, rej) => { fail = rej; });
      const timer = setTimeout(() => fail(new Error('시간 초과')), LOAD_MS);
      const w = T.createWorker(langs, 1 /* LSTM only */, {
        workerPath: new URL('worker.min.js', V).href,
        corePath: new URL('core/', V).href,
        langPath: new URL('lang/', V).href,
        gzip: true,
        workerBlobURL: false,
        cacheMethod: 'none', // the file is local already; skip IndexedDB copies
        logger: report ? m => { if (progressFn && m.status === 'recognizing text') progressFn(m.progress); } : () => {},
        errorHandler: e => fail(e instanceof Error ? e : new Error(String(e))), // a language file that did not load
      });
      // a worker that loads after its partner failed (or after the timeout) is shut down, not leaked
      return Promise.race([w, failed]).finally(() => clearTimeout(timer)).catch(e => { w.then(x => x.terminate(), () => {}); throw e; });
    };
    const rs = await Promise.allSettled([make(['kor'], false), make(['kor', 'eng'], true)]);
    const bad = rs.find(r => r.status === 'rejected');
    if (bad) {
      for (const r of rs) if (r.status === 'fulfilled') r.value.terminate().catch(() => {});
      throw bad.reason;
    }
    return { ko: rs[0].value, mix: rs[1].value };
  })().catch(e => { workersP = null; throw new Error(`글자 인식 엔진을 불러오지 못했어요: ${e?.message || e}`); });
  return workersP;
}

/** Stop the workers (frees ~200 MB). Waits for a run in progress; the next call starts new ones. */
export function stopOcr() {
  return queue.then(async () => {
    if (active > 0) return; // a new run was queued meanwhile: keep the engines
    const p = workersP;
    workersP = null;
    const w = await p?.catch(() => null);
    await Promise.all([w?.ko?.terminate(), w?.mix?.terminate()]);
  });
}

/**
 * Recognise a canvas (or ImageData/Blob). Returns { text, words: [{text, conf, box:{x0,y0,x1,y1}}], lines,
 * raw: { ko, mix } } in the image's pixel coordinates. `lines` is the fused reading; `raw` holds both readings.
 */
export function recognize(image, { onProgress, signal } = {}) {
  clearTimeout(idleTimer);
  active++;
  const job = queue.then(() => run(image, onProgress, signal));
  queue = job.catch(() => {});
  return job.finally(() => { if (--active === 0) idleTimer = setTimeout(stopOcr, IDLE_MS); });
}

const linesOf = data => {
  const out = [];
  for (const b of data.blocks || []) for (const p of b.paragraphs || []) for (const l of p.lines || []) {
    const words = (l.words || []).map(x => ({ text: x.text, conf: x.confidence, box: x.bbox }));
    out.push({ text: l.text.replace(/\n$/, ''), box: l.bbox, conf: l.confidence, words });
  }
  return out;
};
const overlap = (a, b) => Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0)) * Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0));
const area = a => Math.max(1, (a.x1 - a.x0) * (a.y1 - a.y0));
const vOverlap = (a, b) => Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0) > 0.5 * Math.min(a.y1 - a.y0, b.y1 - b.y0);
/** total horizontal length covered by the boxes (overlaps counted once) */
const spanOf = boxes => {
  const iv = boxes.map(b => [b.x0, b.x1]).sort((p, q) => p[0] - q[0]);
  let total = 0, cur = null;
  for (const [a, b] of iv) { if (!cur || a > cur[1]) { if (cur) total += cur[1] - cur[0]; cur = [a, b]; } else cur[1] = Math.max(cur[1], b); }
  return cur ? total + cur[1] - cur[0] : 0;
};
/** how much of `ys`'s horizontal extent the boxes `xs` cover, 0..1 */
const covers = (xs, ys) => {
  const target = spanOf(ys);
  if (!target) return 1;
  let hit = 0;
  for (const y of ys) for (const x of xs) hit += Math.max(0, Math.min(x.x1, y.x1) - Math.max(x.x0, y.x0));
  return Math.min(1, hit / target);
};
const meanConf = ls => { let n = 0, s = 0; for (const l of ls) { const w = Math.max(1, l.text.length); s += l.conf * w; n += w; } return n ? s / n : -1; };

/**
 * Line-level fusion (exported for tests). Lines of the two readings that overlap form clusters (connected
 * groups, so one wide line against two narrow ones is decided once: nothing is doubled). A cluster takes the surer
 * side only if that side covers at least 85% of the other side's width; otherwise the wider reading is kept, so a
 * fragment can never replace a whole line. Reading order follows the Korean reading; a cluster only the mixed
 * reading has goes into its row (same height), else by height.
 */
export function fuseLines(ko, mix) {
  const all = [...ko.map(l => ({ l, side: 'ko' })), ...mix.map(l => ({ l, side: 'mix' }))];
  const parent = all.map((_, i) => i);
  const find = i => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  for (let i = 0; i < ko.length; i++) for (let j = 0; j < mix.length; j++) {
    const a = ko[i].box, b = mix[j].box;
    if (overlap(a, b) > 0.3 * Math.min(area(a), area(b))) parent[find(i)] = find(ko.length + j);
  }
  const groups = new Map();
  all.forEach((x, i) => { const r = find(i); if (!groups.has(r)) groups.set(r, { ko: [], mix: [], first: Infinity }); const g = groups.get(r); g[x.side].push(x.l); if (x.side === 'ko') g.first = Math.min(g.first, i); });
  const pick = g => {
    if (!g.ko.length) return g.mix.map(l => ({ ...l, from: 'mix' }));
    if (!g.mix.length) return g.ko.map(l => ({ ...l, from: 'ko' }));
    const kb = g.ko.map(l => l.box), mb = g.mix.map(l => l.box);
    // covered = the other side's words (not its line box: the blank gap between words is not content)
    const words = ls => ls.flatMap(l => l.words?.length ? l.words.map(w => w.box) : [l.box]);
    const kc = meanConf(g.ko), mc = meanConf(g.mix);
    const mixOk = covers(mb, words(g.ko)) >= 0.85, koOk = covers(kb, words(g.mix)) >= 0.85;
    let side;
    if (mixOk && koOk) side = mc > kc ? 'mix' : 'ko';
    else if (mixOk) side = 'mix';
    else if (koOk) side = 'ko';
    else side = spanOf(mb) > spanOf(kb) ? 'mix' : 'ko';
    const ls = side === 'mix' ? [...g.mix].sort((p, q) => p.box.y0 - q.box.y0 || p.box.x0 - q.box.x0) : g.ko;
    return ls.map(l => ({ ...l, from: side }));
  };
  const withKo = [...groups.values()].filter(g => g.ko.length).sort((p, q) => p.first - q.first);
  const out = withKo.flatMap(pick);
  const mixOnly = [...groups.values()].filter(g => !g.ko.length).flatMap(pick).sort((p, q) => p.box.y0 - q.box.y0 || p.box.x0 - q.box.x0);
  for (const b of mixOnly) {
    let at = -1;
    for (let i = out.length - 1; i >= 0; i--) if (vOverlap(out[i].box, b.box)) { at = i; break; } // same row
    if (at < 0) { // else after the last line above it in the same column, else after the last line above it at all
      for (let i = 0; i < out.length; i++) {
        const l = out[i], col = Math.min(l.box.x1, b.box.x1) - Math.max(l.box.x0, b.box.x0) > 0;
        if (col && l.box.y0 <= b.box.y0) at = i;
      }
      if (at < 0) for (let i = 0; i < out.length; i++) if (out[i].box.y0 <= b.box.y0) at = i;
    }
    out.splice(at + 1, 0, b);
  }
  return out;
}

async function run(image, onProgress, signal) {
  if (signal?.aborted) throw new DOMException('cancelled', 'AbortError');
  const { ko, mix } = await getWorkers();
  if (signal?.aborted) throw new DOMException('cancelled', 'AbortError');
  progressFn = onProgress || null;
  try {
    // both workers read the same picture: encode a canvas once instead of once per worker
    const src = typeof HTMLCanvasElement !== 'undefined' && image instanceof HTMLCanvasElement
      ? await new Promise(r => image.toBlob(r, 'image/png')) : image;
    const [a, b] = await Promise.all([ko.recognize(src, {}, { blocks: true }), mix.recognize(src, {}, { blocks: true })]);
    if (signal?.aborted) throw new DOMException('cancelled', 'AbortError');
    const raw = { ko: linesOf(a.data), mix: linesOf(b.data) };
    const lines = fuseLines(raw.ko, raw.mix);
    return { text: lines.map(l => l.text).join('\n'), words: lines.flatMap(l => l.words), lines, raw };
  } finally {
    progressFn = null;
  }
}
