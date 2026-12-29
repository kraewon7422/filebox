// Office documents (Word, Excel, PowerPoint, OpenDocument, RTF) through LibreOffice compiled to WebAssembly
// (@matbee/libreoffice-converter, MPL-2.0). Everything runs in this browser; nothing is uploaded.
//
// - The engine uses threads, so the page must be cross-origin isolated (sw.js / scripts/serve.mjs add the headers).
// - soffice.wasm and soffice.data are stored gzipped (vendor.mjs); they are unpacked here into blob URLs once per
//   engine start. About 77 MB to download the first time (then cached by the service worker), ~250 MB unpacked.
// - Korean fonts (Noto Sans KR, Nanum Myeongjo) are put into the engine's font folder, so Korean text is drawn
//   even when the document asks for a font this browser does not have (맑은 고딕, 바탕 …).
// - Conversions run one at a time. The engine is freed after 2 minutes unused (it holds several hundred MB).
// - Cancel answers at once, also while the engine downloads or a job waits its turn. A job already inside the
//   engine is left to finish (stopping it mid-job crashes the engine's threads); only if it is still busy 30 s
//   after the cancel is the engine shut down. Any job is given up after 10 minutes.

const V = new URL('../../vendor/libreoffice/', import.meta.url);
const F = new URL('../../vendor/fonts/', import.meta.url);
const FONTS = ['NotoSansKR-Regular.ttf', 'NotoSansKR-Bold.ttf', 'NanumMyeongjo-Regular.ttf', 'NanumMyeongjo-Bold.ttf'];
import { register, claim } from './engines.js';

const IDLE_MS = 120_000;
const INIT_MS = 600_000; // engine start after the download: seconds on a fast PC, minutes on a slow one (the first compile)
const STUCK_MS = 30_000; // after a cancel
const JOB_MS = 600_000; // one conversion, at most

let engineP = null;
let idleTimer = null;
let queue = Promise.resolve();
let active = 0;
let onStep = null;

export class OfficeError extends Error {}

