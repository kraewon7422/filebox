// Lays out a parsed document (paragraphs + tables + footnotes) as a clean A4 PDF with pdf-lib.
// Environment-neutral: the caller passes pdf-lib, fontkit and font bytes (browser or Node).
//
// doc = { blocks: [{type:'p', text} | {type:'table', cells:[[string]]}], footnotes: [string], headers: [string] }
// fonts = { main: Uint8Array (Pretendard), bold?: Uint8Array,
//           fallbacks?: [Uint8Array | () => Promise<Uint8Array>] }   tried in order; a function is only
//           called (e.g. to download a big font) when a character needs it. `fallback` = one-item list.
// opts = { title, pageSize:'A4'|'Letter'|'B5', fontSize, lineHeight, pageNumbers, includeHeaders, compact,
//          drawMissing?: async (ch) => {png:Uint8Array, ratio:number} | null   // browser canvas fallback }
// Returns { bytes: Uint8Array, pages, missing: Map<char,count>, imaged: Map<char,count> }

/** The HWP parser marks footnotes inline as [^n] (Markdown). PDF and plain text use [n]. */
export function plainMarks(doc) {
  const fix = t => t.replace(/\[\^(\d+)\]/g, '[$1]');
  return { ...doc, blocks: doc.blocks.map(b => b.type === 'p' ? { ...b, text: fix(b.text) } : { ...b, cells: b.cells.map(r => r.map(fix)) }) };
}

const SIZES = { A4: [595.28, 841.89], Letter: [612, 792], B5: [498.9, 708.66] };

