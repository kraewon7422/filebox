// v4: text recognition (OCR) and personal-information redaction.
//
// Redaction really removes the information. Every page is redrawn as a picture with black boxes, so no
// original text, form field, comment or vector content survives. The new invisible text layer is read back
// from that picture with OCR, so it holds only what can be seen (no hidden or white text from the original).
// Before anything is saved the covered values are looked for again, in the OCR of the painted page and in the
// finished file's text; if one is still there the tool stops with an error instead of handing out the file.
import { defineOp, defineAnnotator, all, isExt, checkCancel } from './registry.js';
import { findPii, findRepeats, maskText, core } from '../core/pii.js';
import * as P from '../core/pdfops.js';
import { splitName, withExt } from '../core/bytes.js';
import { h, toast, raw, readText } from '../ui.js';
import { t } from '../i18n.js';
import { koreanFont } from './pdf.js';

const IMG = ['jpg', 'png', 'webp', 'gif', 'bmp', 'avif', 'heic'];
const TXT = ['txt', 'md', 'csv', 'tsv', 'json', 'xml', 'html', 'srt', 'vtt', 'smi', 'ics', 'vcf'];
const isPdf = isExt('pdf');
const isImg = it => IMG.includes(it.det?.ext);
const isTxt = it => it.det?.kind === 'text' || TXT.includes(it.det?.ext);
const stem = it => splitName(it.name).stem;
const lazy = { pdfjs: () => import('../lib/pdfjs.js'), images: () => import('../lib/images.js'), ocr: () => import('../lib/ocr.js') };

const OCR_DPI = 300;  // pages are read (and painted) at 300 dpi
const OUT_DPI = 150;  // and saved at 150 dpi
const MAX_SIDE = 4200;
const MAX_PAGES = 200;
const MAX_TEXT = 20 * 2 ** 20;
const KIND_SETS = { all: null, numbers: new Set(['rrn', 'phone', 'card', 'passport', 'license', 'account', 'email', 'birth']) };

/* ───────── pages, words, boxes ───────── */

/** Pages of an item: [{ n, size:[wPt,hPt], draw(dpi) → canvas }] (drawn again when needed, to save memory). */
async function pagesOf(it, pageSpec) {
  if (isImg(it)) {
    const I = await lazy.images();
    const probe = await I.decodeImage(it.blob, it.det.ext, { maxSide: MAX_SIDE });
    const size = [probe.width * 72 / OUT_DPI, probe.height * 72 / OUT_DPI];
    probe.width = probe.height = 0;
    return { pages: [{ n: 1, size, draw: () => I.decodeImage(it.blob, it.det.ext, { maxSide: MAX_SIDE }) }], close: () => {} };
  }
  const J = await lazy.pdfjs();
  const doc = await J.openPdf(new Uint8Array(await it.blob.arrayBuffer()));
  try {
    const list = pageSpec?.trim() ? P.parsePages(pageSpec, doc.numPages).map(i => i + 1) : Array.from({ length: doc.numPages }, (_, i) => i + 1);
    if (list.length > MAX_PAGES) throw new Error(t('{0}: 쪽이 {1}개예요. 쪽 범위를 {2}쪽 이하로 좁혀 주세요.', { 0: it.name, 1: list.length, 2: MAX_PAGES }));
    const pages = [];
    for (const n of list) {
      const pg = await doc.getPage(n);
      const vp = pg.getViewport({ scale: 1 });
      pg.cleanup();
      pages.push({ n, size: [vp.width, vp.height], doc,
        draw: dpi => J.renderPage(doc, n, { scale: dpi / 72, maxSide: MAX_SIDE }).then(r => r.canvas) });
    }
    return { pages, doc, close: () => J.closePdf(doc) };
  } catch (e) { J.closePdf(doc); throw e; }
}

