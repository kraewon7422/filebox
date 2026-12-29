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

import { toGray, removeRules, blankRow, unevenLight } from '../core/ocrprep.js';
import { register, claim } from './engines.js';

const V = new URL('../../vendor/tesseract/', import.meta.url);
/** v15 switches (bench and tests compare with and without) */
// split: the slower reading in two halves on two workers. Off: on a grainy page the lower half read alone came out
// as pages of fake text, and its speed gain could not be measured fairly yet (laptop on battery). true to try.
// engine: 'tesseract' (fast, small download) or 'paddle' (v15: PaddleOCR PP-OCRv5, more accurate, 18 MB once)
export const ocrOptions = { prep: true, split: false, langPath: null, engine: 'tesseract', paddle: {} }; // langPath: other language data (bench)
/** a second Korean+English reader for the lower half of a page: on machines with cores and memory to spare */
const wantSplit = () => ocrOptions.split && ((globalThis.navigator?.hardwareConcurrency || 2) >= 6 && (globalThis.navigator?.deviceMemory ?? 8) >= 4);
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
        langPath: ocrOptions.langPath || new URL('lang/', V).href,
        gzip: true,
        workerBlobURL: false,
        cacheMethod: 'none', // the file is local already; skip IndexedDB copies
        logger: report ? m => { if (progressFn && m.status === 'recognizing text') progressFn(m.progress); } : () => {},
        errorHandler: e => fail(e instanceof Error ? e : new Error(String(e))), // a language file that did not load
      });
      // a worker that loads after its partner failed (or after the timeout) is shut down, not leaked
      return Promise.race([w, failed]).finally(() => clearTimeout(timer)).catch(e => { w.then(x => x.terminate(), () => {}); throw e; });
    };
    const split = wantSplit();
    const rs = await Promise.allSettled([make(['kor'], true), make(['kor', 'eng'], false), ...(split ? [make(['kor', 'eng'], false)] : [])]);
    const bad = rs.find(r => r.status === 'rejected');
    if (bad) {
      for (const r of rs) if (r.status === 'fulfilled') r.value.terminate().catch(() => {});
      throw bad.reason;
    }
    return { ko: rs[0].value, mix: rs[1].value, mix2: rs[2]?.value || null };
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
    await Promise.all([w?.ko?.terminate(), w?.mix?.terminate(), w?.mix2?.terminate()]);
    stopPaddle(new Error('멈췄어요.')); // frees the models (~150 MB); nothing is running (queue)
  });
}

