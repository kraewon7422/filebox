// Decode any photo the browser (or libheif for HEIC) can read into a canvas, and encode canvases.
export const DECODABLE = new Set(['jpg', 'png', 'webp', 'gif', 'bmp', 'avif', 'ico', 'heic', 'heif', 'svg']);

let heif = null;
async function decodeHeic(blob) {
  heif ||= import('../../vendor/libheif/libheif-bundle.mjs').then(m => m.default());
  const lib = await heif;
  const imgs = new lib.HeifDecoder().decode(new Uint8Array(await blob.arrayBuffer()));
  if (!imgs?.length) throw new Error('HEIC 사진을 읽지 못했어요.');
  const im = imgs[0];
  const w = im.get_width(), h = im.get_height();
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const g = c.getContext('2d');
  const data = g.createImageData(w, h);
  await new Promise((res, rej) => im.display(data, r => r ? res() : rej(new Error('HEIC 사진을 읽지 못했어요.'))));
  g.putImageData(data, 0, 0);
  imgs.forEach(x => x.free?.());
  return c;
}

/** → canvas with the photo drawn upright (EXIF orientation applied). maxSide downsizes huge photos. */
export async function decodeImage(blob, ext, { maxSide = 0 } = {}) {
  let src;
  if (ext === 'heic' || ext === 'heif') src = await decodeHeic(blob);
  else if (ext === 'tiff') throw new Error('TIFF는 브라우저가 열 수 없어요. 다른 프로그램에서 PNG나 JPG로 바꿔 주세요.');
  else {
    try { src = await createImageBitmap(blob, { imageOrientation: 'from-image' }); }
    catch { throw new Error('이 그림을 열지 못했어요. 파일이 손상됐을 수 있어요.'); }
  }
  const w = src.width, h = src.height;
  const k = maxSide && Math.max(w, h) > maxSide ? maxSide / Math.max(w, h) : 1;
  if (k === 1 && src instanceof HTMLCanvasElement) return src;
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w * k)); c.height = Math.max(1, Math.round(h * k));
  const g = c.getContext('2d');
  g.imageSmoothingQuality = 'high';
  g.drawImage(src, 0, 0, c.width, c.height);
  src.close?.();
  return c;
}

/** Resize keeping proportions so the longer side is `maxSide` (never enlarges). */
export function resizeCanvas(c, maxSide) {
  if (!maxSide || Math.max(c.width, c.height) <= maxSide) return c;
  // halve step by step first: one big jump looks jagged
  let cur = c;
  const k = maxSide / Math.max(c.width, c.height);
  const tw = Math.max(1, Math.round(c.width * k)), th = Math.max(1, Math.round(c.height * k));
  while (cur.width / 2 > tw) {
    const n = document.createElement('canvas');
    n.width = Math.round(cur.width / 2); n.height = Math.round(cur.height / 2);
    const g = n.getContext('2d'); g.imageSmoothingQuality = 'high'; g.drawImage(cur, 0, 0, n.width, n.height);
    cur = n;
  }
  const out = document.createElement('canvas');
  out.width = tw; out.height = th;
  const g = out.getContext('2d'); g.imageSmoothingQuality = 'high'; g.drawImage(cur, 0, 0, tw, th);
  return out;
}

export const MIME = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp', avif: 'image/avif' };

/** canvas → bytes. JPEG gets a white background (no transparency). */
export async function encodeCanvas(c, ext, quality = 0.88) {
  let src = c;
  if (ext === 'jpg') {
    src = document.createElement('canvas');
    src.width = c.width; src.height = c.height;
    const g = src.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); g.drawImage(c, 0, 0);
  }
  const blob = await new Promise(res => src.toBlob(res, MIME[ext], quality));
  if (!blob || (MIME[ext] !== 'image/png' && blob.type !== MIME[ext])) throw new Error(`이 브라우저는 ${ext.toUpperCase()}로 저장할 수 없어요.`);
  return new Uint8Array(await blob.arrayBuffer());
}

export function canvasToImageData(c) { return c.getContext('2d').getImageData(0, 0, c.width, c.height); }
export function imageDataToCanvas(im) {
  const c = document.createElement('canvas');
  c.width = im.width; c.height = im.height;
  c.getContext('2d').putImageData(im instanceof ImageData ? im : new ImageData(new Uint8ClampedArray(im.data.buffer, im.data.byteOffset, im.data.length), im.width, im.height), 0, 0);
  return c;
}

/**
 * Find the encoding that fits under `target` bytes: highest quality first, then smaller sizes.
 * Returns { bytes, quality, scale } or throws when even the smallest try is too big.
 */
export async function fitToSize(c, ext, target, { minScale = 0.15 } = {}) {
  if (ext === 'png') ext = 'jpg'; // PNG has no quality knob
  for (let scale = 1; scale >= minScale - 1e-9; scale *= 0.8) {
    const cc = scale === 1 ? c : resizeCanvas(c, Math.round(Math.max(c.width, c.height) * scale));
    let lo = 0.3, hi = 0.95, best = null;
    const first = await encodeCanvas(cc, ext, lo);
    if (first.length > target) continue; // even low quality too big at this size → shrink
    best = { bytes: first, quality: lo };
    for (let i = 0; i < 6; i++) {
      const q = (lo + hi) / 2;
      const b = await encodeCanvas(cc, ext, q);
      if (b.length <= target) { best = { bytes: b, quality: q }; lo = q; } else hi = q;
    }
    return { ...best, scale, ext, width: cc.width, height: cc.height };
  }
  throw new Error('목표 용량이 너무 작아요. 조금 더 크게 잡아 주세요.');
}
