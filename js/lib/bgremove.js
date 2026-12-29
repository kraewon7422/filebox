// v11: main-thread client for the background-removal worker (one worker; models stay loaded between pictures).
// v15: and freed two minutes after the last picture, or at once when another heavy engine starts (lib/engines.js):
// the models hold up to 2.5 GB on the graphics card.
import { register, claim } from './engines.js';

const IDLE_MS = 120_000;
let worker = null, seq = 0, idleTimer = null;
const pending = new Map();
register('bgremove', () => { if (!pending.size) abort(); }, () => pending.size > 0);
const settle = () => { if (!pending.size) { clearTimeout(idleTimer); idleTimer = setTimeout(() => { if (!pending.size) abort(); }, IDLE_MS); } };

function getWorker() {
  if (worker) return worker;
  worker = new Worker(new URL('../workers/bgremove.worker.js', import.meta.url), { type: 'module' });
  worker.onmessage = ({ data }) => {
    const p = pending.get(data.id);
    if (!p) return;
    if ('progress' in data) { p.onProgress?.(data.progress); return; }
    pending.delete(data.id);
    settle();
    if (data.ok) { p.resolve(data); return; }
    p.reject(new Error(data.error));
    // a failed run may leave a broken engine (GPU lost, out of memory): start clean next time
    if (!pending.size) { worker.terminate(); worker = null; }
  };
  worker.onerror = e => {
    for (const p of pending.values()) p.reject(new Error(`배경 지우기 엔진 오류: ${e.message || '불러오지 못했어요'}`));
    pending.clear();
    worker = null;
  };
  return worker;
}

/** picture (ImageBitmap) → { mask: Uint8ClampedArray 1024×1024, ep: 'webgpu' | 'wasm' } */
export function maskOf(model, bitmap, onProgress) {
  clearTimeout(idleTimer);
  claim('bgremove');
  return new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject, onProgress });
    // cpu: tests set window.filebox.bgCpu to check the path phones without WebGPU take
    getWorker().postMessage({ id, model, bitmap, cpu: !!globalThis.filebox?.bgCpu }, [bitmap]);
  });
}

/** Stop: end the worker (the next use starts a new one and loads the model again). */
export function abort() {
  clearTimeout(idleTimer);
  if (!worker) return;
  worker.terminate(); worker = null;
  for (const p of pending.values()) p.reject(new Error('멈췄어요.'));
  pending.clear();
}

export const MASK_SIZE = 1024;
