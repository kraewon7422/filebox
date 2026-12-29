// v12: GIF from a video section without ffmpeg: the browser's decoder (often the graphics chip) reads only the
// chosen seconds, the GPU resizes each frame, our encoder (js/core/gif.js) builds the palette and the frames in
// a few workers at once. Returns null when this path can not read the file (the caller then uses ffmpeg).
import { medianCut, refinePalette, sample, gifHeader, delayOf } from '../core/gif.js';
import { hasWebCodecs } from './webcodecs.js';

const lazyM = () => import('../../vendor/mediabunny/mediabunny.min.mjs');
export let lastReason = null;
export const engines = { kmeans: 3 }; // palette refinement passes (bench and tests can change it)
const no = why => { lastReason = why; return null; };
const checkAbort = signal => { if (signal?.aborted) throw new DOMException('cancelled', 'AbortError'); };

/**
 * opts: { start (s), length (s), width (px), fps, signal, onProgress(0..1) }
 * → { blob, width, height, frames } | { pastEnd: duration } | null
 */
export async function videoToGif(blob, { start = 0, length = 4, width = 480, fps = 12, signal, onProgress } = {}) {
  lastReason = null;
  if (!hasWebCodecs() || typeof OffscreenCanvas !== 'function') return no('no WebCodecs');
  const M = await lazyM();
  const input = new M.Input({ source: new M.BlobSource(blob), formats: M.ALL_FORMATS });
  try {
    let track;
    try { track = await input.getPrimaryVideoTrack(); } catch { return no('container'); }
    if (!track) return no('no video track');
    if (!(await track.canDecode())) return no('cannot decode');
    const duration = await input.computeDuration().catch(() => null);
    if (duration != null && start >= duration) return { pastEnd: duration };
    // frames come out of the decoder unrotated: a turned phone video goes to ffmpeg, which applies the turn
    if (((await track.getRotation?.()) ?? track.rotation ?? 0) % 360) return no('rotated');
    const dw = track.displayWidth, dh = track.displayHeight;
    const w = Math.max(2, Math.min(width, dw)), h = Math.max(2, Math.round(dh * w / dw / 2) * 2);
    const end = duration != null ? Math.min(duration, start + length) : start + length;
    const times = [];
    for (let k = 0; start + k / fps < end - 1e-6; k++) times.push(start + k / fps);
    if (!times.length) return no('empty');
    // every frame is kept as RGBA until the palette is made: beyond ~60 M pixels (240 MB) ffmpeg does it instead
    if (times.length * w * h > 60e6) return no('too long for memory');

    const T = [performance.now()];
    // workers first: they resize the decoded frames, then build the GIF frames
    const n = Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 4) - 1));
    const workers = Array.from({ length: n }, () => new Worker(new URL('../workers/gif.worker.js', import.meta.url), { type: 'module' }));
    let onAbort = null; // set below; removed in finally
    try {
    let seq = 0, rr = 0, dead = null;
    const waiting = new Map();
    // one broken worker or a cancel ends the whole job at once: every waiting call fails, later ones too
    const fail = err => { dead ||= err; for (const p of waiting.values()) p.reject(dead); waiting.clear(); };
    workers.forEach(wk => {
      wk.onmessage = ({ data }) => { const p = waiting.get(data.id); waiting.delete(data.id); data.ok ? p?.resolve(data) : p?.reject(new Error(data.error)); };
      wk.onerror = e => { e.preventDefault?.(); fail(new Error(e.message || 'gif worker')); };
    });
    onAbort = () => fail(new DOMException('cancelled', 'AbortError'));
    signal?.addEventListener('abort', onAbort, { once: true });
    const call = (msg, transfer = [], wk = workers[rr++ % n]) => new Promise((resolve, reject) => {
      if (dead) return reject(dead);
      const id = seq++; waiting.set(id, { resolve, reject }); wk.postMessage({ ...msg, id }, transfer);
    });

    // 1. decode only these moments. The software decoder hands over its YUV planes at once (the graphics chip's
    //    frames have to come back from video memory first: twice as slow here); the workers average them down
    //    to the GIF size (area average, like ffmpeg's lanczos at this ratio) while the next frames decode.
    //    Frames in another pixel format go through the GPU resize instead.
    const sink = new M.VideoSampleSink(track, { hardwareAcceleration: 'prefer-software' });
    const canvas = new OffscreenCanvas(w, h), g = canvas.getContext('2d', { willReadFrequently: true });
    const pending = [], frames = [];
    // a frame on its way: after a stop or an error the loop ends and the frames still queued are never awaited,
    // so their failure must not show as an error on the page (settle() still gets it when it awaits one)
    const queue = p => { p.catch(() => {}); pending.push(p); };
    const settle = async () => {
      const px = await pending.shift();
      if (px === null) { if (frames.length) frames.push(frames.at(-1)); return; } // nothing at that time: hold the last picture
      frames.push(px);
      onProgress?.(0.5 * frames.length / times.length);
    };
    const colorOf = vf => {
      const m = vf.colorSpace?.matrix;
      return { matrix: m === 'bt709' || m === 'bt2020-ncl' ? m : m ? 'bt601' : vf.codedHeight >= 720 ? 'bt709' : 'bt601', fullRange: !!vf.colorSpace?.fullRange };
    };
    for await (const s of sink.samplesAtTimestamps(times)) {
      if (signal?.aborted) { s?.close(); throw new DOMException('cancelled', 'AbortError'); }
      if (!s) { queue(Promise.resolve(null)); continue; }
      const vf = s.toVideoFrame(); s.close();
      if (vf.format === 'I420' || vf.format === 'NV12') {
        const rect = vf.visibleRect, buf = new Uint8Array(vf.allocationSize({ rect }));
        const layout = await vf.copyTo(buf, { rect });
        const msg = { op: 'scale', buf, layout, format: vf.format, sw: rect.width, sh: rect.height, w, h, color: colorOf(vf) };
        vf.close();
        queue(call(msg, [buf.buffer]).then(r => r.rgba));
      } else {
        queue(createImageBitmap(vf, { resizeWidth: w, resizeHeight: h, resizeQuality: 'high' }).finally(() => vf.close())
          .then(bmp => { g.drawImage(bmp, 0, 0); bmp.close(); return g.getImageData(0, 0, w, h).data; }));
      }
      if (pending.length >= 2 * n + 2) await settle();
    }
    while (pending.length) await settle();
    if (!frames.length) return no('no frames');
    T.push(performance.now());

    // 2. one palette for the whole GIF (about 150 000 sampled pixels)
    const step = Math.max(1, Math.round(frames.length * w * h / 150000));
    const parts = frames.map(f => sample(f, step));
    const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    parts.reduce((o, p) => (all.set(p, o), o + p.length), 0);
    const palette = refinePalette(all, medianCut(all, 255), engines.kmeans);
    while (palette.length < 256) palette.push([0, 0, 0]); // index 255 = transparent

    T.push(performance.now());
    // 3. frames in parallel
    // a few frames in flight per worker (each job copies two frames into the worker)
    let done = 0, nextK = 0;
    const out = new Array(frames.length);
    const lane = async () => {
      while (nextK < frames.length) {
        checkAbort(signal);
        const k = nextK++;
        const r = await call({ palette, w, h, cur: frames[k], prev: k ? frames[k - 1] : null, delay: delayOf(k, fps) });
        out[k] = r.bytes;
        onProgress?.(0.5 + 0.5 * ++done / frames.length);
      }
    };
    await Promise.all(Array.from({ length: 2 * n }, lane));
    T.push(performance.now());
    const head = gifHeader(w, h, palette);
    return { blob: new Blob([head, ...out, Uint8Array.of(0x3b)], { type: 'image/gif' }), width: w, height: h, frames: frames.length, ms: { decode: T[1] - T[0], palette: T[2] - T[1], encode: T[3] - T[2] } };
    } finally { signal?.removeEventListener('abort', onAbort); workers.forEach(wk => wk.terminate()); }
  } catch (e) {
    if (signal?.aborted || e?.name === 'AbortError') throw new DOMException('cancelled', 'AbortError');
    console.warn('gif: falling back to ffmpeg', e);
    return no(`error: ${e?.message || e}`);
  } finally {
    input.dispose?.();
  }
}
