// v9.5: rhwp page SVG → vector PDF (js/core/svgpdf.js), and the whole path on the public HWP samples in Node.
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const V = p => join(root, 'vendor', p);

export default async function ({ test, eq, ok, throws }) {
  const P = await import('../js/core/svgpdf.js');
  const fontkit = (await import('../vendor/pdf-lib/fontkit.mjs')).default;
  const { PDFDocument } = await import('../vendor/pdf-lib/pdf-lib.esm.min.js');
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const F = n => new Uint8Array(readFileSync(V('fonts/' + n)));
  const fonts = { serif: F('NanumMyeongjo-Regular.ttf'), serifBold: F('NanumMyeongjo-Bold.ttf'), sans: F('NotoSansKR-Regular.ttf'), sansBold: F('NotoSansKR-Bold.ttf'), symbol: F('DejaVuSans.ttf') };
  const read = async b => {
    const d = await pdfjs.getDocument({ data: b.slice(), verbosity: 0 }).promise;
    const pages = [];
    for (let i = 1; i <= d.numPages; i++) {
      const pg = await d.getPage(i);
      const items = (await pg.getTextContent()).items;
      pages.push({ text: items.map(x => x.str).join(''), items, size: [pg.view[2], pg.view[3]] });
    }
    return pages;
  };
  const page = body => `<svg xmlns="http://www.w3.org/2000/svg" width="793.7" height="1122.5" viewBox="0 0 793.7 1122.5">${body}</svg>`;

  await test('svgpdf: parser keeps nesting, attributes, entities and text', () => {
    const t = P.parseSvg(`<svg a="1"><defs><clipPath id="c"><rect x="1" y="2" width="3" height="4"/></clipPath></defs><g clip-path="url(#c)"><text x="5" font-family="&apos;함초롬바탕&apos;,serif">A&amp;B&#x3C;&#44032;</text></g></svg>`);
    const svg = t.kids[0];
    eq(svg.kids.map(k => k.tag), ['defs', 'g']);
    eq(svg.kids[1].kids[0].text, 'A&B<가');
    eq(svg.kids[1].kids[0].a['font-family'], "'함초롬바탕',serif");
  });

  await test('svgpdf: transforms compose like SVG (translate, scale, matrix, rotate about a point)', () => {
    const near = (a, b) => a.every((v, i) => Math.abs(v - b[i]) < 1e-9);
    ok(near(P.parseTransform('translate(10,20) scale(0.9,1)'), [0.9, 0, 0, 1, 10, 20]));
    ok(near(P.parseTransform('matrix(1 0 -0 1 0.0 13.8)'), [1, 0, 0, 1, 0, 13.8]));
    const r = P.parseTransform('rotate(90 10 10)');
    ok(near(r, [0, 1, -1, 0, 20, 0]), JSON.stringify(r));
  });

  await test('svgpdf: colours (#rgb, #rrggbb, rgb(), names, none)', () => {
    eq(P.color('#fff'), [1, 1, 1]);
    eq(P.color('#000000'), [0, 0, 0]);
    eq(P.color('rgb(255, 0, 0)'), [1, 0, 0]);
    eq(P.color('none'), null);
    eq(P.color(undefined), undefined);
  });

  await test('svgpdf: serif/sans and Latin faces are picked from the first family', () => {
    eq(P.familyKind("'함초롬바탕','Haansoft Batang','Batang',serif"), 'serif');
    eq(P.familyKind("'함초롬돋움','HCR Dotum',sans-serif"), 'sans');
    eq(P.familyKind("'맑은 고딕',sans-serif"), 'sans');
    eq(P.latinFamily("'Times New Roman',serif"), 'Times');
    eq(P.latinFamily("'Arial',sans-serif"), 'Helvetica');
    eq(P.latinFamily("'함초롬바탕'"), null);
  });

  await test('svgpdf: equation-font private codes mean letters, digits, signs, Greek (rhwp table)', () => {
    eq(P.EQ_PUA.get(0xe03d), ['0', false]);
    eq(P.EQ_PUA.get(0xe034), ['1', false]);
    eq(P.EQ_PUA.get(0xe03c), ['9', false]);
    eq(P.EQ_PUA.get(0xe0e5), ['a', true]);
    eq(P.EQ_PUA.get(0xe006), ['G', false]);
    eq(P.EQ_PUA.get(0xe047), ['=', false]);
    eq(P.EQ_PUA.get(0xe0b3), ['ψ', false]);
    eq(P.EQ_PUA.get(0xe067), ['∑', false]);
  });

  await test('svgpdf: one page per SVG, at the SVG size in points; text is real, in place, and spaced', async () => {
    const svg = page(`<rect x="0" y="0" width="793.7" height="1122.5" fill="#ffffff"/>` +
      `<text x="100" y="200" font-family="'함초롬바탕'" font-size="20" fill="#000000">가</text>` +
      `<text x="120" y="200" font-family="'함초롬바탕'" font-size="20" fill="#000000">나</text>` +
      `<text x="160" y="200" font-family="'함초롬바탕'" font-size="20" fill="#000000">다</text>` +
      `<text transform="translate(100,300) scale(0.9,1)" font-family="'Times New Roman'" font-size="20" fill="#000000">Times 123</text>` +
      `<text x="100" y="400" font-size="20" fill="#000000" fill-opacity="0">hidden</text>`);
    const r = await P.svgPagesToPdf([svg, svg], { fonts, fontkit });
    eq(r.pages, 2);
    const pg = await read(r.bytes);
    eq(pg.length, 2);
    ok(Math.abs(pg[0].size[0] - 595.3) < 0.2 && Math.abs(pg[0].size[1] - 841.9) < 0.2, `A4 points: ${pg[0].size}`);
    const txt = pg[0].text;
    ok(txt.includes('가나 다'), `word gap becomes a space, letters touching stay joined: ${JSON.stringify(txt)}`);
    ok(txt.includes('Times 123') && !txt.includes('hidden'), JSON.stringify(txt));
    // position: 가 at x=100px → 75pt, baseline y=200px → 841.9-150 pt
    const ga = pg[0].items.find(i => i.str.startsWith('가'));
    ok(Math.abs(ga.transform[4] - 75) < 0.5 && Math.abs(ga.transform[5] - (841.875 - 150)) < 0.5, JSON.stringify(ga.transform));
    eq(r.stats.missing, 0);
  });

  await test('svgpdf: textLength stretches a glyph to the exact width rhwp asked for', async () => {
    const svg = page(`<text x="100" y="100" font-family="'함초롬바탕'" font-size="20" textLength="40" lengthAdjust="spacingAndGlyphs">가</text>`);
    const r = await P.svgPagesToPdf([svg], { fonts, fontkit });
    const [it] = (await read(r.bytes))[0].items;
    ok(Math.abs(it.width - 30) < 0.6, `40px = 30pt wide, got ${it.width}`);
  });

  await test('svgpdf: equation glyphs come out as their characters, not boxes', async () => {
    const svg = page(`<text x="100" y="100" font-family="HancomEQN" font-size="20">\ue0fc\ue047\ue035</text>`);
    const r = await P.svgPagesToPdf([svg], { fonts, fontkit });
    eq(r.stats.missing, 0);
    eq((await read(r.bytes))[0].text.replace(/\s/g, ''), 'x=2');
  });

  await test('svgpdf: lines, boxes, circles, clipping and a picture are drawn; unknown tags are counted', async () => {
    const png = readFileSync(join(root, 'icon.svg')).length ? 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==' : '';
    const svg = page(`<defs><clipPath id="c1"><rect x="10" y="10" width="100" height="100"/></clipPath></defs>` +
      `<g clip-path="url(#c1)"><rect x="0" y="0" width="300" height="300" fill="#ff0000"/></g>` +
      `<line x1="10" y1="200" x2="300" y2="200" stroke="#000000" stroke-width="2" stroke-dasharray="4 2"/>` +
      `<circle cx="50" cy="300" r="5" fill="#000000"/>` +
      `<svg x="100" y="400" width="50" height="50" viewBox="0 0 1 1" preserveAspectRatio="none"><image width="1" height="1" preserveAspectRatio="none" href="data:image/png;base64,${png}"/></svg>` +
      `<foreignObject/>`);
    const r = await P.svgPagesToPdf([svg], { fonts, fontkit });
    eq(r.stats.images, 1);
    eq(r.stats.skipped, { foreignObject: 1 });
    const d = await PDFDocument.load(r.bytes);
    ok(d.getPageCount() === 1);
  });

  await test('svgpdf: a stopped job stops', async () => {
    const ac = new AbortController(); ac.abort();
    await throws(() => P.svgPagesToPdf([page('')], { fonts, fontkit, signal: ac.signal }), /cancelled/);
  });

  const content = async bytes => { // all page content streams, decoded
    const { PDFDocument: D, PDFName, decodePDFRawStream } = await import('../vendor/pdf-lib/pdf-lib.esm.min.js');
    const d = await D.load(bytes);
    let out = '';
    for (const pg of d.getPages()) {
      const c = pg.node.Contents();
      const list = c.asArray ? c.asArray() : [c];
      for (const ref of list) { const st = d.context.lookup(ref); out += new TextDecoder('latin1').decode(decodePDFRawStream(st).decode()) + '\n'; }
    }
    return { out, doc: d };
  };

  await test('svgpdf review: gradient and pattern fills become one stand-in colour and are counted', async () => {
    const svg = page(`<defs><linearGradient id="g"><stop offset="0" stop-color="#000000"/><stop offset="1" style="stop-color:#ffffff"/></linearGradient>` +
      `<pattern id="p" width="4" height="4"><rect width="4" height="4" fill="#ff0000"/></pattern></defs>` +
      `<rect x="0" y="0" width="100" height="50" fill="url(#g)"/><rect x="0" y="60" width="100" height="50" fill="url(#p)"/>` +
      `<text x="10" y="30" font-size="20" fill="#ffffff">흰 글자</text>`);
    const r = await P.svgPagesToPdf([svg], { fonts, fontkit });
    eq(r.stats.approx, { gradient: 1, pattern: 1 });
    const { out } = await content(r.bytes);
    ok(/0\.5 0\.5 0\.5 rg/.test(out), 'grey = average of black and white');
    ok(/1 0 0 rg/.test(out), 'pattern background red');
  });

  await test('svgpdf review: see-through text and group opacity use a graphics state; fully hidden draws nothing', async () => {
    const svg = page(`<g opacity="0.5"><text x="10" y="30" font-size="20" fill-opacity="0.4">반투명</text><rect x="0" y="40" width="10" height="10" fill="#000"/></g>` +
      `<g opacity="0"><text x="10" y="90" font-size="20">안보임</text></g>`);
    const r = await P.svgPagesToPdf([svg], { fonts, fontkit });
    const { out, doc: d } = await content(r.bytes);
    const res = d.getPage(0).node.Resources();
    const g = res.lookup(d.context.obj('ExtGState'));
    ok(g && g.keys().length === 2, 'two states: group 0.5 and text 0.4×0.5');
    ok((out.match(/\/GS-?\d*\s+gs/g) || []).length >= 2, 'states used');
    const txt = (await read(r.bytes))[0].text;
    ok(txt.includes('반투명') && !txt.includes('안보임'), txt);
  });

  await test('svgpdf review: an SVG picture is drawn as vectors; a picture nothing can decode is counted, not silent', async () => {
    const inner = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect x="0" y="0" width="10" height="10" fill="#00ff00"/><text x="1" y="8" font-size="5">벡터</text></svg>`;
    const svg = page(`<image x="10" y="10" width="100" height="100" href="data:image/svg+xml;base64,${Buffer.from(inner).toString('base64')}"/>` +
      `<image x="10" y="200" width="50" height="50" href="data:image/x-wmf;base64,AAAA"/>` +
      `<image x="10" y="300" width="50" height="50" href="data:image/gif;base64,R0lGODlhAQABAAAAACw="/>`);
    const asked = [];
    const r = await P.svgPagesToPdf([svg], { fonts, fontkit, decodeImage: async (h, o) => { asked.push(h.slice(5, 15)); return null; } });
    eq(r.stats.skipped, { image: 2 });
    eq(asked, ['image/x-wm', 'image/gif;']);
    ok((await read(r.bytes))[0].text.includes('벡터'), 'text inside the SVG picture is real text');
    ok(/0 1 0 rg/.test((await content(r.bytes)).out), 'green box drawn');
  });

  await test('svgpdf review: rounded boxes and arcs are curves; "Z" followed by a number does not hang', async () => {
    const ops = [];
    ok(P.svgPath(ops, [1, 0, 0, 1, 0, 0], 'M0 0 L10 0 Z 5 5 L 1 1'));
    ok(ops.length < 20);
    const arc = P.arcToBeziers(0, 0, 10, 10, 0, 0, 1, 20, 0);
    eq(arc.length, 2, 'half circle = two quarter curves');
    const mid = arc[0].slice(4, 6);
    ok(Math.abs(mid[0] - 10) < 1e-6 && Math.abs(Math.abs(mid[1]) - 10) < 1e-6, `top of the half circle: ${mid}`);
    const svg = page(`<rect x="10" y="10" width="100" height="50" rx="8" fill="#000"/><path d="M10 100 A 20 20 0 0 1 50 100" stroke="#000" fill="none"/>`);
    const { out } = await content((await P.svgPagesToPdf([svg], { fonts, fontkit })).bytes);
    ok((out.match(/ c\n/g) || []).length >= 6, 'curves in the stream');
  });

  // the real engine on the public samples (rhwp WebAssembly runs in Node too)
  const M = await import('../vendor/rhwp/rhwp.js');
  M.initSync({ module: readFileSync(V('rhwp/rhwp_bg.wasm')) });
  const want = '배포용 시험 문서입니다. 가나다 ABC 123.둘째 문단: 특수문자 ① ※ ▶ ☐ 〇 — “따옴표”마지막 문단 끝.항목값속도빠름';
  for (const f of ['plain.hwp', 'plain.hwpx', 'dist.hwp']) {
    await test(`svgpdf: ${f} through rhwp → 1 page, every character as in Hancom's own PDF, words spaced`, async () => {
      const doc = new M.HwpDocument(new Uint8Array(readFileSync(join(root, 'samples', 'public', 'hwp', f))));
      const svgs = []; for (let i = 0; i < doc.pageCount(); i++) svgs.push(doc.renderPageSvg(i));
      doc.free();
      const r = await P.svgPagesToPdf(svgs, { fonts, fontkit, title: 'plain' });
      const pg = await read(r.bytes);
      eq(pg.length, 1);
      // every character as in Hancom's PDF; word spaces inside sentences exactly (table cells side by side may get one)
      eq(pg[0].text.replace(/\s/g, ''), want.replace(/\s/g, ''));
      ok(pg[0].text.includes('배포용 시험 문서입니다. 가나다 ABC 123.') && pg[0].text.includes('둘째 문단: 특수문자 ① ※ ▶ ☐ 〇 — “따옴표”'), pg[0].text);
      eq(r.stats.missing, 0);
    });
  }
}
