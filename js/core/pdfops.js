// Page-level PDF operations with pdf-lib. No DOM: runs in the page, in workers and in Node tests.
// Everything takes and returns Uint8Array PDF bytes.
import { PDFDocument, degrees, rgb, StandardFonts, pushGraphicsState, popGraphicsState, setTextRenderingMode, TextRenderingMode, setCharacterSqueeze } from '../../vendor/pdf-lib/pdf-lib.esm.min.js';

export class PdfError extends Error {}

/** Load a PDF; a password-protected one gives a clear error (unlock it first). */
export async function load(bytes, { allowEncrypted = false } = {}) {
  let doc;
  try { doc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false }); }
  catch (e) { throw new PdfError(`PDF를 읽지 못했어요. 파일이 손상됐을 수 있어요 ('PDF 고치기'를 먼저 해 보세요). (${e.message.slice(0, 80)})`); }
  if (doc.isEncrypted && !allowEncrypted) throw new PdfError('암호가 걸린 PDF예요. 먼저 \'PDF 암호 풀기\'로 풀어 주세요.');
  return doc;
}

/**
 * "1-3, 5, 8-" → [0,1,2,4,7,8,…] (0-based, in the order written, duplicates kept).
 * Also: "끝" or "end" = last page, "-3" = 1-3.
 */
export function parsePages(spec, count) {
  const out = [];
  // "1 - 3" → "1-3" (spaces around a dash must not split the range)
  const tok = String(spec || '').replace(/[~∼–—]/g, '-').replace(/끝|end|last/gi, String(count)).replace(/\s*-\s*/g, '-').split(/[,;\s]+/).filter(Boolean);
  if (!tok.length) throw new PdfError('쪽 번호를 적어 주세요. 예: 1-3, 5');
  for (const t of tok) {
    if (t === '-') throw new PdfError(`'-' 앞이나 뒤에 쪽 번호를 적어 주세요. 예: 1-3`);
    const m = /^(\d*)-(\d*)$/.exec(t);
    let a, b;
    if (m) { a = m[1] ? +m[1] : 1; b = m[2] ? +m[2] : count; }
    else if (/^\d+$/.test(t)) a = b = +t;
    else throw new PdfError(`'${t}'은(는) 쪽 번호로 읽을 수 없어요. 예: 1-3, 5, 8-끝`);
    if (a < 1 || b < 1 || a > count || b > count) throw new PdfError(`이 PDF는 ${count}쪽까지 있어요 ('${t}').`);
    const step = a <= b ? 1 : -1;
    for (let i = a; i !== b + step; i += step) out.push(i - 1);
  }
  return out;
}

/** Split plan → list of page-index groups. mode: 'each' | 'every' (n pages) | 'ranges' ("1-3, 4-6" → one file per range). */
export function splitGroups(count, { mode = 'each', every = 1, ranges = '' } = {}) {
  if (mode === 'each') return Array.from({ length: count }, (_, i) => [i]);
  if (mode === 'every') {
    const n = Math.max(1, Math.floor(every));
    const g = [];
    for (let i = 0; i < count; i += n) g.push(Array.from({ length: Math.min(n, count - i) }, (_, k) => i + k));
    return g;
  }
  return String(ranges).split(/[,;]+/).map(s => s.trim()).filter(Boolean).map(r => parsePages(r, count));
}

async function copyInto(target, src, indexes) {
  const pages = await target.copyPages(src, indexes);
  return pages.map(p => target.addPage(p));
}

/**
 * Merge PDFs and images into one PDF, in the given order.
 * parts: [{ pdf: Uint8Array } | { image: Uint8Array, type: 'jpg'|'png', width, height }]
 */
export async function merge(parts, { imagePage = 'fit', margin = 0 } = {}) {
  const out = await PDFDocument.create();
  for (const p of parts) {
    if (p.pdf) {
      const src = await load(p.pdf);
      await copyInto(out, src, src.getPageIndices());
    } else await addImagePage(out, p, { pageSize: imagePage, margin });
  }
  if (!out.getPageCount()) throw new PdfError('합칠 쪽이 없어요.');
  return out.save();
}