/* ── v15: accurate engine (PaddleOCR in js/workers/paddleocr.worker.js) ── */
let paddle = null, paddleSeq = 0;
const paddleJobs = new Map();
function paddleWorker() {
  if (paddle) return paddle;
  paddle = new Worker(new URL('../workers/paddleocr.worker.js', import.meta.url), { type: 'module' });
  paddle.onmessage = ({ data }) => {
    const j = paddleJobs.get(data.id);
    if (!j) return;
    if ('progress' in data) { j.onProgress?.(data.progress); return; }
    paddleJobs.delete(data.id);
    if (data.ok) j.resolve(data);
    else { j.reject(new Error(data.error)); stopPaddle(new Error(data.error)); } // a failed engine (out of memory) is not reused
  };
  paddle.onerror = e => {
    for (const j of paddleJobs.values()) j.reject(new Error(`글자 인식 엔진 오류: ${e.message || '불러오지 못했어요'}`));
    paddleJobs.clear();
    paddle = null;
  };
  return paddle;
}
function stopPaddle(why) {
  if (!paddle) return;
  paddle.terminate(); paddle = null;
  for (const j of paddleJobs.values()) j.reject(why);
  paddleJobs.clear();
}
const PADDLE_IDLE_MS = 120000; // no progress for this long (a stalled download, a dead worker): give up
async function runPaddle(image, onProgress, signal) {
  if (signal?.aborted) throw new DOMException('cancelled', 'AbortError');
  const bitmap = await createImageBitmap(image);
  if (signal?.aborted) { bitmap.close(); throw new DOMException('cancelled', 'AbortError'); } // pressed meanwhile
  const id = ++paddleSeq;
  const onAbort = () => stopPaddle(new DOMException('cancelled', 'AbortError')); // the next page starts a new worker
  signal?.addEventListener('abort', onAbort, { once: true });
  let timer = null;
  const watch = () => {
    clearTimeout(timer);
    timer = setTimeout(() => stopPaddle(new Error('글자 인식 엔진이 응답하지 않아 멈췄어요.')), PADDLE_IDLE_MS);
  };
  try {
    watch();
    const r = await new Promise((resolve, reject) => {
      paddleJobs.set(id, { resolve, reject, onProgress: p => { watch(); onProgress?.(p); } });
      paddleWorker().postMessage({ id, bitmap, opts: ocrOptions.paddle }, [bitmap]);
    });
    const lines = r.lines.map(l => ({ ...l, text: fixChars(l.text), words: l.words.map(w => ({ ...w, text: fixChars(w.text) })) }));
    // one reading: it is also the "raw" reading the 개인정보 tools search
    return { text: lines.map(l => l.text).join('\n'), words: lines.flatMap(l => l.words), lines, raw: { ko: lines, mix: [] }, engine: 'paddle' };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

/**
 * Recognise a canvas (or ImageData/Blob). Returns { text, words: [{text, conf, box:{x0,y0,x1,y1}}], lines,
 * raw: { ko, mix } } in the image's pixel coordinates. `lines` is the fused reading; `raw` holds both readings.
 * `engine`: 'tesseract' | 'paddle' (default ocrOptions.engine).
 */
register('ocr', () => stopOcr(), () => active > 0 || paddleJobs.size > 0);
export function recognize(image, { onProgress, signal, engine = ocrOptions.engine } = {}) {
  clearTimeout(idleTimer);
  claim('ocr');
  active++;
  const job = queue.then(() => (engine === 'paddle' ? runPaddle(image, onProgress, signal) : run(image, onProgress, signal)));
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

/** the page with table rules erased (see core/ocrprep.js): { canvas (the same one when nothing changed), gray } */
function prepared(image) {
  const w = image.width, h = image.height;
  const gray = toGray(image.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, w, h).data, w, h);
  const ruled = ocrOptions.prep ? removeRules(gray, w, h) : 0;
  if (!ruled) return { canvas: image, gray };
  const out = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(w, h) : Object.assign(document.createElement('canvas'), { width: w, height: h });
  const img = new ImageData(w, h);
  for (let i = 0, j = 0; i < gray.length; i++, j += 4) { const v = gray[i]; img.data[j] = img.data[j + 1] = img.data[j + 2] = v; img.data[j + 3] = 255; }
  out.getContext('2d').putImageData(img, 0, 0);
  return { canvas: out, gray };
}

const toPng = c => (c.convertToBlob ? c.convertToBlob({ type: 'image/png' }) : new Promise(r => c.toBlob(r, 'image/png')));
async function cropBlob(c, y0, y1) {
  const out = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(c.width, y1 - y0) : Object.assign(document.createElement('canvas'), { width: c.width, height: y1 - y0 });
  out.getContext('2d').drawImage(c, 0, y0, c.width, y1 - y0, 0, 0, c.width, y1 - y0);
  const b = await toPng(out);
  out.width = out.height = 0;
  return b;
}
const shiftBox = (b, dy) => b && ({ ...b, y0: b.y0 + dy, y1: b.y1 + dy });
/** tesseract blocks of the lower half, moved down to their place on the page */
const shiftBlocks = (blocks, dy) => blocks.map(bl => ({ ...bl, bbox: shiftBox(bl.bbox, dy), paragraphs: (bl.paragraphs || []).map(p => ({ ...p, bbox: shiftBox(p.bbox, dy),
  lines: (p.lines || []).map(l => ({ ...l, bbox: shiftBox(l.bbox, dy), words: (l.words || []).map(w => ({ ...w, bbox: shiftBox(w.bbox, dy) })) })) })) }));
/* ── v15: word-level choice between the two readings ──
 * The line-level fusion keeps a whole line from one reading. A line mixing Hangul and English loses either way:
 * the Korean model turns "USB" into "058", the Korean+English model turns "안팎으로" into "AFORE". So, inside each
 * kept line, every word is matched with the other reading's word in the same place (one to one, boxes overlapping)
 * and the reading that suits the word's script is taken: English from the mixed model, Hangul from the Korean one;
 * otherwise the surer of the two. */
const HANGUL = /[가-힣]/, LATIN2 = /[A-Za-z].*[A-Za-z]/;
/**
 * Of two readings of one word, the one to keep. Measured on the bench pages: the Korean model breaks an English
 * word into one-syllable scraps ("GitHub" → "이" "타", "The" → "가") while the mixed model reads it at 85–96
 * confidence; the mixed model turns a Korean word into Latin at lower confidence ("평균" → "BRE" 65, "약" → "of" 83).
 */
export function pickWord(ko, mix) {
  const kH = HANGUL.test(ko.text), mH = HANGUL.test(mix.text);
  if (kH && !mH) {
    if (!ko.scraps && (ko.text.match(/[가-힣]/g) || []).length >= 2 && ko.conf >= 60) return ko; // a real Korean word, read surely (not syllable scraps joined)
    if (mix.conf >= 85 && mix.conf >= ko.conf) return mix;
    return ko.conf >= mix.conf - 10 ? ko : mix;
  }
  // the Korean model cannot spell English; but a number it read surely ("2024") is not to become letters ("ZOZA")
  if (!kH && !mH && LATIN2.test(mix.text) && !LATIN2.test(ko.text) && mix.conf >= ko.conf - (/\d/.test(ko.text) ? 10 : 15)) return mix;
  if (!kH && mH) return mix.conf >= ko.conf - 5 ? mix : ko;
  return mix.conf > ko.conf ? mix : ko;
}
const share = (a, b) => overlap(a, b) / Math.min(area(a), area(b));
const union = bs => ({ x0: Math.min(...bs.map(b => b.x0)), y0: Math.min(...bs.map(b => b.y0)), x1: Math.max(...bs.map(b => b.x1)), y1: Math.max(...bs.map(b => b.y1)) });
/** each box covers most (60%) of the other: a whole word against a whole word, not a word against a piece of it */
const sameSpan = (a, b) => overlap(a, b) >= 0.6 * Math.max(area(a), area(b)) || (overlap(a, b) >= 0.6 * area(a) && overlap(a, b) >= 0.6 * area(b));
/**
 * Each kept line's words, chosen against the other reading. Words are matched by place: one kept word to one other
 * word, or several kept words (scraps) that all lie on one other word, or one kept word over several other words.
 * A group is compared as a whole (texts joined, confidence the lowest) and replaced as a whole. Checked page-wide:
 * an other-reading word that also lies on a kept word outside the group (on this line or another) is not used, and
 * every other-reading word is used at most once.
 */
export function refineWords(lines, raw) {
  const pool = { ko: raw.ko.flatMap(l => l.words), mix: raw.mix.flatMap(l => l.words) };
  // every kept word on the page, with the other-reading words lying on it
  const kept = lines.flatMap((l, li) => (l.words || []).map((w, wi) => ({ w, li, wi })));
  const onOther = new Map(); // other word → kept words it lies on
  for (const k of kept) {
    const other = pool[lines[k.li].from === 'mix' ? 'ko' : 'mix'] || [];
    k.cands = other.filter(o => share(k.w.box, o.box) > 0.5);
    for (const o of k.cands) { if (!onOther.has(o)) onOther.set(o, []); onOther.get(o).push(k.w); }
  }
  const used = new Set();
  const byLine = lines.map(() => []);
  for (const k of kept) byLine[k.li].push(k);
  return lines.map((l, li) => {
    const ks = byLine[li];
    if (!ks.length) return l;
    const out = [];
    let changed = false;
    for (let i = 0; i < ks.length;) {
      const c = ks[i].cands;
      if (!c.length) { out.push(ks[i++].w); continue; }
      // the run of kept words that point at exactly the same other words
      let j = i + 1;
      while (j < ks.length && ks[j].cands.length === c.length && ks[j].cands.every((o, n) => o === c[n])) j++;
      const mine = ks.slice(i, j).map(k => k.w);
      i = j;
      const clean = c.every(o => !used.has(o) && onOther.get(o).every(x => mine.includes(x)));
      if (!clean || (mine.length > 1 && c.length > 1)) { out.push(...mine); continue; }
      const scraps = ws => ws.length > 1 && ws.every(w => (w.text.match(/[가-힣]/g) || []).length <= 1);
      const join = ws => ({ text: ws.map(w => w.text).join(ws.length > 1 && ws.every(w => HANGUL.test(w.text)) ? '' : ' '), conf: Math.min(...ws.map(w => w.conf)), box: union(ws.map(w => w.box)), scraps: scraps(ws) });
      const sorted = [...c].sort((p, q) => p.box.x0 - q.box.x0);
      const a = mine.length === 1 ? mine[0] : join(mine), b = sorted.length === 1 ? sorted[0] : join(sorted);
      if (!sameSpan(a.box, b.box)) { out.push(...mine); continue; } // a piece of a word does not replace the word
      const [ko, mix] = l.from === 'mix' ? [b, a] : [a, b];
      if (pickWord(ko, mix) === a) { out.push(...mine); continue; }
      changed = true;
      for (const o of sorted) { used.add(o); out.push({ text: o.text, conf: o.conf, box: o.box }); }
    }
    return changed ? { ...l, words: out, text: out.map(w => w.text).join(' ') } : l;
  });
}
/** the middle dot read as the old Hangul letter ㆍ (identical shapes; ㆍ is not used in modern writing) */
export const fixChars = s => s.replace(/\u318D/g, '·');

async function run(image, onProgress, signal) {
  if (signal?.aborted) throw new DOMException('cancelled', 'AbortError');
  const { ko, mix, mix2 } = await getWorkers();
  if (signal?.aborted) throw new DOMException('cancelled', 'AbortError');
  progressFn = onProgress || null;
  try {
    // v15: table rules erased (see core/ocrprep.js); both workers read the same picture: encode it once
    const isCanvas = (typeof HTMLCanvasElement !== 'undefined' && image instanceof HTMLCanvasElement) || (typeof OffscreenCanvas !== 'undefined' && image instanceof OffscreenCanvas);
    const prep = isCanvas ? prepared(image) : { canvas: image, gray: null };
    const pc = prep.canvas;
    const src = isCanvas ? await toPng(pc) : image;
    // v15: the Korean+English reading (the slower one) of a tall page in two halves on two workers, cut at a blank
    // row near the middle. Lines keep the Korean reading's order (fuseLines), so the cut does not change the text.
    const cut = mix2 && prep.gray && ocrOptions.split !== false ? blankRow(prep.gray, image.width, image.height) : 0;
    const pcKeep = pc;
    // v15: Sauvola (local) thresholding for unevenly lit pages, Tesseract's default Otsu for the rest (see ocrprep)
    const method = ocrOptions.prep && prep.gray && unevenLight(prep.gray, image.width, image.height) ? '2' : '0';
    await Promise.all([ko, mix, mix2].filter(Boolean).map(w => w.threshold === method ? null : w.setParameters({ thresholding_method: method }).then(() => { w.threshold = method; })));
    if (signal?.aborted) throw new DOMException('cancelled', 'AbortError');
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
      if (cut) {
        const [top, bottom] = await Promise.all([cropBlob(pcKeep, 0, cut), cropBlob(pcKeep, cut, pcKeep.height)]);
        const [ra, rb1, rb2] = await Promise.race([Promise.all([ko.recognize(src, {}, { blocks: true }), mix.recognize(top, {}, { blocks: true }), mix2.recognize(bottom, {}, { blocks: true })]), gaveUp]);
        a = ra;
        b = { data: { blocks: [...(rb1.data.blocks || []), ...shiftBlocks(rb2.data.blocks || [], cut)] } };
      } else {
        [a, b] = await Promise.race([Promise.all([ko.recognize(src, {}, { blocks: true }), mix.recognize(src, {}, { blocks: true })]), gaveUp]);
      }
    } catch (e) {
      if (workersP) { const p = workersP; workersP = null; p.then(w => { for (const x of [w.ko, w.mix, w.mix2]) x?.terminate().catch(() => {}); }, () => {}); }
      throw e instanceof Error || e instanceof DOMException ? e : new Error(String(e)); // tesseract rejects with a plain string
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (pcKeep !== image) pcKeep.width = pcKeep.height = 0;
    }
    const raw = { ko: linesOf(a.data), mix: linesOf(b.data) };
    const lines = refineWords(fuseLines(raw.ko, raw.mix), raw).map(l => ({ ...l, text: fixChars(l.text), words: l.words.map(w => ({ ...w, text: fixChars(w.text) })) }));
    return { text: lines.map(l => l.text).join('\n'), words: lines.flatMap(l => l.words), lines, raw };
  } finally {
    progressFn = null;
  }
}
