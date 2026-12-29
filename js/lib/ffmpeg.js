// Media engine: ffmpeg.wasm (single-thread core ~34 MB; v12: multi-thread core for heavy encodes), loaded from vendor/ on first use.
// One engine, one job at a time (jobs queue up). Cancelling kills the engine; the next job starts a new one.
// A job is a session: input files are written into the engine once, then any number of commands run on them
// (read the stream information, then convert), and everything is deleted at the end.
import { t } from '../i18n.js';
import { register, claim } from './engines.js';

const V = new URL('../../vendor/ffmpeg/', import.meta.url);
// The engine holds the input and the result in its own memory (wasm32: 4 GB at most, phones far less).
export const MAX_INPUT = (globalThis.navigator?.deviceMemory ?? 8) <= 4 ? 200 * 2 ** 20 : 500 * 2 ** 20;
const IDLE_MS = 120_000;
const aborted = () => new DOMException('cancelled', 'AbortError');

// v12: two engines. 'st' = the single-thread core (everything); 'mt' = the multi-threaded core, only for heavy
// encodes (high-quality video) on a cross-origin isolated page with a few cores. It can stall (a known ffmpeg.wasm
// threading issue), so a watchdog ends a job that stays silent and the caller retries on 'st'.
const engines = { st: null, mt: null };
let current = 'st';
let progressFn = null;
let progressDur = 0; // v14: expected output length (s) for progress from the log; 0 = the engine's own guess
const made = { st: null, mt: null }; // the engine objects themselves (also while loading)
let lastSign = 0; // last log line or progress report (watchdog)
let logs = [];
let queue = Promise.resolve();
let idleTimer = null;
const STALL_MS = 45_000;
const LOAD_MS = 300_000; // downloading and starting the multi-threaded core

/** Can this page run the multi-threaded engine? */
export const canMultiThread = () => !!globalThis.crossOriginIsolated && (globalThis.navigator?.hardwareConcurrency || 1) >= 4;
/** Threads to give an encoder on the multi-threaded engine. */
export const encoderThreads = () => Math.max(2, Math.min(8, globalThis.navigator?.hardwareConcurrency || 4));

async function engine(kind = 'st') {
  engines[kind] ||= (async () => {
    const { FFmpeg } = await import(new URL('ffmpeg/index.js', V).href);
    const ff = new FFmpeg();
    made[kind] = ff; // so stopFfmpeg can end it even while it is still loading
    ff.on('log', ({ message }) => {
      lastSign = performance.now();
      if (current !== kind) return;
      logs.push(message);
      if (logs.length > 3000) logs.splice(300, 1); // keep the head (stream information) and the tail (errors)
      // v14: when the caller knows how long the result will be (joins, speed, cuts), count from "time=" lines
      if (progressDur && progressFn) {
        const m = /time=\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(message);
        if (m) progressFn(Math.max(0, Math.min(1, (+m[1] * 3600 + +m[2] * 60 + +m[3]) / progressDur)));
      }
    });
    ff.on('progress', ({ progress }) => { lastSign = performance.now(); if (current === kind && progressFn && !progressDur && progress >= 0 && progress <= 1) progressFn(progress); });
    const dir = kind === 'mt' ? 'core-mt/' : 'core/';
    await ff.load({ coreURL: new URL(`${dir}ffmpeg-core.js`, V).href, wasmURL: new URL(`${dir}ffmpeg-core.wasm`, V).href });
    return ff;
  })().catch(e => { engines[kind] = null; throw new Error(t('영상 엔진을 불러오지 못했어요: {0}', { 0: e.message || e })); });
  return engines[kind];
}

/** Stop the engines (frees their memory). */
export async function stopFfmpeg() {
  for (const kind of ['st', 'mt']) {
    const ff = made[kind];
    engines[kind] = null; made[kind] = null;
    try { ff?.terminate(); } catch { /* already gone, or never started */ }
  }
}

/** Thrown when the multi-threaded engine went silent or crashed: run the job again on the single-thread one. */
export class EngineStalled extends Error {}
/** Tests only: make the multi-threaded engine fail, to check the fallback. */
export const testHooks = { failMt: false, hangMt: false, stallMs: null };

class ExitError extends Error {}

/**
 * Open a session: write `inputs` ([{ name, data: Uint8Array }]; the bytes are handed over to the engine and
 * must not be used afterwards), then call fn({ exec, read }):
 *   exec(args, { allowFail, onProgress, duration }) → { code, log }   (args after "ffmpeg"; duration = the
 *   result's length in s, for progress counted from the log)
 *   read(name) → Uint8Array | null
 * Jobs run one at a time. Returns what fn returns.
 */