export async function textToPdf(PDFLib, fontkit, fonts, doc, opts = {}) {
  const { PDFDocument, rgb } = PDFLib;
  const pdf = await PDFDocument.create();
  pdf.registerFontkit(fontkit);
  // Ligatures off: Pretendard turns "=>" into one arrow glyph, which changes the copied text.
  const features = { liga: false, calt: false, dlig: false, clig: false };
  const main = await pdf.embedFont(fonts.main, { subset: true, features });
  const bold = fonts.bold ? await pdf.embedFont(fonts.bold, { subset: true, features }) : main;
  // Glyph coverage via fontkit directly (pdf-lib's embedded font hides the cmap).
  const fkMain = fontkit.create(fonts.main);
  const fbs = (fonts.fallbacks || (fonts.fallback ? [fonts.fallback] : [])).map(src => ({ src, fk: null, pdf: null }));
  async function openFb(f) {
    if (f.fk) return true;
    try {
      const bytes = typeof f.src === 'function' ? await f.src() : f.src;
      if (!bytes) return false;
      f.fk = fontkit.create(bytes);
      f.pdf = await pdf.embedFont(bytes, { subset: true, features });
      return true;
    } catch { f.src = null; return false; }
  }

  const [PW, PH] = SIZES[opts.pageSize] || SIZES.A4;
  const M = 56.7; // 20 mm
  const FS = opts.fontSize || 10.5;
  const LH = opts.lineHeight || 1.6;
  const TFS = Math.max(7, FS - 1); // table text
  const W = PW - 2 * M;
  const ink = rgb(0.1, 0.1, 0.1), grey = rgb(0.45, 0.45, 0.45), rule = rgb(0.6, 0.6, 0.6);

  const missing = new Map(), imaged = new Map();
  const imgCache = new Map();
  const count = (m, ch) => m.set(ch, (m.get(ch) || 0) + 1);

  /** Which font draws each char: 'main' | a fallback object | 'img' | 'none' | 'skip'. Resolved up front
   *  (async: a fallback may need downloading), then looked up synchronously during layout. */
  const fontOfCache = new Map();
  const fontOf = ch => {  // chars the layout adds itself ([1], page numbers) were not in the pre-pass
    let f = fontOfCache.get(ch);
    if (f === undefined) fontOfCache.set(ch, f = fkMain.hasGlyphForCodePoint(ch.codePointAt(0)) ? 'main' : 'none');
    return f;
  };
  const allText = [...doc.blocks.flatMap(b => b.type === 'p' ? [b.text] : b.cells.flat()), ...(doc.footnotes || []), ...(doc.headers || []), '□- 0123456789주석'].join('');
  for (const ch of new Set(allText)) {
    const cp = ch.codePointAt(0);
    let f = 'none';
    if (cp < 0x20 || /[\u00AD\u200B-\u200F\u2060\uFEFF]/.test(ch)) f = 'skip';
    else if (fkMain.hasGlyphForCodePoint(cp)) f = 'main';
    else {
      for (const fb of fbs) if (fb.src && await openFb(fb) && fb.fk.hasGlyphForCodePoint(cp)) { f = fb; break; }
      if (f === 'none' && opts.drawMissing) {
        const r = await opts.drawMissing(ch).catch(() => null);
        if (r) { imgCache.set(ch, { img: await pdf.embedPng(r.png), ratio: r.ratio }); f = 'img'; }
      }
    }
    fontOfCache.set(ch, f);
  }

  const widthCache = new Map();
  function charW(ch, size, isBold) {
    const k = `${ch}|${isBold ? 1 : 0}`;
    let w = widthCache.get(k);
    if (w === undefined) {
      const f = fontOf(ch);
      if (f === 'skip') w = 0;
      else if (f === 'main') w = (isBold ? bold : main).widthOfTextAtSize(ch, 1000) / 1000;
      else if (typeof f === 'object') w = f.pdf.widthOfTextAtSize(ch, 1000) / 1000;
      else if (f === 'img') w = imgCache.get(ch).ratio;
      else w = main.widthOfTextAtSize('□', 1000) / 1000;
      widthCache.set(k, w);
    }
    return w * size;
  }
  const textW = (s, size, b) => { let w = 0; for (const ch of s) w += charW(ch, size, b); return w; };

  /** Wrap one logical line into display lines no wider than maxW. Breaks at spaces; long runs break anywhere. */
  function wrapLine(line, maxW, size, b) {
    const out = [];
    const tokens = line.match(/\S+\s*|\s+/g) || [''];
    let cur = '', curW = 0;
    for (const tok of tokens) {
      const tw = textW(tok, size, b);
      if (curW + textW(tok.trimEnd(), size, b) <= maxW) { cur += tok; curW += tw; continue; }
      if (cur.trim()) { out.push(cur.trimEnd()); cur = ''; curW = 0; }
      if (textW(tok.trimEnd(), size, b) <= maxW) { cur = tok; curW = tw; continue; }
      for (const ch of tok) { // a single token wider than the line: break by character
        const cw = charW(ch, size, b);
        if (curW + cw > maxW && cur) { out.push(cur); cur = ''; curW = 0; }
        cur += ch; curW += cw;
      }
    }
    if (cur.length || !out.length) out.push(cur.trimEnd());
    return out;
  }
  const wrap = (text, maxW, size, b = false) => String(text).replace(/\r\n?/g, '\n').split('\n').flatMap(l => wrapLine(l.replace(/\t/g, '    '), maxW, size, b));

  /** Draw a line of text with per-char font fallback. */
  function drawText(page, s, x, y, size, color = ink, b = false) {
    let run = '', runFont = null, runX = x, cx = x;
    const flush = () => {
      if (run) page.drawText(run, { x: runX, y, size, font: typeof runFont === 'object' ? runFont.pdf : (b ? bold : main), color });
      run = '';
    };
    for (const ch of s) {
      const f = fontOf(ch);
      const w = charW(ch, size, b);
      if (f === 'skip') continue;
      if (f === 'main' || typeof f === 'object') {
        if (f !== runFont) { flush(); runFont = f; runX = cx; }
        run += ch;
      } else {
        flush(); runFont = null;
        if (f === 'img') {
          const g = imgCache.get(ch);
          page.drawImage(g.img, { x: cx, y: y - size * 0.2, width: w, height: size * 1.2 });
          count(imaged, ch);
        } else {
          page.drawText('□', { x: cx, y, size, font: main, color: grey });
          count(missing, ch);
        }
      }
      cx += w;
    }
    flush();
  }

  // ── page flow ──
  let page = null, y = 0;
  const pages = [];
  const newPage = () => { page = pdf.addPage([PW, PH]); pages.push(page); y = PH - M; };
  const need = h => { if (!page || y - h < M) newPage(); };
  newPage();

  const lineH = FS * LH;
  function paragraph(text, { size = FS, color = ink, b = false, indent = 0, gapAfter = size * 0.55 } = {}) {
    const lines = wrap(text, W - indent, size, b);
    const lh = size * LH;
    for (const ln of lines) {
      need(lh);
      y -= lh;
      if (ln) drawText(page, ln, M + indent, y + (lh - size) / 2 + size * 0.18, size, color, b);
    }
    y -= gapAfter;
  }

  function table(cells) {
    const rows = cells.filter(r => r && r.length);
    if (!rows.length) return;
    const ncol = Math.max(...rows.map(r => r.length));
    const pad = 4;
    const minW = Math.min(46, W / ncol);
    // desired width per column = widest unbroken line (capped), then fit to W
    const want = Array.from({ length: ncol }, (_, c) => {
      let m = 0;
      for (const r of rows) for (const l of String(r[c] ?? '').split('\n')) m = Math.max(m, textW(l, TFS) + 2 * pad);
      return Math.max(minW, Math.min(m, W * 0.6));
    });
    const sum = want.reduce((a, b) => a + b, 0);
    const widths = sum <= W ? want.map(w => w * W / sum) : (() => {
      const extra = sum - W;
      const shrinkable = want.map(w => w - minW);
      const tot = shrinkable.reduce((a, b) => a + b, 0) || 1;
      return want.map((w, i) => w - extra * shrinkable[i] / tot);
    })();
    const tlh = TFS * 1.45;
    const single = ncol === 1 && rows.length === 1; // HWP "box" = 1x1 table
    for (const r of rows) {
      const wrapped = widths.map((w, c) => wrap(r[c] ?? '', w - 2 * pad, TFS));
      let remaining = wrapped.map(l => l.slice());
      // a row may be taller than a page: draw it in slices
      while (remaining.some(l => l.length)) {
        const maxLines = Math.max(...remaining.map(l => l.length), 1);
        const fit = Math.max(1, Math.floor((y - M - 2 * pad) / tlh));
        if (fit < Math.min(maxLines, 2) && y < PH - M - 1) { newPage(); continue; }
        const take = Math.min(maxLines, fit);
        const hgt = take * tlh + 2 * pad;
        need(hgt);
        let x = M;
        for (let c = 0; c < ncol; c++) {
          const w = widths[c];
          page.drawRectangle({ x, y: y - hgt, width: w, height: hgt, borderColor: rule, borderWidth: single ? 0.8 : 0.5 });
          remaining[c].slice(0, take).forEach((ln, i) => {
            if (ln) drawText(page, ln, x + pad, y - pad - (i + 1) * tlh + (tlh - TFS) / 2 + TFS * 0.18, TFS);
          });
          remaining[c] = remaining[c].slice(take);
          x += w;
        }
        y -= hgt;
      }
    }
    y -= FS * 0.8;
  }

  if (opts.includeHeaders) for (const hd of doc.headers || []) paragraph(hd, { size: FS - 1.5, color: grey });
  // compact: plain text files — one source line per paragraph, no extra gap between lines
  const pGap = opts.compact ? 0 : undefined;
  for (const b of doc.blocks) {
    if (b.type === 'p') {
      if (!b.text.trim()) { y -= opts.compact ? lineH : lineH * 0.5; if (y < M) newPage(); continue; }
      paragraph(b.text, pGap === undefined ? {} : { gapAfter: pGap });
    } else if (b.type === 'table') table(b.cells);
  }
  if (doc.footnotes?.length) {
    need(lineH * 3);
    y -= lineH * 0.5;
    page.drawLine({ start: { x: M, y }, end: { x: M + W * 0.3, y }, thickness: 0.5, color: rule });
    y -= lineH * 0.3;
    paragraph('주석', { size: FS - 0.5, b: true });
    doc.footnotes.forEach((f, i) => paragraph(`[${i + 1}] ${f}`, { size: FS - 1, indent: 0 }));
  }
  if (opts.pageNumbers !== false && pages.length > 1) {
    pages.forEach((p, i) => {
      const s = `- ${i + 1} -`;
      p.drawText(s, { x: PW / 2 - textW(s, 9) / 2, y: M / 2, size: 9, font: main, color: grey });
    });
  }
  pdf.setTitle(opts.title || '문서');
  pdf.setProducer('파일상자 (filebox)');
  pdf.setCreator('파일상자 HWP→PDF');
  return { bytes: await pdf.save(), pages: pages.length, missing, imaged };
}
