// pdf.js (Mozilla) for drawing PDF pages: thumbnails, rasterising (compress, grayscale), page → image, text.
import { PasswordError } from '../core/zip.js';

let lib = null;
const V = new URL('../../vendor/pdfjs/', import.meta.url);
async function pdfjs() {
  lib ||= import(new URL('pdf.min.mjs', V).href).then(m => {
    m.GlobalWorkerOptions.workerSrc = new URL('pdf.worker.min.mjs', V).href;
    return m;
  });
  return lib;
}

/** Free a document opened with openPdf (also stops its worker work). */
export const closePdf = doc => doc?.loadingTask?.destroy?.();

/** Open for drawing. A copy of the bytes is handed to pdf.js (it detaches its buffer). */
export async function openPdf(bytes, password) {
  const m = await pdfjs();
  let task;
  try {
    task = m.getDocument({
      data: bytes.slice(), password, cMapUrl: new URL('cmaps/', V).href, cMapPacked: true,
      standardFontDataUrl: new URL('standard_fonts/', V).href, verbosity: 0,
    });
    return await task.promise;
  } catch (e) {
    task?.destroy();
    if (e?.name === 'PasswordException') throw new PasswordError(e.code === 2 ? '암호가 틀렸어요.' : '암호가 걸린 PDF예요.');
    throw new Error(`PDF를 열지 못했어요: ${e.message}`);
  }
}

/** Draw page n (1-based) at `scale` (1 = 72 dpi) → canvas. Optional maxSide caps huge pages. */
export async function renderPage(doc, n, { scale = 1, maxSide = 6000, background = '#ffffff' } = {}) {
  const page = await doc.getPage(n);
  let vp = page.getViewport({ scale });
  const k = Math.min(1, maxSide / Math.max(vp.width, vp.height));
  if (k < 1) vp = page.getViewport({ scale: scale * k });
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(vp.width)); c.height = Math.max(1, Math.round(vp.height));
  const g = c.getContext('2d');
  g.fillStyle = background; g.fillRect(0, 0, c.width, c.height);
  await page.render({ canvasContext: g, viewport: vp, canvas: c }).promise;
  const base = page.getViewport({ scale: 1 });
  page.cleanup();
  return { canvas: c, size: [base.width, base.height] };
}

export function toGray(canvas) {
  const g = canvas.getContext('2d');
  const im = g.getImageData(0, 0, canvas.width, canvas.height);
  const d = im.data;
  for (let i = 0; i < d.length; i += 4) d[i] = d[i + 1] = d[i + 2] = (d[i] * 299 + d[i + 1] * 587 + d[i + 2] * 114) / 1000;
  g.putImageData(im, 0, 0);
  return canvas;
}

export const canvasBlob = (canvas, type = 'image/jpeg', quality = 0.85) =>
  new Promise((res, rej) => canvas.toBlob(b => b ? res(b) : rej(new Error('그림으로 바꾸지 못했어요.')), type, quality));
export const canvasBytes = async (canvas, type, quality) => new Uint8Array(await (await canvasBlob(canvas, type, quality)).arrayBuffer());

/** All text, page by page (for PDF → TXT). */
export async function pdfText(bytes, onPage) {
  const doc = await openPdf(bytes);
  const pages = [];
  try {
  for (let i = 1; i <= doc.numPages; i++) {
    const tc = await (await doc.getPage(i)).getTextContent();
    let line = '', out = [], lastY = null;
    for (const it of tc.items) {
      const y = it.transform?.[5];
      if (lastY !== null && Math.abs(y - lastY) > 2) { out.push(line); line = ''; }
      line += it.str;
      if (it.hasEOL) { out.push(line); line = ''; lastY = null; continue; }
      lastY = y;
    }
    if (line) out.push(line);
    pages.push(out.join('\n'));
    onPage?.(i, doc.numPages);
  }
  } finally { closePdf(doc); }
  return pages;
}

/**
 * Text of page n with where each piece sits, in fractions of the shown page (0-1, top-left origin):
 * { text, segs: [{ start, end, box: {x0, y0, x1, y1} }] }. Horizontal text only; good enough to find
 * and cover personal information. Lines are joined with "\n".
 */
export async function pageTextSegments(doc, n) {
  const m = await pdfjs();
  const page = await doc.getPage(n);
  const vp = page.getViewport({ scale: 1 });
  const tc = await page.getTextContent();
  let text = '', lastY = null;
  const segs = [];
  for (const it of tc.items) {
    if (typeof it.str !== 'string') continue;
    const tx = m.Util.transform(vp.transform, it.transform);
    const x = tx[4], y = tx[5];
    const fh = Math.hypot(tx[2], tx[3]) || it.height || 10;
    if (lastY !== null && Math.abs(y - lastY) > fh * 0.5 && !text.endsWith('\n')) text += '\n';
    if (it.str) {
      const w = (it.width || 0) * vp.scale || fh * 0.6 * it.str.length;
      // rotated or vertical text: the box is the bounding box of the item's four corners, and a find in it
      // covers the whole item (letters do not run left to right there)
      const rot = Math.abs(tx[1]) > fh * 0.05 || Math.abs(tx[2]) > fh * 0.05;
      let box;
      if (rot) {
        const ux = tx[0] / (Math.hypot(tx[0], tx[1]) || 1), uy = tx[1] / (Math.hypot(tx[0], tx[1]) || 1); // along the text
        const vx = -tx[2] / (Math.hypot(tx[2], tx[3]) || 1), vy = -tx[3] / (Math.hypot(tx[2], tx[3]) || 1); // up
        const pts = [[0, -0.25], [w, -0.25], [0, 1], [w, 1]].map(([a, b]) => [x + ux * a + vx * fh * b, y + uy * a + vy * fh * b]);
        const xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
        box = { x0: Math.min(...xs) / vp.width, y0: Math.min(...ys) / vp.height, x1: Math.max(...xs) / vp.width, y1: Math.max(...ys) / vp.height };
      } else {
        box = { x0: x / vp.width, y0: (y - fh) / vp.height, x1: (x + w) / vp.width, y1: (y + fh * 0.25) / vp.height };
      }
      // text wholly outside the visible page is never shown: leave it out (and out of any new text layer)
      if (box.x1 > 0 && box.y1 > 0 && box.x0 < 1 && box.y0 < 1) {
        segs.push({ start: text.length, end: text.length + it.str.length, box, rot });
      }
      text += it.str;
    }
    lastY = y;
    if (it.hasEOL) { text += '\n'; lastY = null; }
  }
  page.cleanup();
  return { text, segs };
}

