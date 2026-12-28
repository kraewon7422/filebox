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
const RUN_MS = 180_000; // one page never takes this long; a worker that died without answering is given up
let loadFailures = 0; // a worker whose load failed cannot be freed (tesseract.js gives no handle): stop retrying

async function getWorkers() {
  if (!workersP && loadFailures >= 2) throw new Error('글자 인식 엔진을 불러오지 못했어요. 페이지를 새로 고친 뒤 다시 해 보세요.');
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
  })().catch(e => { workersP = null; loadFailures++; throw new Error(`글자 인식 엔진을 불러오지 못했어요: ${e?.message || e}`); });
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
const boxesOf = l => (l.words?.length ? l.words.map(w => w.box) : [l.box]);
/** do two lines share ink? judged on word boxes, which stay tight when a photo is tilted (line boxes do not) */
const touch = (a, b) => boxesOf(a).some(x => boxesOf(b).some(y => overlap(x, y) > 0.3 * Math.min(area(x), area(y))));
/**
 * share of the area of `ys`'s words that the lines of `xs` cover, 0..1. In 2D, so rows are not mixed up; against
 * line boxes, because two readings rarely put their word boxes (or the gaps between words) in the same places.
 */
const covers = (xs, ys) => {
  const xb = xs.map(l => l.box);
  let hit = 0, total = 0;
  for (const y of ys.flatMap(boxesOf)) {
    const a = area(y);
    total += a;
    hit += Math.min(a, xb.reduce((s, x) => s + overlap(x, y), 0));
  }
  return total ? hit / total : 1;
};
/** the worst-covered line of `ys` (each line must be mostly covered, not just the cluster on average) */
const coversEach = (xs, ys) => Math.min(...ys.map(y => covers(xs, [y])));
const meanConf = ls => { let n = 0, s = 0; for (const l of ls) { const w = Math.max(1, l.text.length); s += l.conf * w; n += w; } return n ? s / n : -1; };

/**
 * Line-level fusion (exported for tests). Lines of the two readings that share ink form clusters (connected
 * groups, so one wide line against two narrow ones is decided once: nothing is doubled). A cluster takes the surer
 * side only if each side covers at least 60% of every line of the other (a misread's noisy word boxes run a little
 * wide, so not 100%); otherwise the side that covers more of the other is kept, so a fragment (or one row of two)
 * never replaces a whole line. Korean lines that win keep their own places (columns
 * stay in order); a cluster won by the mixed reading takes the place of its first Korean line. A line only the
 * mixed reading has goes right after its nearest left neighbour in the same row, else into its column by height.
 */
export function fuseLines(ko, mix) {
  const all = [...ko.map((l, i) => ({ l, side: 'ko', i })), ...mix.map(l => ({ l, side: 'mix' }))];
  const parent = all.map((_, i) => i);
  const find = i => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  for (let i = 0; i < ko.length; i++) for (let j = 0; j < mix.length; j++) {
    if (touch(ko[i], mix[j])) parent[find(i)] = find(ko.length + j);
  }
  const groups = new Map();
  all.forEach((x, n) => {
    const r = find(n);
    if (!groups.has(r)) groups.set(r, { ko: [], mix: [] });
    groups.get(r)[x.side].push(x);
  });
  const placed = []; // [key, sub, line]
  const mixOnly = [];
  for (const g of groups.values()) {
    if (!g.ko.length) { mixOnly.push(...g.mix.map(x => ({ ...x.l, from: 'mix' }))); continue; }
    let side = 'ko';
    if (g.mix.length) {
      const K = g.ko.map(x => x.l), M = g.mix.map(x => x.l);
      const mCov = coversEach(M, K), kCov = coversEach(K, M);
      if (mCov >= 0.6 && kCov >= 0.6) side = meanConf(M) > meanConf(K) ? 'mix' : 'ko';
      else side = mCov > kCov ? 'mix' : 'ko';
    }
    if (side === 'ko') for (const x of g.ko) placed.push([x.i, 0, { ...x.l, from: 'ko' }]);
    else {
      const key = Math.min(...g.ko.map(x => x.i));
      [...g.mix].map(x => x.l).sort((p, q) => p.box.y0 - q.box.y0 || p.box.x0 - q.box.x0)
        .forEach((l, k) => placed.push([key, k, { ...l, from: 'mix' }]));
    }
  }
  const out = placed.sort((p, q) => p[0] - q[0] || p[1] - q[1]).map(p => p[2]);
  mixOnly.sort((p, q) => p.box.y0 - q.box.y0 || p.box.x0 - q.box.x0);
  for (const b of mixOnly) {
    let at = -1, best = Infinity;
    out.forEach((l, i) => { // nearest line to the left in the same row
      const gap = b.box.x0 - l.box.x1;
      if (vOverlap(l.box, b.box) && gap > -0.5 * (b.box.y1 - b.box.y0) && gap < best) { best = gap; at = i; }
    });
    if (at < 0) {
      let right = -1, rb = Infinity; // else just before the nearest line to its right in the same row
      out.forEach((l, i) => { if (vOverlap(l.box, b.box) && l.box.x0 >= b.box.x0 && l.box.x0 - b.box.x0 < rb) { rb = l.box.x0 - b.box.x0; right = i; } });
      if (right >= 0) at = right - 1;
      else { // else after the last line above it in its column, else after the last line above it at all
        for (let i = 0; i < out.length; i++) {
          const l = out[i], col = Math.min(l.box.x1, b.box.x1) - Math.max(l.box.x0, b.box.x0) > 0;
          if (col && l.box.y0 <= b.box.y0) at = i;
        }
        if (at < 0) for (let i = 0; i < out.length; i++) if (out[i].box.y0 <= b.box.y0) at = i;
      }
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
    // a cancel or a dead worker must not hold the queue: race the run, and on either drop the engines
    let timer, onAbort;
    const gaveUp = new Promise((_, rej) => {
      if (signal?.aborted) return rej(new DOMException('cancelled', 'AbortError'));
      timer = setTimeout(() => rej(new Error('글자 인식이 멈췄어요. 다시 해 보세요.')), RUN_MS);
      onAbort = () => rej(new DOMException('cancelled', 'AbortError'));
      signal?.addEventListener('abort', onAbort, { once: true });
    });
    let a, b;
    try {
      [a, b] = await Promise.race([Promise.all([ko.recognize(src, {}, { blocks: true }), mix.recognize(src, {}, { blocks: true })]), gaveUp]);
    } catch (e) {
      if (workersP) { const p = workersP; workersP = null; p.then(w => { w.ko.terminate().catch(() => {}); w.mix.terminate().catch(() => {}); }, () => {}); }
      throw e instanceof Error || e instanceof DOMException ? e : new Error(String(e)); // tesseract rejects with a plain string
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
    const raw = { ko: linesOf(a.data), mix: linesOf(b.data) };
    const lines = fuseLines(raw.ko, raw.mix);
    return { text: lines.map(l => l.text).join('\n'), words: lines.flatMap(l => l.words), lines, raw };
  } finally {
    progressFn = null;
  }
}
