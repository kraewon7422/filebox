// v11: background removal off the main thread. A 1024×1024 picture in → a 1024×1024 mask (0–255) out.
// Two models (vendor/bgremove, see scripts/vendor.mjs): 'person' (ormbg) for portraits, 'object' (BiRefNet V2 lite)
// for things, animals and everything else. WebGPU when the browser has it (about 0.3 s / 3 s), else the CPU
// (about 3 s / 11 s on 8 threads).
import * as ort from '../../vendor/ort/ort.webgpu.min.mjs';

const BASE = new URL('../../vendor/', import.meta.url).href;
ort.env.wasm.wasmPaths = BASE + 'ort/';
ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(8, navigator.hardwareConcurrency || 4) : 1;
ort.env.logLevel = 'error';

const MODELS = {
  person: { file: 'person.onnx', mean: [0, 0, 0], std: [1, 1, 1], sigmoid: false },
  object: { file: 'object.onnx', mean: [0.485, 0.456, 0.406], std: [0.229, 0.224, 0.225], sigmoid: true },
};
const SIZE = 1024;
const sessions = {};

async function download(url, onProgress) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`모델을 받지 못했어요 (${r.status}).`);
  // content-length is only used for progress: a server that compresses the file sends fewer bytes than it holds
  const total = Number(r.headers.get('content-length')) || 0;
  if (!r.body) return new Uint8Array(await r.arrayBuffer());
  const chunks = [], reader = r.body.getReader();
  let at = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value); at += value.length;
    if (total) onProgress(Math.min(0.99, at / total));
  }
  onProgress(1);
  return new Uint8Array(await new Blob(chunks).arrayBuffer());
}

async function session(name, onProgress, cpu) {
  const key = name + (cpu ? ':cpu' : '');
  if (sessions[key]) return sessions[key];
  const bytes = await download(BASE + 'bgremove/' + MODELS[name].file, onProgress);
  let s = null, ep = 'wasm';
  if (self.navigator.gpu && !cpu) {
    try {
      s = await ort.InferenceSession.create(bytes, { executionProviders: ['webgpu'], graphOptimizationLevel: 'all' });
      ep = 'webgpu';
    } catch { s = null; }
  }
  s ||= await ort.InferenceSession.create(bytes, { executionProviders: ['wasm'], graphOptimizationLevel: 'all' });
  return (sessions[key] = { s, ep, bytes, key });
}

/** ImageBitmap (any size) → CHW float tensor at 1024×1024, normalised for the model */
function tensor(bitmap, m) {
  const c = new OffscreenCanvas(SIZE, SIZE), g = c.getContext('2d');
  g.fillStyle = '#fff'; // see-through parts of the picture count as white, not black
  g.fillRect(0, 0, SIZE, SIZE);
  g.imageSmoothingQuality = 'high';
  g.drawImage(bitmap, 0, 0, SIZE, SIZE);
  bitmap.close();
  const px = g.getImageData(0, 0, SIZE, SIZE).data, n = SIZE * SIZE, x = new Float32Array(3 * n);
  for (let i = 0; i < n; i++) for (let k = 0; k < 3; k++) x[k * n + i] = (px[i * 4 + k] / 255 - m.mean[k]) / m.std[k];
  return new ort.Tensor('float32', x, [1, 3, SIZE, SIZE]);
}

async function run(name, bitmap, onProgress, cpu) {
  const m = MODELS[name];
  let ss = await session(name, onProgress, cpu);
  const input = tensor(bitmap, m);
  let out;
  try {
    out = await ss.s.run({ [ss.s.inputNames[0]]: input });
  } catch (e) {
    if (ss.ep !== 'webgpu' || !ss.bytes) throw e;
    // a GPU that cannot run it after all: the CPU can
    try { await ss.s.release(); } catch { /* already broken */ }
    sessions[ss.key] = { s: await ort.InferenceSession.create(ss.bytes, { executionProviders: ['wasm'] }), ep: 'wasm', bytes: ss.bytes, key: ss.key };
    ss = sessions[ss.key];
    out = await ss.s.run({ [ss.s.inputNames[0]]: input });
  }
  ss.bytes = null; // it ran: the copy kept for a CPU fallback is no longer needed
  const y = out[ss.s.outputNames[ss.s.outputNames.length - 1]].data;
  const mask = new Uint8ClampedArray(SIZE * SIZE);
  for (let i = 0; i < mask.length; i++) {
    const v = m.sigmoid ? 1 / (1 + Math.exp(-y[i])) : y[i];
    mask[i] = Math.round(v * 255);
  }
  return { mask, ep: ss.ep };
}

self.onmessage = async ({ data: { id, model, bitmap, cpu } }) => {
  try {
    if (!MODELS[model]) throw new Error('unknown model ' + model);
    const r = await run(model, bitmap, f => self.postMessage({ id, progress: f }), cpu);
    self.postMessage({ id, ok: true, mask: r.mask, ep: r.ep }, [r.mask.buffer]);
  } catch (e) {
    self.postMessage({ id, ok: false, error: e.message || String(e) });
  }
};