/** OCR words of a canvas → { text, segs } with boxes as 0-1 fractions, lines joined by "\n". */
// `both`: also every line of each raw reading (Korean-only and Korean+English). For finding and checking personal
// details: a value one reading lost in the fusion is still searched; overlapping finds are merged later.
const warnedJobs = new WeakSet(); // jobs (ctx) already told that the accurate engine could not be used
async function ocrSegments(canvas, ctx, label, { both = false, engine } = {}) {
  const O = await lazy.ocr();
  const twoEngines = both && O.ocrOptions.redactPaddle !== false;
  // with two engines the label runs 0-50% for the first and 50-100% for the second, never back to 0
  const prog = (from, span) => p => ctx?.progress?.(null, `${label} ${Math.round((from + span * p) * 100)}%`);
  const onProgress = twoEngines ? prog(0, 0.5) : prog(0, 1);
  const r = await O.recognize(canvas, { signal: ctx?.signal, onProgress, engine: both ? 'tesseract' : engine });
  let lines = both ? [...r.lines, ...(r.raw?.ko || []), ...(r.raw?.mix || [])] : r.lines;
  // v15: redaction must not miss what either engine sees: the accurate engine reads the page too, and its lines
  // are searched as well. If it cannot load (offline before its first use), the Tesseract readings still stand.
  if (twoEngines) {
    try {
      const p = await O.recognize(canvas, { signal: ctx?.signal, onProgress: prog(0.5, 0.5), engine: 'paddle' });
      lines = [...lines, ...p.lines];
    } catch (e) {
      if (e?.name === 'AbortError') throw e;
      if (ctx && !warnedJobs.has(ctx)) { warnedJobs.add(ctx); ctx.log?.(t('정확한 글자 인식 엔진을 쓰지 못해 기본 엔진으로만 찾았어요: {0}', { 0: e.message })); }
    }
  }
  let text = '';
  const segs = [];
  for (const [li, l] of lines.entries()) {
    if (li) text += '\n';
    for (const [wi, w] of l.words.entries()) {
      if (wi) text += ' ';
      // finding values to paint over: the accurate engine's wider box that covers whole glyphs; a text layer keeps
      // the snug box, whose gaps a PDF reader turns into spaces
      const bx = (both && w.cover) || w.box;
      segs.push({ start: text.length, end: text.length + w.text.length, src: 'ocr', fused: li < r.lines.length,
        box: { x0: bx.x0 / canvas.width, y0: bx.y0 / canvas.height, x1: bx.x1 / canvas.width, y1: bx.y1 / canvas.height } });
      text += w.text;
    }
  }
  return { text, segs };
}
// (segs carry `fused`: true for the fused reading, the one a text layer is built from)

/**
 * Text and positions of one page: a PDF's own text (exact characters) AND the OCR of the drawn page (what can
 * be seen: pictures, form fields, comments, outlined text, and true letter positions). Finds in either are
 * covered, so a box placed a little off by one reading is caught by the other.
 */
async function readPage(it, page, ctx, label) {
  let own = null;
  if (isPdf(it)) {
    const J = await lazy.pdfjs();
    own = await J.pageTextSegments(page.doc, page.n);
  }
  const c = await page.draw(OCR_DPI);
  try {
    const o = await ocrSegments(c, ctx, label, { both: true });
    if (!own?.text.trim()) return o;
    const shift = own.text.length + 1;
    return { text: `${own.text}\n${o.text}`, segs: [...own.segs, ...o.segs.map(s => ({ ...s, start: s.start + shift, end: s.end + shift }))] };
  } finally { c.width = c.height = 0; }
}

/**
 * Where character i of `str` starts, as a fraction of its width. Measured with a Korean font, so a Hangul
 * syllable counts about three times a colon or a space (equal widths put boxes a letter off).
 */
let measureCtx = null;
function charEdges(str) {
  measureCtx ||= Object.assign(document.createElement('canvas').getContext('2d'), { font: '40px Pretendard, "Malgun Gothic", sans-serif' });
  const edges = [0];
  for (let i = 1; i <= str.length; i++) edges.push(measureCtx.measureText(str.slice(0, i)).width);
  const total = edges[str.length] || 1;
  return edges.map(x => x / total);
}

/**
 * Boxes (0-1) covering characters [start, end): a piece of each text segment it touches. A piece that is not
 * the whole segment is widened by half a letter on each side, because the real font is not the one measured;
 * rotated text is covered whole.
 */
function boxesFor(hit, segs, text) {
  const out = [];
  for (const s of segs) {
    if (s.end <= hit.start || s.start >= hit.end) continue;
    const len = Math.max(1, s.end - s.start);
    const ia = Math.max(hit.start, s.start) - s.start, ib = Math.min(hit.end, s.end) - s.start;
    if (s.rot || (ia === 0 && ib === len)) { out.push({ ...s.box }); continue; }
    const e = text && typeof document !== 'undefined' ? charEdges(text.slice(s.start, s.end)) : null;
    const a = e ? e[ia] : ia / len, b = e ? e[ib] : ib / len;
    const w = s.box.x1 - s.box.x0, pad = w / len / 2;
    out.push({ x0: Math.max(s.box.x0, s.box.x0 + w * a - (ia ? pad : 0)), y0: s.box.y0,
      x1: Math.min(s.box.x1, s.box.x0 + w * b + (ib < len ? pad : 0)), y1: s.box.y1 });
  }
  return out;
}
const overlaps = (a, b) => a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;
/** share of the smaller box (or, with `larger`, of the larger one) that the two boxes have in common, 0..1 */
const shared = (a, b, larger = false) => {
  const i = Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0)) * Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0));
  const A = (a.x1 - a.x0) * (a.y1 - a.y0), B = (b.x1 - b.x0) * (b.y1 - b.y0);
  return i / Math.max(1e-12, larger ? Math.max(A, B) : Math.min(A, B));
};

