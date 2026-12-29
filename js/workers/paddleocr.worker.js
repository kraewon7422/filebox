// v15: accurate text recognition off the main thread: PaddleOCR PP-OCRv5 (text finder + Korean reader, vendor/
// paddleocr, Apache-2.0) on onnxruntime-web. A page (ImageBitmap) in → lines with words and boxes out, in reading
// order. The math is in js/core/paddle.js; the steps follow RapidOCR (see there).
import * as ort from '../../vendor/ort/ort.webgpu.min.mjs';
import { detSize, detBoxes, recWidth, ctcDecode, wordBoxes, bounds, readingOrder, lineGaps, spaceRule, joinSpaced, upright } from '../core/paddle.js';

const BASE = new URL('../../vendor/', import.meta.url).href;
ort.env.wasm.wasmPaths = BASE + 'ort/';
ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(8, navigator.hardwareConcurrency || 4) : 1;
ort.env.logLevel = 'error';

const BATCH = 8;
// lines read with less mean confidence are dropped. RapidOCR uses 0.5; lower here on purpose so faint lines (light
// grey print, shadow) are kept: a searchable layer and redaction would rather have a doubtful line than lose one
const MIN_CONF = 0.3;
let models = null;

async function download(url, onFraction) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`글자 인식 모델을 받지 못했어요 (${r.status}).`);
  const total = Number(r.headers.get('content-length')) || 0;
  if (!r.body) return new Uint8Array(await r.arrayBuffer());
  const chunks = [], reader = r.body.getReader();
  let at = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value); at += value.length;
    if (total) onFraction(Math.min(1, at / total));
  }
  return new Uint8Array(await new Blob(chunks).arrayBuffer());
}

function load(onProgress) {
  models ||= (async () => {
    // download progress is shown as the first tenth of the first page: both files together (4.8 + 13.5 MB), so
    // the number only goes up while they arrive side by side
    const got = [0, 0], show = () => onProgress(0.1 * (0.26 * got[0] + 0.74 * got[1]));
    const [det, rec, keys] = await Promise.all([
      download(BASE + 'paddleocr/det.onnx', f => { got[0] = f; show(); }),
      download(BASE + 'paddleocr/rec.onnx', f => { got[1] = f; show(); }),
      fetch(BASE + 'paddleocr/keys.txt').then(r => { if (!r.ok) throw new Error(`글자 목록을 받지 못했어요 (${r.status}).`); return r.text(); }),
    ]);
    const opts = { executionProviders: ['wasm'], graphOptimizationLevel: 'all' };
    const [d, r] = await Promise.all([ort.InferenceSession.create(det, opts), ort.InferenceSession.create(rec, opts)]);
    const list = keys.split('\n');
    if (list[list.length - 1] === '') list.pop();
    return { det: d, rec: r, keys: list };
  })();
  models.catch(() => { models = null; }); // a failed download may work next time
  return models;
}

/** BGR planes normalised to [-1, 1] (RapidOCR: x / 255, minus 0.5, over 0.5), written at `off` in `out` */
function planes(px, n, out, off, stride = n) {
  for (let i = 0; i < n; i++) {
    out[off + i] = px[i * 4 + 2] / 127.5 - 1;
    out[off + stride + i] = px[i * 4 + 1] / 127.5 - 1;
    out[off + 2 * stride + i] = px[i * 4] / 127.5 - 1;
  }
}

async function find(m, bitmap) {
  const [W, H] = detSize(bitmap.width, bitmap.height);
  const c = new OffscreenCanvas(W, H), g = c.getContext('2d', { willReadFrequently: true });
  g.fillStyle = '#fff'; g.fillRect(0, 0, W, H);
  g.imageSmoothingQuality = 'high';
  g.drawImage(bitmap, 0, 0, W, H);
  const x = new Float32Array(3 * W * H);
  planes(g.getImageData(0, 0, W, H).data, W * H, x, 0);
  const out = await m.det.run({ [m.det.inputNames[0]]: new ort.Tensor('float32', x, [1, 3, H, W]) });
  const y = out[m.det.outputNames[0]];
  return detBoxes(y.data, y.dims[3], y.dims[2], bitmap.width, bitmap.height);
}