export async function split(bytes, groups) {
  const src = await load(bytes);
  const outs = [];
  for (const g of groups) {
    const d = await PDFDocument.create();
    await copyInto(d, src, g);
    outs.push({ pages: g, bytes: await d.save() });
  }
  return outs;
}

/**
 * Rebuild a PDF from a page plan: [{ from: 0-based index, rotate: 0|90|180|270 }] — this one call does
 * reorder, delete (leave a page out), duplicate and rotate.
 */
export async function organize(bytes, plan) {
  if (!plan.length) throw new PdfError('남은 쪽이 없어요. 한 쪽은 남겨 주세요.');
  const src = await load(bytes);
  const d = await PDFDocument.create();
  const pages = await d.copyPages(src, plan.map(p => p.from));
  pages.forEach((pg, i) => {
    const r = (((pg.getRotation().angle + (plan[i].rotate || 0)) % 360) + 360) % 360;
    pg.setRotation(degrees(r));
    d.addPage(pg);
  });
  return d.save();
}

/** Page size in the orientation the reader sees it (rotation applied). */
// The visible area is the CropBox (which may be smaller than the MediaBox and need not start at 0,0).
function shownSize(page) {
  const { width, height } = page.getCropBox();
  const r = page.getRotation().angle % 180;
  return r ? { width: height, height: width } : { width, height };
}
function shownTransform(page) {
  const { x: X0, y: Y0, width: W, height: H } = page.getCropBox();
  const a = ((page.getRotation().angle % 360) + 360) % 360;
  // map shown (x, y) → page user space, and the text rotation to apply
  const at = (x, y) => ({ x: X0 + x, y: Y0 + y });
  if (a === 90) return { pt: (x, y) => at(W - y, x), rot: 90 };
  if (a === 180) return { pt: (x, y) => at(W - x, H - y), rot: 180 };
  if (a === 270) return { pt: (x, y) => at(y, H - x), rot: 270 };
  return { pt: (x, y) => at(x, y), rot: 0 };
}

async function embedTextFont(doc, fontBytes, fontkit) {
  if (fontBytes && fontkit) { doc.registerFontkit(fontkit); return doc.embedFont(fontBytes, { subset: true }); }
  return doc.embedFont(StandardFonts.Helvetica);
}