/** Paint boxes (0-1 fractions, padded a little) on a canvas. */
function paint(canvas, boxes, color = '#000') {
  const g = canvas.getContext('2d');
  g.fillStyle = color;
  const pad = Math.max(2, canvas.width / 600);
  for (const b of boxes) g.fillRect(b.x0 * canvas.width - pad, b.y0 * canvas.height - pad, (b.x1 - b.x0) * canvas.width + 2 * pad, (b.y1 - b.y0) * canvas.height + 2 * pad);
}

/**
 * Find what to cover. Returns { pages: [{ page, read, finds }], groups } where every find belongs to a group of
 * the same value: ticking a value off in the review keeps every copy of it, ticking it on covers every copy.
 */
async function analyse(it, src, params, ctx) {
  const kinds = KIND_SETS[params.scope] ?? null;
  const pages = [];
  for (const [i, page] of src.pages.entries()) {
    checkCancel(ctx?.signal);
    const label = src.pages.length > 1 ? t('{0}: {1}/{2}쪽', { 0: it.name, 1: i + 1, 2: src.pages.length }) : it.name;
    ctx?.progress?.(i / src.pages.length, label);
    const read = await readPage(it, page, ctx, label);
    pages.push({ page, read, hits: findPii(read.text, { kinds }) });
  }
  return group(pages);
}

function group(pages) {
  const groups = new Map();
  const groupOf = (text, kind, label) => {
    const key = core(text);
    if (!groups.has(key)) groups.set(key, { key, kind, label, text, on: true, count: 0 });
    return groups.get(key);
  };
  for (const p of pages) for (const hit of p.hits) groupOf(hit.text, hit.kind, hit.label);
  const values = [...groups.values()].map(g => g.text);
  for (const p of pages) {
    const ranges = [...p.hits];
    // the same value anywhere else on any page (often written again without its label)
    for (const r of findRepeats(p.read.text, values)) {
      if (ranges.some(x => x.start <= r.start && r.end <= x.end)) continue; // overlapping ones are kept: boxes may overlap
      const g = groups.get(core(r.value));
      ranges.push({ kind: g.kind, label: g.label, start: r.start, end: r.end, text: r.text });
    }
    // the PDF text and the OCR find the same place twice: one place, both boxes kept (they cover each other's slips)
    p.finds = [];
    for (const r of ranges) {
      const f = { group: groupOf(r.text, r.kind, r.label), text: r.text, boxes: boxesFor(r, p.read.segs, p.read.text) };
      if (!f.boxes.length) continue;
      // (two readings that spell one spot differently stay two finds: each spelling must be hidden everywhere,
      // file name included)
      const same = p.finds.find(k => k.group === f.group && k.boxes.some(b => f.boxes.some(c => overlaps(b, c))));
      if (same) {
        for (const c of f.boxes) {
          const twin = same.boxes.find(b => shared(b, c, true) > 0.9); // a copy of a kept box: widen it, do not stack
          if (twin) Object.assign(twin, { x0: Math.min(twin.x0, c.x0), y0: Math.min(twin.y0, c.y0), x1: Math.max(twin.x1, c.x1), y1: Math.max(twin.y1, c.y1) });
          else same.boxes.push(c);
        }
      } else p.finds.push(f);
    }
    // a repeat spelled differently ("홍 길 동") has the same core, so it joins the group of the value it repeats
    for (const f of p.finds) f.group.count++;
    delete p.hits;
  }
  return { pages, groups: [...groups.values()].filter(g => g.count) };
}

const boxesOn = (p, extra = [], on = null) => [...p.finds.filter(f => (on ? on.has(f.group) : f.group.on)).flatMap(f => f.boxes), ...extra];