/** one batch of boxes, each cut out straight and scaled to 48 px high, read; → [{ ...box, text, conf, words }] */
async function read(m, bitmap, boxes, opts) {
  const imgW = recWidth(boxes);
  const n = boxes.length, plane = 48 * imgW;
  const x = new Float32Array(n * 3 * plane); // zeros = padding, as RapidOCR
  const c = new OffscreenCanvas(imgW, 48), g = c.getContext('2d', { willReadFrequently: true });
  g.imageSmoothingQuality = 'high';
  const scales = [], crops = [];
  boxes.forEach((b, k) => {
    const rw = Math.max(1, Math.min(imgW, Math.ceil(48 * b.w / Math.max(1, b.h))));
    scales.push(rw / b.w);
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.fillStyle = '#fff'; g.fillRect(0, 0, imgW, 48);
    g.scale(rw / b.w, 48 / b.h);
    g.translate(b.w / 2, b.h / 2);
    g.rotate(-b.angle);
    g.translate(-b.cx, -b.cy);
    g.drawImage(bitmap, 0, 0);
    const px = g.getImageData(0, 0, rw, 48).data;
    const grey = new Uint8Array(rw * 48);
    for (let i = 0; i < grey.length; i++) grey[i] = (px[i * 4] * 77 + px[i * 4 + 1] * 150 + px[i * 4 + 2] * 29) >> 8;
    crops.push({ grey, rw });
    // the read part is rw wide; write it row by row into the imgW-wide planes
    for (let row = 0; row < 48; row++) {
      const src = px.subarray(row * rw * 4, (row + 1) * rw * 4);
      planes(src, rw, x, k * 3 * plane + row * imgW, plane);
    }
  });
  const out = await m.rec.run({ [m.rec.inputNames[0]]: new ort.Tensor('float32', x, [n, 3, 48, imgW]) });
  const y = out[m.rec.outputNames[0]];
  const [, T, C] = y.dims;
  if (C !== m.keys.length + 2) throw new Error(`글자 목록이 모델과 맞지 않아요 (${C} / ${m.keys.length + 2}).`);
  return boxes.map((b, k) => {
    const d = ctcDecode(y.data.subarray(k * T * C, (k + 1) * T * C), T, C, m.keys);
    if (!d.text.trim() || d.conf < MIN_CONF) return null;
    // spaces: measured in the picture and decided per line (core/paddle.js lineGaps, spaceRule), the reader's own
    // spaces counting as a hint; opts.space 'model' keeps only the reader's (bench)
    const chars = [], modelSpace = [];
    [...d.text].forEach((ch, i) => { if (ch === ' ') { if (chars.length) modelSpace[chars.length] = true; } else chars.push({ ch, step: d.steps[i] }); });
    const gaps = opts.space === 'model' ? null : lineGaps(chars, crops[k].grey, crops[k].rw, 48, imgW / T);
    const sp = joinSpaced(chars, gaps ? spaceRule(gaps, modelSpace, opts.rule) : chars.map((_, n) => !!modelSpace[n]));
    const line = { ...b, text: sp.text };
    return { rect: { cx: b.cx, cy: b.cy, w: b.w, h: b.h, angle: b.angle, coreW: b.coreW, coreH: b.coreH }, ...(opts.debug && gaps ? { dbg: { chars: chars.map(c => c.ch).join(''), gaps: gaps.slice(1), model: chars.map((_, n) => !!modelSpace[n]) } } : {}), text: sp.text, conf: d.conf * 100, box: bounds(b), words: wordBoxes(line, { steps: sp.steps, stepW: imgW / T, scale: scales[k], conf: d.conf }) };
  });
}

async function recognize(bitmap, onProgress, opts) {
  const m = await load(onProgress);
  const t0 = performance.now();
  const boxes = (await find(m, bitmap)).map(upright);
  onProgress(0.2);
  // read in batches of similar shape (less padding), as RapidOCR
  const order = boxes.map((_, i) => i).sort((a, b) => boxes[a].w / boxes[a].h - boxes[b].w / boxes[b].h);
  const lines = new Array(boxes.length).fill(null);
  for (let s = 0; s < order.length; s += BATCH) {
    const idx = order.slice(s, s + BATCH);
    const got = await read(m, bitmap, idx.map(i => boxes[i]), opts);
    idx.forEach((i, k) => { lines[i] = got[k]; });
    onProgress(0.2 + 0.8 * Math.min(1, (s + BATCH) / order.length));
  }
  const kept = lines.filter(Boolean);
  const ordered = readingOrder(kept.map(l => l.rect)).map(i => kept[i]);
  for (const l of ordered) delete l.rect;
  return { lines: ordered, ms: performance.now() - t0 };
}

self.onmessage = async ({ data: { id, bitmap, opts = {} } }) => {
  try {
    const r = await recognize(bitmap, f => self.postMessage({ id, progress: f }), { space: 'geo', ...opts });
    self.postMessage({ id, ok: true, ...r });
  } catch (e) {
    self.postMessage({ id, ok: false, error: e.message || String(e) });
  } finally {
    bitmap.close?.();
  }
};