const hex = c => { const m = /^#?([0-9a-f]{6})$/i.exec(c || ''); const n = m ? parseInt(m[1], 16) : 0x333333; return rgb((n >> 16) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255); };

/**
 * Page numbers. opts: { position: 'bottom-center'|'bottom-right'|'bottom-left'|'top-center'|'top-right'|'top-left',
 *   format: '{n}' | '{n} / {total}' | '- {n} -' | '{n}쪽', start: 1, size: 10, skipFirst: false, fontBytes, fontkit }
 */
export async function pageNumbers(bytes, opts = {}) {
  const { position = 'bottom-center', format = '{n} / {total}', start = 1, size = 10, skipFirst = false, margin = 28, color = '#333333' } = opts;
  const doc = await load(bytes);
  const font = await embedTextFont(doc, opts.fontBytes, opts.fontkit);
  const pages = doc.getPages();
  const total = pages.length - (skipFirst ? 1 : 0) + start - 1;
  pages.forEach((page, i) => {
    if (skipFirst && i === 0) return;
    const n = i + start - (skipFirst ? 1 : 0);
    const text = format.replaceAll('{n}', String(n)).replaceAll('{total}', String(total));
    const { width, height } = shownSize(page);
    const tw = font.widthOfTextAtSize(text, size);
    const x = position.endsWith('left') ? margin : position.endsWith('right') ? width - margin - tw : (width - tw) / 2;
    const y = position.startsWith('top') ? height - margin - size : margin;
    const T = shownTransform(page);
    const p = T.pt(x, y);
    page.drawText(text, { x: p.x, y: p.y, size, font, color: hex(color), rotate: degrees(T.rot) });
  });
  return doc.save();
}

/**
 * Text watermark across each page. opts: { text, size, opacity (0-1), angle (deg), color, tile (repeat), fontBytes, fontkit, pages: indexes|null }
 */
export async function watermark(bytes, opts = {}) {
  const { text = '', size = 48, opacity = 0.18, angle = 35, color = '#c0392b', tile = false } = opts;
  if (!String(text).trim()) throw new PdfError('워터마크 글자를 적어 주세요.');
  const doc = await load(bytes);
  const font = await embedTextFont(doc, opts.fontBytes, opts.fontkit);
  const pages = doc.getPages();
  const only = opts.pages ? new Set(opts.pages) : null;
  pages.forEach((page, i) => {
    if (only && !only.has(i)) return;
    const { width, height } = shownSize(page);
    const T = shownTransform(page);
    const tw = font.widthOfTextAtSize(text, size);
    const rad = angle * Math.PI / 180;
    const put = (cx, cy) => {
      // anchor so the text's centre sits at (cx, cy) after rotating by `angle`
      const x = cx - (Math.cos(rad) * tw - Math.sin(rad) * size * 0.35) / 2;
      const y = cy - (Math.sin(rad) * tw + Math.cos(rad) * size * 0.35) / 2;
      const p = T.pt(x, y);
      page.drawText(text, { x: p.x, y: p.y, size, font, color: hex(color), opacity, rotate: degrees(angle + T.rot) });
    };
    if (!tile) put(width / 2, height / 2);
    else {
      const stepX = tw * 0.9 + 60, stepY = size * 3.2;
      for (let y = -height * 0.2; y < height * 1.2; y += stepY) for (let x = -width * 0.2; x < width * 1.2; x += stepX) put(x, y);
    }
  });
  return doc.save();
}

const A4 = [595.28, 841.89];
/** Add one image as a page. pageSize: 'fit' (page = image size at 96 dpi, capped) | 'A4' (fit inside, orientation follows image). */
async function addImagePage(doc, im, { pageSize = 'fit', margin = 0 } = {}) {
  const img = im.type === 'png' ? await doc.embedPng(im.image) : await doc.embedJpg(im.image);
  let pw, ph;
  if (im.size) [pw, ph] = im.size; // exact page size in pt (rasterised pages keep their original size)
  else if (pageSize === 'A4') {
    const land = img.width > img.height;
    [pw, ph] = land ? [A4[1], A4[0]] : A4;
  } else {
    // 1 px = 0.75 pt (96 dpi); keep huge photos to at most ~A3-ish
    const k = Math.min(0.75, 1190 / Math.max(img.width, img.height));
    pw = img.width * k + 2 * margin; ph = img.height * k + 2 * margin;
  }
  const s = Math.min((pw - 2 * margin) / img.width, (ph - 2 * margin) / img.height);
  const w = img.width * s, h = img.height * s;
  doc.addPage([pw, ph]).drawImage(img, { x: (pw - w) / 2, y: (ph - h) / 2, width: w, height: h });
}

/** images: [{ image: bytes, type: 'jpg'|'png', size?: [w, h] pt }] → one PDF, one image per page. */
export async function imagesToPdf(images, { pageSize = 'fit', margin = 0, title } = {}) {
  if (!images.length) throw new PdfError('그림이 없어요.');
  const doc = await PDFDocument.create();
  for (const im of images) await addImagePage(doc, im, { pageSize, margin });
  if (title) doc.setTitle(title);
  return doc.save();
}

/**
 * Stamp a PNG (e.g. a signature) on one or more pages. Box is in fractions of the shown page:
 * { x, y (top-left, 0-1 from top-left), w (width fraction) }; height follows the image's aspect.
 */
export async function stamp(bytes, png, { pages = [0], box = { x: 0.6, y: 0.8, w: 0.25 } } = {}) {
  const doc = await load(bytes);
  const img = await doc.embedPng(png);
  const all = doc.getPages();
  for (const i of pages) {
    const page = all[i];
    if (!page) throw new PdfError(`${i + 1}쪽이 없어요.`);
    const { width, height } = shownSize(page);
    const w = box.w * width, h = w * img.height / img.width;
    const x = box.x * width, yTop = box.y * height;
    const T = shownTransform(page);
    const p = T.pt(x, height - yTop - h);
    page.drawImage(img, { x: p.x, y: p.y, width: w, height: h, rotate: degrees(T.rot) });
  }
  return doc.save();
}

/** Basic facts for the UI: pages, sizes, encrypted, title. */
export async function info(bytes) {
  const doc = await load(bytes, { allowEncrypted: true });
  if (doc.isEncrypted) return { encrypted: true, pages: doc.getPageCount() };
  return {
    encrypted: false, pages: doc.getPageCount(), title: doc.getTitle() || '',
    sizes: doc.getPages().slice(0, 50).map(p => shownSize(p)),
  };
}

/**
 * Repair: pdf-lib parses the file object by object without trusting the xref table, so a wrong or
 * missing xref / startxref (half-downloaded or badly edited files) is rebuilt on save.
 * (The qpdf WASM build can't do this: its recovery path needs C++ exceptions, which are compiled out.)
 */
export async function repair(bytes) {
  let doc;
  try { doc = await PDFDocument.load(bytes, { ignoreEncryption: true, throwOnInvalidObject: false, updateMetadata: false }); }
  catch (e) { throw new PdfError(`이 PDF는 고칠 수 없을 만큼 망가졌어요. (${e.message.slice(0, 80)})`); }
  if (doc.isEncrypted) throw new PdfError('암호가 걸린 PDF예요. 먼저 \'PDF 암호 풀기\'로 풀어 주세요.');
  let pages = 0;
  try { pages = doc.getPageCount(); } catch { /* no page tree at all */ }
  if (!pages) throw new PdfError('쪽을 하나도 찾지 못했어요. 고칠 수 없어요.');
  return { bytes: await doc.save({ useObjectStreams: false }), pages };
}

/** Lossless re-save with object streams (often trims a few % off). */
export async function resave(bytes) {
  const doc = await load(bytes);
  return doc.save({ useObjectStreams: true });
}

/**
 * Image pages with an invisible text layer (what scanners call a "searchable PDF").
 * pages: [{ image, type: 'jpg'|'png', size: [wPt, hPt], words: [{ text, box: {x0,y0,x1,y1} in 0-1 fractions }] }]
 * The words can be selected, copied and searched, but are not drawn (text render mode 3).
 */
export async function searchablePdf(pages, { fontBytes, fontkit, title } = {}) {
  if (!pages.length) throw new PdfError('그림이 없어요.');
  const doc = await PDFDocument.create();
  const font = await embedTextFont(doc, fontBytes, fontkit);
  for (const p of pages) {
    const [W, H] = p.size;
    const page = doc.addPage([W, H]);
    const img = p.type === 'png' ? await doc.embedPng(p.image) : await doc.embedJpg(p.image);
    page.drawImage(img, { x: 0, y: 0, width: W, height: H });
    const words = (p.words || []).filter(w => w.text && w.text.trim());
    if (!words.length) continue;
    page.pushOperators(pushGraphicsState(), setTextRenderingMode(TextRenderingMode.Invisible));
    for (const w of words) {
      const bw = (w.box.x1 - w.box.x0) * W, bh = (w.box.y1 - w.box.y0) * H;
      if (bw <= 0 || bh <= 0) continue;
      const size = Math.max(1, bh * 0.85);
      let tw;
      try { tw = font.widthOfTextAtSize(w.text, size); } catch { continue; } // a glyph the font cannot encode
      if (!(tw > 0)) continue;
      page.pushOperators(setCharacterSqueeze(Math.max(10, Math.min(500, (bw / tw) * 100))));
      page.drawText(w.text, { x: w.box.x0 * W, y: H - w.box.y1 * H + bh * 0.18, size, font });
    }
    page.pushOperators(setCharacterSqueeze(100), popGraphicsState());
  }
  if (title) doc.setTitle(title);
  doc.setProducer('파일상자 (filebox)');
  return doc.save();
}