/** File name for the result, with any covered value in it starred out ("홍길동_이력서" → "***_이력서"). */
function safeStem(name, covered) {
  let s = maskText(name, findPii(name));
  for (const r of findRepeats(s, covered).sort((a, b) => b.start - a.start)) s = s.slice(0, r.start) + '*'.repeat(r.end - r.start) + s.slice(r.end);
  return s;
}

/** Covered values that can still be read in `text` (same spelling rules as the covering, never across lines). */
const leftIn = (text, covered, min) => [...new Set(findRepeats(text, covered.filter(v => core(v).length >= min)).map(r => core(r.value)))];

/** Merge overlapping ranges (for masking text, where they must not overlap). */
function mergeRanges(text, list) {
  const out = [];
  for (const r of [...list].sort((a, b) => a.start - b.start || b.end - a.end)) {
    const last = out[out.length - 1];
    if (last && r.start <= last.end) last.end = Math.max(last.end, r.end); else out.push({ start: r.start, end: r.end });
  }
  for (const r of out) r.text = text.slice(r.start, r.end);
  return out;
}
const leakError = n => new Error(t('가린 정보 {0}개가 결과 파일에 남아 있어 저장하지 않았어요.', { 0: n }));
const noneError = () => new Error(t('개인정보를 찾지 못해 파일을 만들지 않았어요. 직접 가릴 곳은 미리 보기에서 상자를 그려 주세요.'));

/* ───────── redaction ───────── */

async function redactText(it, params) {
  if (it.blob.size > MAX_TEXT) throw new Error(t('{0}: 텍스트 파일이 너무 커요 (최대 {1}).', { 0: it.name, 1: '20 MB' }));
  const text = await readText(it.blob, MAX_TEXT);
  const kinds = KIND_SETS[params.scope] ?? null;
  const hits = findPii(text, { kinds });
  if (!hits.length) throw noneError();
  const values = [...new Set(hits.map(x => x.text))];
  const all = mergeRanges(text, [...hits, ...findRepeats(text, values)]);
  const masked = maskText(text, all);
  const left = leftIn(masked, values, 2);
  if (left.length) throw leakError(left.length);
  return { name: t('{0}_가림.{1}', { 0: safeStem(stem(it), values), 1: splitName(it.name).ext || 'txt' }), blob: new Blob([masked], { type: 'text/plain;charset=utf-8' }), note: t('{0}건 가림', { 0: all.length }) };
}

/**
 * Paint one page, read it back, and check nothing covered can still be seen. Returns the painted canvas
 * (at OCR resolution) and the visible words that are not under a box.
 */
async function paintAndCheck(it, p, extra, covered, on, ctx, label) {
  const boxes = boxesOn(p, extra, on);
  const c = await p.page.draw(OCR_DPI);
  // read the page with the covered parts blanked out in white: big black blocks make Tesseract take whole
  // lines for pictures. The same pixels are gone either way; then the boxes are painted black.
  paint(c, boxes, '#fff');
  const seen = await ocrSegments(c, ctx, label, { both: true });
  paint(c, boxes);
  const left = leftIn(seen.text, covered, 3); // two-letter values also appear inside ordinary words
  // a box that slipped leaves a piece of the number next to it: 3+ digits of a covered number right beside
  // a box count as a leak too
  const digits = covered.map(v => core(v).replace(/\D/g, '')).filter(d => d.length >= 6);
  const near = b => ({ x0: b.x0 - 0.03, y0: b.y0 + (b.y1 - b.y0) * 0.2, x1: b.x1 + 0.03, y1: b.y1 - (b.y1 - b.y0) * 0.2 });
  for (const s of seen.segs) {
    const d = seen.text.slice(s.start, s.end).replace(/\D/g, '');
    if (d.length >= 3 && boxes.some(b => overlaps(near(b), s.box)) && digits.some(x => x.includes(d))) left.push(d);
  }
  if (left.length) { c.width = c.height = 0; throw leakError(left.length); }
  const words = seen.segs.filter(s => s.fused && !boxes.some(b => overlaps(b, s.box))).map(s => ({ text: seen.text.slice(s.start, s.end), box: s.box }));
  return { canvas: c, words };
}

/**
 * Redact one PDF or picture. `review` (from the review sheet) carries the analysis already made, the user's
 * ticks and any boxes they drew.
 */
