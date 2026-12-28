// Korean text recognition (tesseract.js, LSTM). Everything is loaded from vendor/: no network.
//
// v9.4: two readers, one answer. The Korean-only model reads Hangul best (it never turns 실습을 into "MES") but
// cannot read English; the Korean + English model reads English and mixed lines but slips on some Hangul. Both read
// the page at the same time (two workers), their lines are matched by position, and each line keeps the reading
// the engine is surer of. On the benchmark pages this halves the character error rate (1.65% → 0.88%; Korean
// pages ~1% → 0.1–0.35%) for about 20% more time.
//
// The workers are kept while the page is open (the language data is read once) and freed after 90 s unused.

const V = new URL('../../vendor/tesseract/', import.meta.url);
let workersP = null;
let progressFn = null;
let idleTimer = null;
let active = 0;
const IDLE_MS = 90_000; // free the engines (~200 MB) when they have not been used for a while

async function getWorkers() {
  workersP ||= (async () => {
    const { default: T } = await import(new URL('tesseract.esm.min.js', V).href);
    const make = (langs, report) => T.createWorker(langs, 1 /* LSTM only */, {
      workerPath: new URL('worker.min.js', V).href,
      corePath: new URL('core/', V).href,
      langPath: new URL('lang/', V).href,
      gzip: true,
      workerBlobURL: false,
      cacheMethod: 'none', // the file is local already; skip IndexedDB copies
      logger: report ? m => { if (progressFn && m.status === 'recognizing text') progressFn(m.progress); } : () => {},
      errorHandler: () => {},
    });
    const [ko, mix] = await Promise.all([make(['kor'], false), make(['kor', 'eng'], true)]);
    return { ko, mix };
  })().catch(e => { workersP = null; throw new Error(`글자 인식 엔진을 불러오지 못했어요: ${e.message || e}`); });
  return workersP;
}

/** Stop the workers (frees ~200 MB). The next call starts new ones. */
export async function stopOcr() {
  const w = await workersP?.catch(() => null);
  workersP = null;
  await Promise.all([w?.ko?.terminate(), w?.mix?.terminate()]);
}

/**
 * Recognise a canvas (or ImageData/Blob). Returns { text, words: [{text, conf, box:{x0,y0,x1,y1}}], lines }
 * in the image's pixel coordinates.
 */
export async function recognize(image, { onProgress, signal } = {}) {
  clearTimeout(idleTimer);
  active++;
  try { return await run(image, onProgress, signal); }
  finally { if (--active === 0) idleTimer = setTimeout(stopOcr, IDLE_MS); }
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
const joinBox = ls => ({ x0: Math.min(...ls.map(l => l.box.x0)), y0: Math.min(...ls.map(l => l.box.y0)), x1: Math.max(...ls.map(l => l.box.x1)), y1: Math.max(...ls.map(l => l.box.y1)) });

/**
 * Line-level fusion (exported for tests): each Korean-model line is matched with the mixed-model lines that
 * cover the same place; the surer reading wins. Lines only one model found are kept. Result in reading order.
 */
export function fuseLines(ko, mix) {
  const used = new Set();
  const out = [];
  for (const a of ko) {
    const m = mix.filter(b => !used.has(b) && overlap(a.box, b.box) > 0.3 * Math.min(area(a.box), area(b.box)));
    m.forEach(b => used.add(b));
    const mc = m.length ? m.reduce((s, b) => s + b.conf, 0) / m.length : -1;
    if (mc > a.conf) out.push({ text: m.map(b => b.text).join(' '), box: joinBox(m), conf: mc, words: m.flatMap(b => b.words), from: 'mix' });
    else out.push({ ...a, from: 'ko' });
  }
  // keep the engine's reading order (columns stay whole); a line only the mixed model found goes after the
  // closest line above it in the same column, or first when there is none
  for (const b of mix) {
    if (used.has(b)) continue;
    let at = -1;
    out.forEach((l, i) => {
      const sameCol = Math.min(l.box.x1, b.box.x1) - Math.max(l.box.x0, b.box.x0) > 0;
      if (sameCol && l.box.y0 <= b.box.y0 && (at < 0 || l.box.y0 >= out[at].box.y0)) at = i;
    });
    out.splice(at + 1, 0, { ...b, from: 'mix' });
  }
  return out;
}

async function run(image, onProgress, signal) {
  const { ko, mix } = await getWorkers();
  if (signal?.aborted) throw new DOMException('cancelled', 'AbortError');
  progressFn = onProgress || null;
  try {
    // both workers read the same picture: encode a canvas once instead of once per worker
    const src = typeof HTMLCanvasElement !== 'undefined' && image instanceof HTMLCanvasElement
      ? await new Promise(r => image.toBlob(r, 'image/png')) : image;
    const [a, b] = await Promise.all([ko.recognize(src, {}, { blocks: true }), mix.recognize(src, {}, { blocks: true })]);
    if (signal?.aborted) throw new DOMException('cancelled', 'AbortError');
    const lines = fuseLines(linesOf(a.data), linesOf(b.data));
    return { text: lines.map(l => l.text).join('\n'), words: lines.flatMap(l => l.words), lines };
  } finally {
    progressFn = null;
  }
}
