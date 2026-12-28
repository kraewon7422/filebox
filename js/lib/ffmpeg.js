// Media engine: ffmpeg.wasm (single-thread core, ~34 MB), loaded from vendor/ on first use.
// One engine, one job at a time (jobs queue up). Cancelling kills the engine; the next job starts a new one.
// A job is a session: input files are written into the engine once, then any number of commands run on them
// (read the stream information, then convert), and everything is deleted at the end.
import { t } from '../i18n.js';

const V = new URL('../../vendor/ffmpeg/', import.meta.url);
// The engine holds the input and the result in its own memory (wasm32: 4 GB at most, phones far less).
export const MAX_INPUT = (globalThis.navigator?.deviceMemory ?? 8) <= 4 ? 200 * 2 ** 20 : 500 * 2 ** 20;
const IDLE_MS = 120_000;
const aborted = () => new DOMException('cancelled', 'AbortError');

let ffP = null;
let progressFn = null;
let logs = [];
let queue = Promise.resolve();
let idleTimer = null;

async function engine() {
  ffP ||= (async () => {
    const { FFmpeg } = await import(new URL('ffmpeg/index.js', V).href);
    const ff = new FFmpeg();
    ff.on('log', ({ message }) => {
      logs.push(message);
      if (logs.length > 3000) logs.splice(300, 1); // keep the head (stream information) and the tail (errors)
    });
    ff.on('progress', ({ progress }) => { if (progressFn && progress >= 0 && progress <= 1) progressFn(progress); });
    await ff.load({ coreURL: new URL('core/ffmpeg-core.js', V).href, wasmURL: new URL('core/ffmpeg-core.wasm', V).href });
    return ff;
  })().catch(e => { ffP = null; throw new Error(t('영상 엔진을 불러오지 못했어요: {0}', { 0: e.message || e })); });
  return ffP;
}

/** Stop the engine (frees its memory). */
export async function stopFfmpeg() {
  const p = ffP;
  ffP = null;
  const ff = await p?.catch(() => null);
  try { ff?.terminate(); } catch { /* already gone */ }
}

class ExitError extends Error {}

/**
 * Open a session: write `inputs` ([{ name, data: Uint8Array }]; the bytes are handed over to the engine and
 * must not be used afterwards), then call fn({ exec, read }):
 *   exec(args, { allowFail, onProgress }) → { code, log }   (args after "ffmpeg")
 *   read(name) → Uint8Array | null
 * Jobs run one at a time. Returns what fn returns.
 */
export function session(inputs, fn, { signal } = {}) {
  const job = queue.then(() => runSession(inputs, fn, signal));
  queue = job.catch(() => {});
  return job;
}

async function runSession(inputs, fn, signal) {
  if (signal?.aborted) throw aborted();
  clearTimeout(idleTimer);
  const onAbort = () => { stopFfmpeg(); };
  const touched = new Set();
  let ff = null;
  try {
    ff = await engine();
    if (signal?.aborted) throw aborted(); // cancelled while the engine was loading
    signal?.addEventListener('abort', onAbort, { once: true });
    for (const f of inputs) { touched.add(f.name); await ff.writeFile(f.name, f.data); }
    const exec = async (args, { allowFail = false, onProgress = null } = {}) => {
      for (const a of args) if (/^out\.[a-z0-9]+$/.test(a)) touched.add(a);
      logs = [];
      progressFn = onProgress;
      try {
        const code = await ff.exec(['-hide_banner', '-nostdin', ...args]);
        if (signal?.aborted) throw aborted();
        const log = logs.join('\n');
        if (code !== 0 && !allowFail) throw new ExitError(t('변환하지 못했어요: {0}', { 0: lastError(log) }));
        return { code, log };
      } finally { progressFn = null; }
    };
    const read = async name => { touched.add(name); try { return await ff.readFile(name); } catch { return null; } };
    return await fn({ exec, read });
  } catch (e) {
    if (signal?.aborted) throw aborted();
    // anything but a plain "ffmpeg said no" or our own message may have left the engine broken
    // (a crashed worker stays dead): start a fresh one next time
    if (!(e instanceof ExitError) && !e?.keepEngine) await stopFfmpeg();
    throw e;
  } finally {
    signal?.removeEventListener('abort', onAbort);
    if (ff && ffP && !signal?.aborted) for (const n of touched) { try { await ff.deleteFile(n); } catch { /* not there */ } }
    idleTimer = setTimeout(stopFfmpeg, IDLE_MS);
  }
}