async function redactItem(it, params, ctx, review = null) {
  if (isTxt(it) && !isPdf(it)) return redactText(it, params);
  const src = review?.src || await pagesOf(it, params.pages);
  try {
    const a = review?.analysed || await analyse(it, src, params, ctx);
    const extra = review?.extra || a.pages.map(() => []);
    const count = a.groups.filter(g => g.on).reduce((s, g) => s + g.count, 0) + extra.reduce((s, b) => s + b.length, 0);
    if (!count) throw noneError();
    // ticks are read once: changing them while saving cannot make pages disagree
    const on = new Set(a.groups.filter(g => g.on));
    const extraNow = extra.map(bs => bs.map(b => ({ ...b })));
    const covered = [...on].map(g => g.text);
    const name = safeStem(stem(it), covered);
    const I = await lazy.images();
    if (isImg(it)) {
      const { canvas } = await paintAndCheck(it, a.pages[0], extraNow[0], covered, on, ctx, it.name);
      const ext = it.det.ext === 'jpg' ? 'jpg' : 'png';
      const bytes = await I.encodeCanvas(canvas, ext, 0.92); // redrawn: no EXIF or GPS either
      canvas.width = canvas.height = 0;
      return { name: t('{0}_가림.{1}', { 0: name, 1: ext }), blob: new Blob([bytes], { type: ext === 'jpg' ? 'image/jpeg' : 'image/png' }), note: t('{0}건 가림', { 0: count }) };
    }
    const J = await lazy.pdfjs();
    const out = [];
    for (const [i, p] of a.pages.entries()) {
      checkCancel(ctx?.signal);
      const label = t('{0}: {1}/{2}쪽 확인 중', { 0: it.name, 1: i + 1, 2: a.pages.length });
      ctx?.progress?.(i / a.pages.length, label);
      const { canvas, words } = await paintAndCheck(it, p, extraNow[i], covered, on, ctx, label);
      const small = I.resizeCanvas(canvas, Math.round(Math.max(canvas.width, canvas.height) * OUT_DPI / OCR_DPI));
      out.push({ image: await J.canvasBytes(small, 'image/jpeg', 0.85), type: 'jpg', size: p.page.size, words });
      if (small !== canvas) small.width = small.height = 0;
      canvas.width = canvas.height = 0;
    }
    // no title or other metadata: the original file name may itself be personal
    const bytes = await P.searchablePdf(out, { ...(await koreanFont()) });
    const left = leftIn((await J.pdfText(bytes)).join('\n'), covered, 2);
    if (left.length) throw leakError(left.length);
    return { name: t('{0}_가림.pdf', { 0: name }), blob: new Blob([bytes], { type: 'application/pdf' }), note: t('{0}건 가림', { 0: count }) };
  } finally {
    if (!review) src.close();
  }
}

/* ───────── ops ───────── */

const PAGES = { key: 'pages', label: '쪽', type: 'text', default: '', help: '예: 1-3, 5, 8-  (비우면 전부, 고른 쪽만 결과에 들어감)' };

defineOp({
  id: 'ocr', group: '문서', icon: 'ocr', title: '글자 인식 (OCR)',
  desc: '스캔본과 사진에서 글자 추출. 검색되는 PDF 또는 TXT',
  accepts: items => all(items, it => isPdf(it) || isImg(it)),
  suggest: items => items.some(isImg),
  params: [
    { key: 'output', label: '결과', type: 'select', default: 'pdf', options: [['pdf', '검색되는 PDF'], ['txt', '텍스트 (.txt)']] },
    // v15: PaddleOCR (accurate: 0.9% of letters wrong on hard pages, 3.8% for Tesseract) or Tesseract (smaller download)
    { key: 'engine', label: '인식 엔진', type: 'select', default: 'paddle', options: [['paddle', '정확하게 (처음 한 번 18 MB)'], ['tesseract', '빠르게 (2 MB)']] },
    PAGES,
  ],
  async run(items, params, ctx) {
    const outs = [];
    for (const it of items) {
      const src = await pagesOf(it, params.pages);
      try {
        const J = await lazy.pdfjs();
        const I = await lazy.images();
        const pages = [], texts = [];
        for (const [i, page] of src.pages.entries()) {
          checkCancel(ctx.signal);
          const label = src.pages.length > 1 ? t('{0}: {1}/{2}쪽', { 0: it.name, 1: i + 1, 2: src.pages.length }) : it.name;
          ctx.progress(i / src.pages.length, label);
          const c = await page.draw(OCR_DPI);
          const r = await ocrSegments(c, ctx, label, { engine: params.engine || 'paddle' });
          texts.push(r.text);
          if (params.output === 'pdf') {
            const small = isPdf(it) ? I.resizeCanvas(c, Math.round(Math.max(c.width, c.height) * OUT_DPI / OCR_DPI)) : c;
            pages.push({ image: await J.canvasBytes(small, 'image/jpeg', 0.85), type: 'jpg', size: page.size,
              words: r.segs.map(s => ({ text: r.text.slice(s.start, s.end), box: s.box })) });
            if (small !== c) small.width = small.height = 0;
          }
          c.width = c.height = 0;
        }
        const chars = texts.join('').replace(/\s/g, '').length;
        if (params.output === 'txt') {
          const body = texts.length > 1 ? texts.map((x, i) => `──── ${src.pages[i].n} ────\n${x}`).join('\n\n') : texts[0];
          outs.push({ name: withExt(it.name, 'txt'), blob: new Blob([body], { type: 'text/plain;charset=utf-8' }), note: t('{0}자', { 0: chars }) });
        } else {
          const bytes = await P.searchablePdf(pages, { ...(await koreanFont()), title: stem(it) });
          outs.push({ name: `${stem(it)}_OCR.pdf`, blob: new Blob([bytes], { type: 'application/pdf' }), note: t('{0}자 인식', { 0: chars }) });
        }
      } finally { src.close(); }
    }
    return outs;
  },
});

