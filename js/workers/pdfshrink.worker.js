// v9.1: PDF size reduction off the main thread. Photos are decoded, scaled and re-encoded with the
// browser's own image codecs (OffscreenCanvas); everything else in the PDF stays as it was.
import { shrinkPdf, withoutExif } from '../core/pdfshrink.js';

/**
 * Area-average downscale (each output pixel = the mean of the source pixels it covers, partial pixels
 * weighted). The browser's own "high quality" resize samples too few pixels when shrinking a lot, which
 * aliases fine detail and noise: a worse picture and a bigger JPEG.
 */
export function resizeArea(src, w, h, nw, nh) {
  const sx = w / nw, sy = h / nh;
  // horizontal pass → Float32 rows of nw pixels
  const tmp = new Float32Array(nw * h * 3);
  for (let x = 0; x < nw; x++) {
    const a = x * sx, b = a + sx;
    const i0 = Math.floor(a), i1 = Math.min(w, Math.ceil(b));
    for (let y = 0; y < h; y++) {
      let r = 0, g = 0, bl = 0;
      const row = y * w;
      for (let i = i0; i < i1; i++) {
        const wt = Math.min(b, i + 1) - Math.max(a, i);
        const p = (row + i) * 4;
        r += src[p] * wt; g += src[p + 1] * wt; bl += src[p + 2] * wt;
      }
      const o = (y * nw + x) * 3;
      tmp[o] = r / sx; tmp[o + 1] = g / sx; tmp[o + 2] = bl / sx;
    }
  }
  const out = new Uint8ClampedArray(nw * nh * 4);
  for (let y = 0; y < nh; y++) {
    const a = y * sy, b = a + sy;
    const j0 = Math.floor(a), j1 = Math.min(h, Math.ceil(b));
    for (let x = 0; x < nw; x++) {
      let r = 0, g = 0, bl = 0;
      for (let j = j0; j < j1; j++) {
        const wt = Math.min(b, j + 1) - Math.max(a, j);
        const p = (j * nw + x) * 3;
        r += tmp[p] * wt; g += tmp[p + 1] * wt; bl += tmp[p + 2] * wt;
      }
      const o = (y * nw + x) * 4;
      out[o] = r / sy; out[o + 1] = g / sy; out[o + 2] = bl / sy; out[o + 3] = 255;
    }
  }
  return out;
}

async function pixels(src, w, h) {
  if (src.jpeg) {
    const bmp = await createImageBitmap(new Blob([withoutExif(src.jpeg)], { type: 'image/jpeg' }), { imageOrientation: 'none', colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
    // anything but the size the PDF says (a turned photo, a broken file): leave this image alone
    if (bmp.width !== w || bmp.height !== h) { bmp.close(); throw new Error(`decoded ${bmp.width}×${bmp.height}, PDF says ${w}×${h}`); }
    const c = new OffscreenCanvas(bmp.width, bmp.height);
    const g = c.getContext('2d', { willReadFrequently: true });
    g.drawImage(bmp, 0, 0);
    bmp.close();
    const d = g.getImageData(0, 0, c.width, c.height);
    c.width = c.height = 0;
    return { data: d.data, w: d.width, h: d.height };
  }
  const n = w * h, rgba = new Uint8ClampedArray(n * 4), s = src.raw;
  if (src.channels === 3) for (let i = 0, j = 0; i < n; i++, j += 3) { rgba[i * 4] = s[j]; rgba[i * 4 + 1] = s[j + 1]; rgba[i * 4 + 2] = s[j + 2]; rgba[i * 4 + 3] = 255; }
  else for (let i = 0; i < n; i++) { rgba[i * 4] = rgba[i * 4 + 1] = rgba[i * 4 + 2] = s[i]; rgba[i * 4 + 3] = 255; }
  return { data: rgba, w, h };
}

const codec = {
  async encode(src, w, h, nw, nh, quality, gray) {
    const px = await pixels(src, w, h);
    let data = px.data;
    if (nw !== px.w || nh !== px.h) data = resizeArea(px.data, px.w, px.h, nw, nh);
    if (gray) for (let i = 0; i < data.length; i += 4) { const v = (data[i] * 77 + data[i + 1] * 150 + data[i + 2] * 29) >> 8; data[i] = data[i + 1] = data[i + 2] = v; }
    const c = new OffscreenCanvas(nw, nh);
    c.getContext('2d').putImageData(new ImageData(data, nw, nh), 0, 0);
    const blob = await c.convertToBlob({ type: 'image/jpeg', quality });
    c.width = c.height = 0;
    return new Uint8Array(await blob.arrayBuffer());
  },
};

self.onmessage = async ({ data: { id, bytes, params } }) => {
  try {
    const r = await shrinkPdf(bytes, { ...params, codec, onProgress: n => self.postMessage({ id, progress: n }) });
    self.postMessage({ id, ok: true, result: r }, r ? [r.bytes.buffer] : []);
  } catch (e) {
    self.postMessage({ id, ok: false, error: e.message || String(e) });
  }
};
