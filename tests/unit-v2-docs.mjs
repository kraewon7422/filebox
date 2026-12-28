// v2: PDF layout engine (textpdf.js) and HWP text output.
import { readFileSync } from 'node:fs';

export default async function ({ test, eq, ok, root }) {
  const PDFLib = await import('pdf-lib');
  const fontkit = (await import('../vendor/pdf-lib/fontkit.mjs')).default; // patched build (see scripts/vendor.mjs)
  const { textToPdf } = await import('../js/core/textpdf.js');
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const F = n => new Uint8Array(readFileSync(`${root}/vendor/fonts/${n}`));
  const fonts = { main: F('Pretendard-Regular.ttf'), bold: F('Pretendard-Bold.ttf'), fallbacks: [F('DejaVuSans.ttf'), () => Promise.resolve(F('NotoSansKR-Regular.ttf'))] };
  const textOf = async bytes => {
    const pdf = await pdfjs.getDocument({ data: bytes.slice(), verbosity: 0 }).promise;
    let s = '';
    for (let i = 1; i <= pdf.numPages; i++) s += (await (await pdf.getPage(i)).getTextContent()).items.map(x => x.str).join('');
    return { s: s.replace(/\s/g, ''), pages: pdf.numPages };
  };
  const strip = s => s.replace(/\s/g, '');

  const long = '가나다라마바사 '.repeat(400);
  const token = 'https://example.com/' + 'a'.repeat(600);
  const wide = [Array.from({ length: 10 }, (_, i) => `열${i}`), Array.from({ length: 10 }, (_, i) => `값${i}값${i}값${i}`)];
  const tall = [['왼쪽', Array.from({ length: 120 }, (_, i) => `줄${i}`).join('\n')]];
  const sym = '∀x∃y ⟨a⟩ ⇄ ✔ ─ => ① ※ ▶ ☐ 〇 ㉠㉡ 漢字 醫';
  const doc = {
    blocks: [{ type: 'p', text: '제목 문단' }, { type: 'p', text: long }, { type: 'p', text: token }, { type: 'p', text: '' },
      { type: 'table', cells: wide }, { type: 'table', cells: tall }, { type: 'p', text: sym }, { type: 'p', text: '빠진글자\u{13000}끝' }],
    footnotes: ['각주 하나'], headers: ['머리말'],
  };

  await test('textpdf: all text survives wrapping, wide/tall tables, footnotes', async () => {
    const r = await textToPdf(PDFLib, fontkit, fonts, doc, { title: 't' });
    const { s, pages } = await textOf(r.bytes);
    eq(pages, r.pages);
    ok(pages >= 5, `pages ${pages}`);
    for (const part of ['제목문단', strip(long), token, ...wide.flat(), '줄0', '줄119', strip(sym), '각주하나', '빠진글자']) {
      ok(s.includes(strip(part)) || [...strip(part)].every(c => s.includes(c)), `missing part ${part.slice(0, 20)}`);
    }
    ok(s.includes('=>'), 'ligature kept as two chars');
    eq([...r.missing.keys()], ['\u{13000}']);
    ok(!s.includes('머리말'), 'headers off by default');
  });

  await test('textpdf: headers option, Letter size, compact text', async () => {
    const r = await textToPdf(PDFLib, fontkit, fonts, doc, { includeHeaders: true, pageSize: 'Letter' });
    ok((await textOf(r.bytes)).s.includes('머리말'));
    const pdf = await PDFLib.PDFDocument.load(r.bytes);
    eq(Math.round(pdf.getPage(0).getWidth()), 612);
    const lines = { blocks: Array.from({ length: 200 }, (_, i) => ({ type: 'p', text: `line ${i}` })), footnotes: [], headers: [] };
    const a = await textToPdf(PDFLib, fontkit, fonts, lines, {});
    const b = await textToPdf(PDFLib, fontkit, fonts, lines, { compact: true });
    ok(b.pages < a.pages, `compact ${b.pages} < normal ${a.pages}`);
  });

  await test('textpdf: a big fallback is only loaded when needed', async () => {
    let loaded = 0;
    const lazy = { main: fonts.main, fallbacks: [() => { loaded++; return Promise.resolve(F('NotoSansKR-Regular.ttf')); }] };
    await textToPdf(PDFLib, fontkit, lazy, { blocks: [{ type: 'p', text: '한글 ABC 123 ①' }], footnotes: [], headers: [] }, {});
    eq(loaded, 0, 'not loaded for plain Korean');
    const r = await textToPdf(PDFLib, fontkit, lazy, { blocks: [{ type: 'p', text: '㉠ 〇 漢' }], footnotes: [], headers: [] }, {});
    eq(loaded, 1);
    eq(r.missing.size, 0);
    ok((await textOf(r.bytes)).s.includes('㉠〇漢'));
  });

  await test('textpdf: embedded subset fonts keep every glyph intact (fontkit padding fix)', async () => {
    const { inflateSync } = await import('node:zlib');
    const text = '배포용 시험 문서입니다. 가나다 ABC 123 항목 값 속도 빠름 뷁똠 ㉠〇漢 ∀⟨⟩';
    const r = await textToPdf(PDFLib, fontkit, fonts, { blocks: [{ type: 'p', text }], footnotes: [], headers: [] }, {});
    const pdf = await PDFLib.PDFDocument.load(r.bytes);
    const subsets = [];
    for (const [, obj] of pdf.context.enumerateIndirectObjects()) {
      const ff = obj instanceof PDFLib.PDFDict && obj.get(PDFLib.PDFName.of('Type'))?.toString() === '/FontDescriptor' && obj.get(PDFLib.PDFName.of('FontFile2'));
      if (ff) { const st = pdf.context.lookup(ff); subsets.push(new Uint8Array(inflateSync(st.contents))); }
    }
    ok(subsets.length >= 3, `font files ${subsets.length}`);
    const originals = [fonts.main, F('DejaVuSans.ttf'), F('NotoSansKR-Regular.ttf')].map(b => fontkit.create(b));
    const sig = g => `${g.advanceWidth}:${['minX', 'minY', 'maxX', 'maxY'].map(k => Math.round(g.bbox[k])).join(',')}:${g.path.commands.length}`;
    const want = new Set();
    for (const o of originals) for (const ch of new Set(text)) if (o.hasGlyphForCodePoint(ch.codePointAt(0))) want.add(sig(o.glyphForCodePoint(ch.codePointAt(0))));
    let checked = 0;
    for (const b of subsets) {
      const f = fontkit.create(b);
      for (let gid = 1; gid < f.numGlyphs; gid++) {
        const g = f.getGlyph(gid);
        if (!g.path.commands.length) continue; // space
        ok(want.has(sig(g)), `glyph ${gid} of a subset font is damaged`);
        checked++;
      }
    }
    ok(checked >= 30, `checked ${checked}`);
  });

  await test('textpdf: empty document still gives a valid 1-page PDF', async () => {
    const r = await textToPdf(PDFLib, fontkit, fonts, { blocks: [], footnotes: [], headers: [] }, {});
    eq((await textOf(r.bytes)).pages, 1);
  });

  await test('docs: HWP text/markdown output matches hwp_fast format', async () => {
    const { _test } = await import('../js/ops/docs.js');
    const d = { blocks: [{ type: 'p', text: '문단' }, { type: 'table', cells: [['a|b', 'c'], ['1', '2\n3']] }, { type: 'table', cells: [['상자']] }], footnotes: ['주석'], headers: ['머리'] };
    eq(_test.docToText(d, 'md'), '> [머리말/꼬리말] 머리\n\n문단\n\n| a\\|b | c |\n|---|---|\n| 1 | 2<br>3 |\n\n> 상자\n\n[^1]: 주석\n');
    eq(_test.docToText(d, 'txt'), '머리\n문단\na|b\tc\n1\t2 3\n상자\n[1] 주석\n');
  });
}