defineOp({
  id: 'redact', group: '개인정보', icon: 'redact', title: '개인정보 가리기',
  desc: '주민번호, 전화, 주소 등을 찾아 검게 지움',
  accepts: items => all(items, it => isPdf(it) || isImg(it) || isTxt(it)),
  suggest: items => items.some(it => it.flags?.some(f => f.pii)),
  params: [
    { key: 'scope', label: '찾을 정보', type: 'select', default: 'all', options: [['all', '전부 (이름, 주소 포함)'], ['numbers', '번호와 이메일만']] },
    PAGES,
  ],
  async run(items, params, ctx) {
    const outs = [];
    for (const it of items) outs.push(await redactItem(it, params, ctx));
    return outs;
  },
  view: redactView,
});

/* ───────── review: see every find, untick, draw your own boxes ───────── */

const NS = 'http://www.w3.org/2000/svg';

async function redactView(items, ctx) {
  const it = items.find(x => isPdf(x) || isImg(x));
  if (!it) { toast(t('미리 보며 가리기는 PDF와 그림만 됩니다. 텍스트 파일은 실행을 누르세요.')); return; }
  const { body, close, alive, onGone } = ctx.sheet('개인정보 가리기', it.name);

  // progress, cancel and errors live inside the sheet: anything outside it is hidden behind the dialog
  const ac = new AbortController();
  const status = h('p.hint', { role: 'status' }, '찾는 중…');
  const stopBtn = h('button.btn.small', { type: 'button', onclick: () => ac.abort() }, '중지');
  const statusRow = h('div.row', status, stopBtn);
  body.append(statusRow);
  const vctx = { ...ctx, signal: ac.signal, progress: (f, msg) => { if (msg) status.textContent = msg; } };
  let work = Promise.resolve();
  let src = null;
  onGone(() => { ac.abort(); work.catch(() => {}).finally(() => src?.close()); });

  let a;
  try {
    work = (async () => { src = await pagesOf(it, ''); a = await analyse(it, src, { scope: 'all' }, vctx); })();
    await work;
  } catch (e) {
    if (alive()) { statusRow.replaceChildren(h('p.flag.danger', e.name === 'AbortError' || e.message === 'cancelled' ? t('중지했어요.') : e.message)); }
    return;
  }
  if (!alive()) return;
  const extra = a.pages.map(() => []);
  const urls = [];
  onGone(() => urls.forEach(u => URL.revokeObjectURL(u)));

  const total = () => a.groups.filter(g => g.on).reduce((s, g) => s + g.count, 0) + extra.reduce((s, b) => s + b.length, 0);
  const summary = h('p.hint');
  const list = h('ul.piilist');
  const pagesEl = h('div.piipages');
  const save = h('button.btn.primary', { type: 'button', disabled: true, onclick: done }, '가리고 저장');
  let drawing = false;
  const drawBtn = h('button.btn.small', { type: 'button', 'aria-pressed': 'false', onclick: () => {
    drawing = !drawing;
    drawBtn.setAttribute('aria-pressed', String(drawing));
    pagesEl.classList.toggle('drawing', drawing);
  } }, '상자 그리기');
  statusRow.replaceChildren(summary);
  body.append(
    h('div.piigrid',
      h('div', h('h3', '찾은 정보'), list),
      h('div', h('div.row.piihead', h('h3', '쪽'), drawBtn), h('p.hint', '상자를 누르면 켜고 끕니다. 상자 그리기를 켜고 끌어서 직접 가릴 곳을 그립니다.'), pagesEl)),
    h('div.row-end.afoot', h('button.btn', { type: 'button', onclick: close }, '닫기'), save));

  const svgs = [];
  let saving = false;
  // the list is rebuilt only when its rows change, so keyboard focus stays on the checkbox being toggled
  function rebuildList() {
    list.replaceChildren(
      ...a.groups.map(g => h('li', h('label.lbl',
        h('input', { type: 'checkbox', checked: g.on, onchange: e => { g.on = e.target.checked; update(); } }),
        h('b', t(g.label)), ' ', h('code', raw(g.text)), g.count > 1 ? h('span.hint', t('{0}곳', { 0: g.count })) : null))),
      ...extra.flatMap((bs, pi) => bs.map((b, bi) => h('li', h('label.lbl',
        h('input', { type: 'checkbox', checked: true, onchange: () => { bs.splice(bi, 1); rebuildList(); update(); } }),
        h('b', '직접 그린 상자'), a.pages.length > 1 ? h('span.hint', t('{0}쪽', { 0: a.pages[pi].page.n })) : null)))));
  }
  function update() {
    const n = total();
    summary.textContent = n ? t('{0}건을 가립니다. 결과는 쪽을 그림으로 다시 그린 PDF입니다.', { 0: n }) : t('찾은 개인정보가 없습니다. 직접 그려서 가릴 수 있습니다.');
    save.textContent = t('{0}건 가리고 저장', { 0: n });
    save.disabled = !n || saving;
    list.querySelectorAll('input').forEach((cb, i) => { if (i < a.groups.length) cb.checked = a.groups[i].on; });
    svgs.forEach((s, i) => drawBoxes(s, i));
  }
  // boxes are page fractions; each SVG is 1000 wide and 1000·k tall (k = page height / width)
  function drawBoxes(svg, pi) {
    const p = a.pages[pi];
    const k = +svg.dataset.k;
    const rect = (b, on, cls, toggle, label) => {
      const r = document.createElementNS(NS, 'rect');
      r.setAttribute('x', b.x0 * 1000); r.setAttribute('y', b.y0 * 1000 * k);
      r.setAttribute('width', Math.max(1, (b.x1 - b.x0) * 1000)); r.setAttribute('height', Math.max(1, (b.y1 - b.y0) * 1000 * k));
      r.setAttribute('class', `piibox${on ? ' on' : ''}${cls}`);
      r.setAttribute('tabindex', '0');
      r.setAttribute('role', 'checkbox');
      r.setAttribute('aria-checked', String(on));
      r.setAttribute('aria-label', label);
      r.addEventListener('click', e => { e.stopPropagation(); toggle(); });
      r.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } });
      return r;
    };
    const rects = [];
    for (const f of p.finds) for (const b of f.boxes) rects.push(rect(b, f.group.on, '', () => { f.group.on = !f.group.on; update(); }, `${t(f.group.label)} ${f.text}`));
    for (const [bi, b] of extra[pi].entries()) rects.push(rect(b, true, ' manual', () => { extra[pi].splice(bi, 1); rebuildList(); update(); }, t('직접 그린 상자')));
    const focused = document.activeElement?.closest?.('svg') === svg ? [...svg.querySelectorAll('rect:not(.ghost)')].indexOf(document.activeElement) : -1;
    svg.querySelectorAll('rect:not(.ghost)').forEach(r => r.remove());
    svg.append(...rects);
    if (focused >= 0) rects[focused]?.focus();
  }

  const I = await lazy.images();
  for (const [pi, p] of a.pages.entries()) {
    if (!alive()) return;
    let c;
    try { c = await p.page.draw(isPdf(it) ? 100 : 0); } catch (e) { if (alive()) toast(e.message, 'err'); return; }
    const small = I.resizeCanvas(c, 1100);
    const url = URL.createObjectURL(await new Promise(r => small.toBlob(r, 'image/jpeg', 0.8)));
    urls.push(url);
    if (small !== c) small.width = small.height = 0;
    c.width = c.height = 0;
    if (!alive()) return;
    const k = p.page.size[1] / p.page.size[0];
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', `0 0 1000 ${Math.round(1000 * k)}`);
    svg.setAttribute('class', 'piisvg');
    svg.setAttribute('aria-label', t('{0}쪽', { 0: p.page.n }));
    svg.dataset.k = k;
    let start = null, ghost = null;
    const at = e => { const q = new DOMPoint(e.clientX, e.clientY).matrixTransform(svg.getScreenCTM().inverse()); return [Math.min(1, Math.max(0, q.x / 1000)), Math.min(1, Math.max(0, q.y / (1000 * k)))]; };
    const reset = () => { start = null; ghost?.remove(); ghost = null; };
    svg.addEventListener('pointerdown', e => {
      // a mouse draws at once; a finger only in drawing mode, so the page can still be scrolled
      if (start || e.target.closest('rect') || (e.pointerType !== 'mouse' && !drawing) || e.button > 0) return;
      start = at(e); svg.setPointerCapture(e.pointerId);
      ghost = document.createElementNS(NS, 'rect'); ghost.setAttribute('class', 'piibox ghost'); svg.append(ghost);
    });
    svg.addEventListener('pointermove', e => {
      if (!start) return;
      const [x, y] = at(e);
      ghost.setAttribute('x', Math.min(x, start[0]) * 1000); ghost.setAttribute('y', Math.min(y, start[1]) * 1000 * k);
      ghost.setAttribute('width', Math.abs(x - start[0]) * 1000); ghost.setAttribute('height', Math.abs(y - start[1]) * 1000 * k);
    });
    svg.addEventListener('pointerup', e => {
      if (!start) return;
      const [x, y] = at(e);
      const b = { x0: Math.min(x, start[0]), y0: Math.min(y, start[1]), x1: Math.max(x, start[0]), y1: Math.max(y, start[1]) };
      reset();
      if (b.x1 - b.x0 > 0.005 && b.y1 - b.y0 > 0.003) { extra[pi].push(b); rebuildList(); update(); }
    });
    svg.addEventListener('pointercancel', reset);
    svgs[pi] = svg;
    pagesEl.append(h('figure.piipage', h('img', { src: url, alt: '' }), svg));
  }
  rebuildList();
  update();

  async function done() {
    if (saving) return;
    saving = true; save.disabled = true;
    body.classList.add('piibusy'); // the list and boxes are locked while saving
    body.querySelectorAll('.piilist input').forEach(x => { x.disabled = true; });
    const before = summary.textContent;
    try {
      work = redactItem(it, { scope: 'all' }, { ...vctx, progress: (f, msg) => { if (msg && alive()) summary.textContent = msg; } }, { src, analysed: a, extra });
      const out = await work;
      if (!alive()) return;
      await ctx.add([out], it.name);
      close();
      toast(t('가린 파일이 작업대에 올라갔어요.'));
    } catch (e) {
      if (alive()) { summary.textContent = before; body.querySelector('.piierr')?.remove(); summary.after(h('p.flag.danger.piierr', e.message)); }
    } finally {
      saving = false;
      if (alive()) { save.disabled = !total(); body.classList.remove('piibusy'); body.querySelectorAll('.piilist input').forEach(x => { x.disabled = false; }); }
    }
  }
}

