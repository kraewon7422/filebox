// v10: DOCX/HWPX writers and PDF page → document blocks.
// a small well-formedness check: tags balance, attributes quoted, no bare & or <
function wellFormed(xml) {
  const body = xml.replace(/^<\?xml[^?]*\?>/, '');
  if (/&(?!amp;|lt;|gt;|quot;|apos;|#\d+;|#x[0-9a-f]+;)/i.test(body)) return false;
  const stack = [];
  for (const m of body.matchAll(/<(\/?)([A-Za-z_][\w:.-]*)((?:\s+[\w:.-]+="[^"<]*")*)\s*(\/?)>|<|>/g)) {
    if (!m[2]) return false; // a stray < or > that is not part of a tag
    if (m[1]) { if (stack.pop() !== m[2]) return false; } else if (!m[4]) stack.push(m[2]);
  }
  return stack.length === 0;
}
export default async function ({ test, eq, ok }) {
  const D = await import('../js/core/docwrite.js');
  const PD = await import('../js/core/pdfdoc.js');
  const Z = await import('../js/core/zip.js');
  const model = { title: '제목 <1>', blocks: [
    { type: 'p', text: '보고서', level: 1 }, { type: 'p', text: '가운데', align: 'center' },
    { type: 'p', text: 'A & B <c> "d"\n둘째 줄' }, { type: 'table', rows: [['가', '나'], ['1']] }, { type: 'pagebreak' }, { type: 'p', text: '끝', bold: true }] };
  const files = async bytes => {
    const blob = new Blob([bytes]), z = await Z.readZip(blob);
    const out = {};
    for (const e of z.entries) out[e.path] = new TextDecoder().decode(await Z.extractEntry(blob, e));
    return { out, z };
  };

  await test('docx: every part is well-formed XML; text, break, table and page break are there', async () => {
    const { out } = await files(await D.writeDocx(model));
    for (const [p, x] of Object.entries(out)) ok(wellFormed(x), `${p} is not well-formed`);
    const doc = out['word/document.xml'];
    ok(doc.includes('A &amp; B &lt;c&gt; &quot;d&quot;</w:t></w:r><w:r><w:br/><w:t xml:space="preserve">둘째 줄'), 'escaped text with a line break');
    ok(doc.includes('<w:pStyle w:val="Heading1"/>') && doc.includes('<w:jc w:val="center"/>') && doc.includes('<w:br w:type="page"/>'), 'heading, centre, page break');
    eq((doc.match(/<w:tc>/g) || []).length, 4, 'short row padded to 2 cells');
  });

  await test('hwpx: mimetype first and stored; parts well-formed; section has the text, table and a page break', async () => {
    const { out, z } = await files(await D.writeHwpx(model));
    eq(z.entries[0].path, 'mimetype');
    eq(out.mimetype, 'application/hwp+zip');
    for (const [p, x] of Object.entries(out)) if (p.endsWith('.xml') || p.endsWith('.hpf')) ok(wellFormed(x), `${p} is not well-formed`);
    const sec = out['Contents/section0.xml'];
    ok(sec.includes('<hp:secPr') && sec.indexOf('<hp:secPr') < sec.indexOf('보고서'), 'page setup in the first paragraph');
    ok(sec.includes('A &amp; B &lt;c&gt; &quot;d&quot;<hp:lineBreak/>둘째 줄'), 'escaped text with a line break');
    ok(sec.includes('rowCnt="2" colCnt="2"') && (sec.match(/<hp:tc /g) || []).length === 4, 'table 2×2');
    ok(/pageBreak="1"[^>]*>(?:(?!<\/hp:p>).)*끝/.test(sec), 'page break before the last paragraph');
  });

  // words on a page: 10 pt body lines 14 pt apart, 6 pt per letter
  const W = (s, x, y, h = 10) => ({ s, x0: x, x1: x + 6 * [...s].length * h / 10, y0: y, y1: y + h });
  await test('pdfdoc: wrapped lines join; short last line ends the paragraph; heading and centred line; page number dropped', () => {
    const words = [
      W('큰제목', 72, 60, 18),
      W('가운데', 280, 90),
      W('첫째줄이오른쪽끝까지간다첫째줄이오른쪽끝까지간다첫째줄이오른쪽끝까지간다첫째줄이오른', 72, 120), // to x = 72 + 6*48
      W('짧은끝줄', 72, 134),
      W('새문단', 72, 160),
      W('3', 295, 810),
    ];
    const b = PD.pageBlocks({ words, segs: [], width: 595, height: 842 });
    eq(b.map(x => [x.level || 0, x.align || '', x.text]), [[1, '', '큰제목'], [0, 'center', '가운데'], [0, '', `${words[2].s} 짧은끝줄`], [0, '', '새문단']]);
  });

  await test('pdfdoc: a table sits between paragraphs in page order', () => {
    const H = (y, x0, x1) => ({ x0, x1, y0: y - 0.5, y1: y + 0.5 }), V = (x, y0, y1) => ({ x0: x - 0.5, x1: x + 0.5, y0, y1 });
    const words = [W('위', 72, 80), W('가', 105, 105), W('나', 205, 105), W('1', 105, 125), W('2', 205, 125), W('아래', 72, 170)];
    const segs = [H(100, 100, 300), H(120, 100, 300), H(140, 100, 300), V(100, 100, 140), V(200, 100, 140), V(300, 100, 140)];
    const b = PD.pageBlocks({ words, segs, width: 595, height: 842 });
    eq(b.map(x => x.type === 'table' ? x.rows : x.text), ['위', [['가', '나'], ['1', '2']], '아래']);
  });

  // a page of prose: lines of `n` words each `ww` wide with 3 pt gaps, from x, starting at y, `pitch` apart
  const prose = (x, y, rows, { pitch = 14, n = 6, ww = 30, last = 2, tag = 'w' } = {}) => {
    const out = [];
    for (let r = 0; r < rows; r++) for (let i = 0; i < (r === rows - 1 ? last : n); i++) out.push({ s: `${tag}${r}_${i}`, x0: x + i * (ww + 3), x1: x + i * (ww + 3) + ww, y0: y + r * pitch, y1: y + r * pitch + 10 });
    return out;
  };
  await test('pdfdoc: two columns are read left then right, and are not taken for a table', () => {
    const words = [W('두단제목', 250, 50, 18), ...prose(72, 100, 10, { tag: 'L' }), ...prose(310, 100, 10, { tag: 'R' })];
    const b = PD.pageBlocks({ words, segs: [], width: 595, height: 842 });
    ok(!b.some(x => x.type === 'table'), 'no table: ' + JSON.stringify(b.map(x => x.type)));
    eq(b.length, 3, JSON.stringify(b.map(x => (x.text || '').slice(0, 20))));
    eq(b[0].text, '두단제목');
    ok(b[1].text.startsWith('L0_0') && b[1].text.endsWith('L9_1') && !b[1].text.includes('R'), 'left column is one paragraph');
    ok(b[2].text.startsWith('R0_0') && b[2].text.endsWith('R9_1'), 'right column after it');
  });
  await test('pdfdoc: a paragraph goes on from the left column foot to the right column top', () => {
    const left = prose(72, 100, 10, { tag: 'L', last: 6 }); // the left column ends on a full line
    const words = [...left, ...prose(310, 100, 10, { tag: 'R' })];
    const b = PD.pageBlocks({ words, segs: [], width: 595, height: 842 });
    eq(b.length, 1, JSON.stringify(b.map(x => (x.text || '').slice(0, 12))));
    ok(b[0].text.includes('L9_5 R0_0'), 'joined across the columns');
  });
  await test('pdfdoc: double-spaced lines still join; a one-column table with gaps is still a table', () => {
    const b = PD.pageBlocks({ words: prose(72, 100, 6, { pitch: 24 }), segs: [], width: 595, height: 842 });
    eq(b.length, 1, 'double spacing → one paragraph');
    const cells = [];
    for (let r = 0; r < 5; r++) for (const [c, x] of [[0, 72], [1, 250], [2, 420]]) cells.push(W(`c${r}${c}`, x, 100 + r * 16));
    const t = PD.pageBlocks({ words: cells, segs: [], width: 595, height: 842 });
    eq(t.map(x => x.type), ['table']);
  });
  await test('pdfdoc: line joins (hyphens, CJK) and page numbers', () => {
    eq(PD.joinLines('an exam-', 'ple'), 'an example');
    eq(PD.joinLines('COVID-', '19'), 'COVID-19');
    eq(PD.joinLines('K-', 'POP'), 'K-POP');
    eq(PD.joinLines('東京の', '天気'), '東京の天気');
    eq(PD.joinLines('반응 속도는', '온도에'), '반응 속도는 온도에');
    for (const s of ['3', '- 12 -', 'iv', 'XIV', '3 / 10', '5쪽']) ok(PD.isPageNumber(s), s);
    for (const s of ['Civil', 'ill', 'civic', 'Vivid', '2024년']) ok(!PD.isPageNumber(s), s);
  });
  await test('writers: centred heading in HWPX, tabs, very wide tables cut to 63 columns', async () => {
    const wide = [Array.from({ length: 70 }, (_, i) => `h${i}`), Array.from({ length: 70 }, (_, i) => `${i}`)];
    const m = { blocks: [{ type: 'p', text: '가운데 제목', level: 1, align: 'center' }, { type: 'p', text: '이름\t값' }, { type: 'table', rows: wide }] };
    const hx = (await files(await D.writeHwpx(m))).out;
    const sec = hx['Contents/section0.xml'], head = hx['Contents/header.xml'];
    ok(/<hh:paraPr id="5"[^>]*>.*?<hh:align horizontal="CENTER"[^>]*>.*?keepWithNext="1"/.test(head), 'paraPr 5 = centred heading');
    ok(/paraPrIDRef="5"[^>]*>(?:(?!<\/hp:p>).)*가운데 제목/.test(sec), 'centred heading uses it');
    ok(sec.includes('이름<hp:tab width="4000" leader="0" type="1"/>값'), 'HWPX tab');
    eq((sec.match(/<hp:tbl /g) || []).length, 2, 'two table pieces');
    ok(sec.includes('colCnt="63"') && sec.includes('colCnt="7"'), '63 + 7 columns');
    for (const [p, x] of Object.entries(hx)) if (p.endsWith('.xml')) ok(wellFormed(x), p);
    const doc = (await files(await D.writeDocx(m)))['out']['word/document.xml'];
    ok(doc.includes('이름</w:t><w:tab/><w:t xml:space="preserve">값'), 'DOCX tab');
    eq((doc.match(/<w:tbl>/g) || []).length, 2, 'two Word tables');
    ok(wellFormed(doc), 'document.xml');
  });

  // ragged-right columns: each line ends somewhere between 70 % and 100 % of its column
  const ragged = (x, y, rows, tag, colW = 220) => {
    const out = [];
    for (let r = 0; r < rows; r++) {
      const n = 5 + (r * 7) % 3; // 5–7 words of 30 pt
      for (let i = 0; i < n && x + i * 33 + 30 <= x + colW; i++) out.push({ s: `${tag}${r}_${i}`, x0: x + i * 33, x1: x + i * 33 + 30, y0: y + r * 14, y1: y + r * 14 + 10 });
    }
    return out;
  };
  await test('pdfdoc: ragged-right two columns stay apart (no left+right line glued)', () => {
    const words = [...ragged(72, 100, 30, 'L'), ...ragged(330, 100, 30, 'R')];
    const b = PD.pageBlocks({ words, segs: [], width: 595, height: 842 });
    const text = b.map(x => x.text).join(' | ');
    const firstR = text.indexOf('R0_0'), lastL = text.lastIndexOf('L29_');
    ok(lastL >= 0 && firstR > lastL, 'all of the left column before the right one');
    ok(!b.some(x => x.type === 'table'), 'no table');
  });
  await test('pdfdoc: full-width title and abstract above two columns, a caption across the middle', () => {
    const wide = (y, tag, rows) => prose(72, y, rows, { n: 13, ww: 33.5, last: 13, tag }); // lines across the page
    const words = [W('논문제목', 250, 40, 18), ...wide(70, 'A', 5),
      ...prose(72, 160, 12, { tag: 'L', last: 6 }), ...prose(310, 160, 12, { tag: 'R', last: 6 }),
      ...wide(340, 'C', 1),
      ...prose(72, 370, 12, { tag: 'M' }), ...prose(310, 370, 12, { tag: 'N' })];
    const b = PD.pageBlocks({ words, segs: [], width: 595, height: 842 });
    const t = b.map(x => x.text).join(' ');
    const at = s => t.indexOf(s);
    const order = ['논문제목', 'A0_0', 'L0_0', 'L11_5', 'R0_0', 'R11_5', 'C0_0', 'M0_0', 'M11_1', 'N0_0', 'N11_1'];
    for (let i = 1; i < order.length; i++) ok(at(order[i - 1]) >= 0 && at(order[i]) > at(order[i - 1]), `${order[i - 1]} before ${order[i]}`);
    ok(!b.some(x => x.type === 'table'), 'no table');
  });
  await test('pdfdoc: a lone centred title over two columns stays centred', () => {
    const words = [W('가운데제목', 268, 60), ...prose(72, 100, 10, { tag: 'L' }), ...prose(310, 100, 10, { tag: 'R' })];
    const b = PD.pageBlocks({ words, segs: [], width: 595, height: 842 });
    eq(b[0].text, '가운데제목');
    eq(b[0].align, 'center');
  });

  await test('pdfdoc: two prose "columns" with rules across the gap are a table, not columns', () => {
    const words = [...prose(72, 100, 10, { tag: 'L' }), ...prose(310, 100, 10, { tag: 'R' })];
    const segs = [100, 170, 240].map(y => ({ x0: 70, x1: 520, y0: y - 1.5 - 0.3, y1: y - 1.5 + 0.3 }));
    const cols = PD.pageBlocks({ words, segs: [], width: 595, height: 842 });
    const ruled = PD.pageBlocks({ words, segs, width: 595, height: 842 });
    ok(cols[0].text.startsWith('L0_0') && cols[0].text.includes('L9_1') && !cols[0].text.includes('R'), 'without rules: columns');
    ok(!ruled.some(b => b.type === 'p' && b.text.includes('L9_1') && !b.text.includes('R')), 'with rules: not read as a left column');
  });

  await test('pdfdoc: a full-width ruled table between two-column parts splits the page instead of cancelling the columns', () => {
    const H = (y, x0, x1) => ({ x0, x1, y0: y - 0.4, y1: y + 0.4 }), V = (x, y0, y1) => ({ x0: x - 0.4, x1: x + 0.4, y0, y1 });
    const cellWords = [W('가', 100, 255), W('나', 400, 255), W('1', 100, 275), W('2', 400, 275)];
    const segs = [H(250, 72, 520), H(270, 72, 520), H(290, 72, 520), V(72, 250, 290), V(296, 250, 290), V(520, 250, 290)];
    const words = [...prose(72, 100, 10, { tag: 'L', last: 6 }), ...prose(310, 100, 10, { tag: 'R', last: 6 }), ...cellWords,
      ...prose(72, 310, 10, { tag: 'M' }), ...prose(310, 310, 10, { tag: 'N' })];
    const b = PD.pageBlocks({ words, segs, width: 595, height: 842 });
    const seq = b.map(x => x.type === 'table' ? 'TABLE' : x.text.slice(0, 4).replace(/_.*/, '')).join(',');
    eq(seq, 'L0,TABLE,M0,N0', 'left+right of the top part joined (one paragraph runs across), table, then bottom left, bottom right');
  });
  await test('pdfdoc: a narrow ruled table centred across the gutter also splits the page', () => {
    const H = (y, x0, x1) => ({ x0, x1, y0: y - 0.4, y1: y + 0.4 }), V = (x, y0, y1) => ({ x0: x - 0.4, x1: x + 0.4, y0, y1 });
    const cellWords = [W('가', 190, 255), W('나', 330, 255), W('1', 190, 275), W('2', 330, 275)];
    const segs = [H(250, 180, 420), H(270, 180, 420), H(290, 180, 420), V(180, 250, 290), V(300, 250, 290), V(420, 250, 290)];
    const words = [...prose(72, 100, 10, { tag: 'L', last: 6 }), ...prose(310, 100, 10, { tag: 'R', last: 6 }), ...cellWords,
      ...prose(72, 310, 10, { tag: 'M' }), ...prose(310, 310, 10, { tag: 'N' })];
    const b = PD.pageBlocks({ words, segs, width: 595, height: 842 });
    const seq = b.map(x => x.type === 'table' ? 'TABLE' : x.text.slice(0, 4).replace(/_.*/, '')).join(',');
    eq(seq, 'L0,TABLE,M0,N0');
  });
  await test('pdfdoc: a centred heading in the left column, level with right-column text, stays in the band', () => {
    const left = prose(72, 114, 9, { tag: 'L' }), right = prose(310, 100, 10, { tag: 'R' });
    const words = [W('방법', 160, 100), ...left, ...right];
    const b = PD.pageBlocks({ words, segs: [], width: 595, height: 842 });
    const t = b.map(x => x.text).join(' | ');
    ok(t.indexOf('방법') < t.indexOf('L0_0') && t.indexOf('L8_1') < t.indexOf('R0_0'), t.slice(0, 80));
    ok(!/방법 R0_0/.test(t), 'heading not glued to right-column text');
  });
  await test('pdfdoc: a table without lines above two columns is still a table', () => {
    const cells = [];
    for (let r = 0; r < 4; r++) for (const [c, x] of [[0, 72], [1, 250], [2, 420]]) cells.push(W(`t${r}${c}`, x, 40 + r * 14));
    const words = [...cells, ...prose(72, 120, 10, { tag: 'L' }), ...prose(310, 120, 10, { tag: 'R' })];
    const b = PD.pageBlocks({ words, segs: [], width: 595, height: 842 });
    eq(b[0].type, 'table');
    eq(b[0].rows.length, 4);
  });
}
