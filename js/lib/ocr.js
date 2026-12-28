// Korean text recognition (tesseract.js, LSTM). Everything is loaded from vendor/: no network.
// One worker is kept while the page is open; the language data (~1.5 MB gz) is read once.

const V = new URL('../../vendor/tesseract/', import.meta.url);
let workerP = null;
let progressFn = null;
let idleTimer = null;
let active = 0;
const IDLE_MS = 90_000; // free the engine (~100 MB) when it has not been used for a while

async function getWorker() {
  workerP ||= (async () => {
    const { default: T } = await import(new URL('tesseract.esm.min.js', V).href);
    return T.createWorker(['kor', 'eng'], 1 /* LSTM only */, {
      workerPath: new URL('worker.min.js', V).href,
      corePath: new URL('core/', V).href,
      langPath: new URL('lang/', V).href,
      gzip: true,
      workerBlobURL: false,
      cacheMethod: 'none', // the file is local already; skip IndexedDB copies
      logger: m => { if (progressFn && m.status === 'recognizing text') progressFn(m.progress); },
      errorHandler: () => {},
    });
  })().catch(e => { workerP = null; throw new Error(`글자 인식 엔진을 불러오지 못했어요: ${e.message || e}`); });
  return workerP;
}

/** Stop the worker (frees ~100 MB). The next call starts a new one. */
export async function stopOcr() {
  const w = await workerP?.catch(() => null);
  workerP = null;
  await w?.terminate();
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

async function run(image, onProgress, signal) {
  const w = await getWorker();
  if (signal?.aborted) throw new DOMException('cancelled', 'AbortError');
  progressFn = onProgress || null;
  try {
    const { data } = await w.recognize(image, {}, { text: true, blocks: true });
    const words = [], lines = [];
    for (const b of data.blocks || []) for (const p of b.paragraphs || []) for (const l of p.lines || []) {
      const lw = (l.words || []).map(x => ({ text: x.text, conf: x.confidence, box: x.bbox }));
      words.push(...lw);
      lines.push({ text: l.text.replace(/\n$/, ''), box: l.bbox, words: lw });
    }
    return { text: data.text || '', words, lines };
  } finally {
    progressFn = null;
  }
}