/* text files: count personal info right away (cheap) */
// v9.3: the flag only says "worth a look". The text (up to 2 MB, as before) is scanned in 64 KB pieces until the
// first piece with a find, one file at a time, handing the page back every ~12 ms, so 600 unpacked text files do
// not freeze it. "N건+" when the scan stopped early: the 개인정보 tools themselves read everything.
const PII_PIECE = 64 * 1024, PII_OVERLAP = 64; // the overlap keeps a number cut by a piece boundary whole
let piiQueue = Promise.resolve(), piiSince = 0;
// a MessageChannel turn, not setTimeout's 4 ms minimum
const breathe = () => new Promise(r => { const c = new MessageChannel(); c.port1.onmessage = () => { c.port1.close(); r(); }; c.port2.postMessage(0); });
defineAnnotator(it => {
  if (!isTxt(it) || it.blob.size > 2 * 2 ** 20) return;
  const job = piiQueue.then(async () => {
    const text = await readText(it.blob, 2 * 2 ** 20);
    let n = 0, at = 0;
    while (at < text.length && !n) {
      n = findPii(text.slice(Math.max(0, at - PII_OVERLAP), at + PII_PIECE)).length;
      at += PII_PIECE;
      if (performance.now() - piiSince > 12) { await breathe(); piiSince = performance.now(); } // let the page draw and take clicks
    }
    if (n) it.flags = [...(it.flags || []), Object.assign(['warn', t(at < text.length ? '개인정보 {0}건+' : '개인정보 {0}건', { 0: n })], { pii: true })];
  });
  piiQueue = job.catch(() => {});
  return job;
});

export const _test = { boxesFor, group, safeStem, KIND_SETS };