/** Can this page run the engine at all? */
export function officeReady() {
  if (globalThis.isSecureContext === false) {
    return { ok: false, why: '오피스 변환은 https 주소나 이 PC(localhost)에서 연 페이지에서만 돼요. 폰에서는 배포된 사이트를 열어 주세요.' };
  }
  if (typeof SharedArrayBuffer === 'undefined' || !globalThis.crossOriginIsolated) {
    return { ok: false, why: '오피스 변환은 페이지를 한 번 새로 고친 뒤에 쓸 수 있어요. 작업대의 파일은 새로 고치면 사라지니 다시 넣어 주세요.' };
  }
  if (typeof DecompressionStream === 'undefined') return { ok: false, why: '이 브라우저는 오피스 변환을 지원하지 않아요. 최신 크롬, 엣지, 파이어폭스에서 열어 주세요.' };
  return { ok: true };
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
const cancelled = () => new DOMException('cancelled', 'AbortError');

/** A gzipped engine file as a blob URL (added to `urls` at once, so a failed start can revoke it). */
async function unpacked(name, type, urls) {
  const res = await fetch(new URL(name + '.gz', V));
  if (!res.ok) throw new OfficeError(`오피스 엔진 파일을 받지 못했어요 (${name}, ${res.status})`);
  const buf = await res.arrayBuffer();
  const head = new Uint8Array(buf, 0, 2);
  // a server that already unpacked it (Content-Encoding: gzip) hands over the plain file
  const blob = head[0] === 0x1f && head[1] === 0x8b
    ? await new Response(new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'))).blob()
    : new Blob([buf]);
  const url = URL.createObjectURL(new Blob([blob], { type }));
  urls.push(url);
  return url;
}

/** Shut a converter down for sure: a polite stop first, then the worker is terminated even if it never answers. */
async function kill(conv) {
  if (!conv) return;
  // terminate only: the worker's memory is freed with it. Asking LibreOffice to shut down first (conv.destroy())
  // made it trap inside its own exit ("RuntimeError: unreachable", an error on the page), seen once an idle
  // engine was freed right away for another one (lib/engines.js) instead of after two minutes.
  try { conv.worker?.terminate(); } catch { /* already gone */ }
  conv.worker = null;
  conv.initialized = false;
  conv.pendingRequests?.clear?.();
}

function startEngine() {
  engineP ||= (async () => {
    const ready = officeReady();
    if (!ready.ok) throw new OfficeError(ready.why);
    step('엔진 받는 중 (처음 한 번 약 77MB)');
    const urls = [];
    let conv = null;
    try {
      const parts = await Promise.allSettled([
        import(new URL('browser.js', V).href),
        unpacked('soffice.wasm', 'application/wasm', urls),
        unpacked('soffice.data', 'application/octet-stream', urls),
        Promise.all(FONTS.map(async f => {
          const r = await fetch(new URL(f, F));
          if (!r.ok) throw new OfficeError(`글꼴을 받지 못했어요 (${f})`);
          return { filename: f, data: new Uint8Array(await r.arrayBuffer()) };
        })),
      ]);
      const bad = parts.find(p => p.status === 'rejected');
      if (bad) throw bad.reason instanceof OfficeError ? bad.reason : new OfficeError(`오피스 엔진을 받지 못했어요: ${bad.reason?.message || bad.reason}`);
      const [mod, wasm, data, fonts] = parts.map(p => p.value);
      step('엔진 시작하는 중');
      conv = new mod.WorkerBrowserConverter({
        sofficeJs: new URL('soffice.js', V).href,
        sofficeWorkerJs: new URL('soffice.worker.js', V).href,
        browserWorkerJs: new URL('browser.worker.global.js', V).href,
        sofficeWasm: wasm,
        sofficeData: data,
        fonts,
        onProgress: p => { if (p?.phase === 'compile') step('엔진 준비하는 중'); },
      });
      await Promise.race([conv.initialize(), sleep(INIT_MS).then(() => { throw new Error('시간 초과'); })]);
      return conv;
    } catch (e) {
      await kill(conv);
      throw e instanceof OfficeError ? e : new OfficeError(`오피스 엔진을 시작하지 못했어요: ${e?.message || e}`);
    } finally {
      // the engine has read both files into its own memory (or failed): the unpacked copies can go
      urls.forEach(u => URL.revokeObjectURL(u));
    }
  })().catch(e => { engineP = null; throw e; });
  return engineP;
}

function step(msg) { onStep?.(msg); }

register('office', () => stopOffice(), () => active > 0);

/** Free the engine now (idle, stuck, or after an engine crash). */
export async function stopOffice() {
  const p = engineP;
  engineP = null;
  await kill(await p?.catch(() => null));
}

/** A safe file name for the engine: it reads the type from the name's extension, so give it the detected one. */
function engineName(from, name) {
  const ext = from || (/\.([a-z0-9]{2,5})$/i.exec(name || '')?.[1] || 'docx').toLowerCase();
  return `document.${ext}`;
}

/**
 * Convert one document. bytes: Uint8Array; from/to: format names ('docx', 'pdf', 'xlsx' …).
 * Returns Uint8Array. onProgress(msg) gets short status lines; signal cancels (see the top of this file).
 */
export function convertOffice(bytes, { from, to, password, pdfa = false, name = 'document' } = {}, { onProgress, signal } = {}) {
  clearTimeout(idleTimer);
  claim('office');
  active++;
  // cancel answers at once, whatever the job is doing
  let armStuck = null;
  const aborted = new Promise((_, rej) => {
    const onAbort = () => { rej(cancelled()); armStuck?.(); };
    if (signal?.aborted) onAbort(); else signal?.addEventListener('abort', onAbort, { once: true });
  });
  aborted.catch(() => {});
  let engineWork = Promise.resolve(); // the engine's own job; the next job waits for it, not for the cancel
  const job = queue.then(async () => {
    if (signal?.aborted) throw cancelled();
    // after a cancel the job may still be starting the engine: its status lines must not bring the bar back
    onStep = onProgress ? m => { if (!signal?.aborted) onProgress(m); } : null;
    try {
      const conv = await startEngine();
      if (signal?.aborted) throw cancelled();
      step('변환하는 중');
      const opts = { inputFormat: from, outputFormat: to };
      if (password) opts.password = password;
      if (pdfa && to === 'pdf') opts.pdf = { pdfaLevel: 'PDF/A-2b' };
      // the engine wants its own copy (the buffer is sent to its worker)
      const work = conv.convert(bytes.slice(), opts, engineName(from, name));
      let done = false, stuckT = 0, capT = 0;
      engineWork = new Promise(release => {
        const finish = () => { done = true; clearTimeout(stuckT); clearTimeout(capT); release(); };
        work.then(finish, finish);
        // only after a cancel: a job still running 30 s later is given up, and so is any job after 10 minutes
        const giveUp = async () => { if (!done) await stopOffice(); release(); };
        armStuck = () => { if (!done && !stuckT) stuckT = setTimeout(giveUp, STUCK_MS); };
        capT = setTimeout(giveUp, JOB_MS);
      });
      if (signal?.aborted) armStuck();
      const r = await Promise.race([work, engineWork.then(() => { if (!done) throw new OfficeError('변환이 너무 오래 걸려 멈췄어요.'); })]);
      const out = r?.data instanceof Uint8Array ? r.data : new Uint8Array(r?.data || []);
      if (!out.length) throw new OfficeError('변환 결과가 비어 있어요');
      return out;
    } catch (e) {
      if (e?.name === 'AbortError' || e instanceof OfficeError) throw e;
      // a crashed or out-of-memory engine is not kept for the next file
      if (/unreachable|abort|memory|RuntimeError|not initialized/i.test(String(e?.message || e))) stopOffice();
      throw new OfficeError(explain(e));
    } finally {
      onStep = null;
    }
  });
  queue = job.catch(() => {}).then(() => engineWork);
  const answer = Promise.race([job, aborted]);
  // busy until the engine itself is free, not just until the caller has its answer: after a cancel the job inside
  // the engine runs on (it must not be stopped mid-job), and another engine starting (lib/engines.js) must not
  // stop it then
  queue.catch(() => {}).finally(() => { if (--active === 0) idleTimer = setTimeout(stopOffice, IDLE_MS); });
  return answer;
}

function explain(e) {
  const m = String(e?.message || e || '');
  if (/password|encrypt/i.test(m)) return '암호가 걸린 문서예요. 암호를 넣어 주세요 (또는 암호가 맞지 않아요).';
  if (/unsupported|filter|format/i.test(m)) return '이 문서는 읽을 수 없는 형식이에요.';
  if (/memory|OOM|allocation/i.test(m)) return '메모리가 부족해요. 큰 문서는 PC의 크롬에서 해 보세요.';
  return `변환하지 못했어요: ${m.slice(0, 200)}`;
}