let running = 0; // sessions running or queued
register('video', () => stopFfmpeg(), () => running > 0);
export function session(inputs, fn, { signal, mt = false } = {}) {
  claim('video');
  running++;
  const job = queue.then(() => runSession(inputs, fn, signal, mt && canMultiThread() ? 'mt' : 'st'));
  queue = job.catch(() => {});
  const out = job.finally(() => { running--; });
  out.catch(() => {}); // as before: a session nobody waits for (a prefetch) does not raise an unhandled error; callers that wait still get it
  return out;
}

async function runSession(inputs, fn, signal, kind = 'st') {
  if (signal?.aborted) throw aborted();
  clearTimeout(idleTimer);
  const onAbort = () => { stopFfmpeg(); };
  const touched = new Set();
  let ff = null, stalled = false, watch = null;
  current = kind;
  // the multi-threaded engine is watched for the whole session (loading, files in and out, commands): if it
  // stays silent too long it is stopped, whatever it was doing, and the caller runs the job on one thread
  lastSign = performance.now();
  let onStall;
  const stallP = new Promise((_, reject) => { onStall = () => reject(new EngineStalled('stalled')); });
  stallP.catch(() => {});
  // loading counts too, with a long limit: the 32 MB core may come over a slow line (no log while it does)
  let loading = true;
  if (kind === 'mt') watch = setInterval(() => {
    if (performance.now() - lastSign > (loading ? LOAD_MS : testHooks.stallMs ?? STALL_MS)) { stalled = true; clearInterval(watch); stopFfmpeg(); onStall(); }
  }, Math.min(2000, testHooks.stallMs ?? 2000));
  // every step ends when the watchdog fires, even one the stopped engine never answers
  const step = async p => {
    try { const r = await Promise.race([p, stallP]); lastSign = performance.now(); return r; } catch (e) { if (stalled) throw new EngineStalled('stalled'); throw e; }
  };
  try {
    signal?.addEventListener('abort', onAbort, { once: true }); // cancel also during the download
    ff = await step(engine(kind).finally(() => { loading = false; lastSign = performance.now(); }));
    if (kind === 'mt' && testHooks.failMt) throw new Error('test: multi-thread engine failed');
    if (kind === 'mt' && testHooks.hangMt) await step(new Promise(() => {})); // test: goes silent
    if (signal?.aborted) throw aborted(); // cancelled while the engine was loading
    for (const f of inputs) { touched.add(f.name); await step(ff.writeFile(f.name, f.data)); }
    const exec = async (args, { allowFail = false, onProgress = null, duration = 0 } = {}) => {
      for (const a of args) if (/^out\.[a-z0-9]+$/.test(a)) touched.add(a);
      logs = [];
      progressFn = onProgress;
      progressDur = duration > 0 ? duration : 0;
      lastSign = performance.now();
      try {
        const code = await Promise.race([ff.exec(['-hide_banner', '-nostdin', ...args]), stallP]).catch(e => { if (stalled) return -1; throw e; });
        if (stalled) throw new EngineStalled('stalled');
        if (signal?.aborted) throw aborted();
        const log = logs.join('\n');
        if (code !== 0 && !allowFail) throw new ExitError(t('변환하지 못했어요: {0}', { 0: lastError(log) }));
        return { code, log };
      } finally { progressFn = null; progressDur = 0; }
    };
    const read = async name => {
      touched.add(name);
      try { return await step(ff.readFile(name)); } catch (e) { if (e instanceof EngineStalled) throw e; return null; }
    };
    return await fn({ exec, read });
  } catch (e) {
    if (signal?.aborted) throw aborted();
    if (stalled && !(e instanceof EngineStalled)) e = new EngineStalled(String(e?.message || e));
    // anything but a plain "ffmpeg said no" or our own message may have left the engine broken
    // (a crashed worker stays dead): start a fresh one next time
    if (!(e instanceof ExitError) && !e?.keepEngine) await stopFfmpeg();
    // any crash of the multi-threaded engine: the caller may retry on the single-thread one
    if (kind === 'mt' && !(e instanceof ExitError) && !e?.keepEngine && !(e instanceof EngineStalled)) throw Object.assign(new EngineStalled(String(e?.message || e)), { cause: e });
    throw e;
  } finally {
    clearInterval(watch);
    signal?.removeEventListener('abort', onAbort);
    if (ff && engines[kind] && !signal?.aborted) for (const n of touched) { try { await ff.deleteFile(n); } catch { /* not there */ } }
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