/** A message for the user that leaves the engine as it is (not a crash). */
export const userError = msg => Object.assign(new Error(msg), { keepEngine: true });

/** One command, in a session of its own. Returns { files: {name: Uint8Array}, log, code }. */
export function ffmpeg(inputs, args, outputs = [], { onProgress, signal, allowFail = false } = {}) {
  return session(inputs, async ({ exec, read }) => {
    const { code, log } = await exec(args, { allowFail, onProgress });
    const files = {};
    for (const n of outputs) { const b = await read(n); if (b) files[n] = b; }
    return { files, log, code };
  }, { signal });
}

/** The most telling line of an ffmpeg log, for an error message. */
function lastError(log) {
  const lines = log.split('\n').map(s => s.trim()).filter(Boolean);
  const bad = lines.filter(l => /error|invalid|not found|unsupported|no such|could not|failed/i.test(l) && !/^\s*(built|configuration|lib)/i.test(l));
  return (bad.pop() || lines.pop() || '?').slice(0, 200);
}

/** Stream information of an input already in the session. */
export async function probeIn(exec, name) {
  const { log } = await exec(['-i', name], { allowFail: true });
  try { return parseProbe(log); } catch (e) { throw userError(e.message); }
}

/** Stream information of a media file (a session of its own). */
export function probe(name, data, { signal } = {}) {
  return session([{ name, data }], ({ exec }) => probeIn(exec, name), { signal });
}

/**
 * ffmpeg's own report → { duration (s), video: {codec, width, height, fps, rotation} | null,
 * audio: {codec, rate, channels} | null }. width/height are as shown: a phone video turned by 90° has them
 * swapped, the way ffmpeg turns it while converting.
 */
export function parseProbe(log) {
  const d = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(log);
  const duration = d ? +d[1] * 3600 + +d[2] * 60 + +d[3] : null;
  let video = null, audio = null;
  const lines = log.split('\n');
  for (const [i, line] of lines.entries()) {
    const v = /Stream #\S+.*?Video:\s*([\w-]+).*?(\d{2,5})x(\d{2,5})/.exec(line);
    if (v && !video && !/attached pic/.test(line)) {
      const fps = /(\d+(?:\.\d+)?)\s*fps/.exec(line);
      // rotation is reported a few lines below its stream ("rotate : 90" or "displaymatrix: rotation of -90.00 degrees")
      let rotation = 0;
      for (const l of lines.slice(i + 1, i + 12)) {
        if (/Stream #/.test(l)) break;
        const r = /rotation of (-?\d+(?:\.\d+)?) degrees/.exec(l) || /rotate\s*:\s*(-?\d+)/.exec(l);
        if (r) { rotation = ((Math.round(+r[1]) % 360) + 360) % 360; break; }
      }
      const turned = rotation === 90 || rotation === 270;
      video = { codec: v[1], width: turned ? +v[3] : +v[2], height: turned ? +v[2] : +v[3], fps: fps ? +fps[1] : null, rotation };
    }
    const a = /Stream #\S+.*?Audio:\s*([\w-]+)(?:.*?(\d{4,6})\s*Hz)?(?:,\s*([\w.]+))?/.exec(line);
    if (a && !audio) audio = { codec: a[1], rate: a[2] ? +a[2] : null, channels: a[3] || null };
  }
  if (!video && !audio && /Invalid data found|could not find codec|moov atom not found/i.test(log)) throw new Error(t('영상이나 소리로 읽을 수 없는 파일이에요.'));
  return { duration, video, audio };
}

/** "1:05", "65", "1:02:03.5", "1.5" → seconds (null for empty). */
export function parseTime(s) {
  s = String(s ?? '').trim();
  if (!s) return null;
  if (!/^\d+(?::\d{1,2}){0,2}(?:\.\d+)?$/.test(s)) throw new Error(t('시간은 초 또는 분:초로 적어 주세요. 예: 75, 1:15'));
  return s.split(':').reduce((acc, p) => acc * 60 + +p, 0);
}
