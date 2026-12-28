// v9.4: line-level fusion of the Korean-only and Korean+English readings.
export default async function ({ test, eq }) {
  const { fuseLines } = await import('../js/lib/ocr.js');
  const L = (text, x0, y0, x1, y1, conf) => ({ text, box: { x0, y0, x1, y1 }, conf, words: [{ text, conf, box: { x0, y0, x1, y1 } }] });

  await test('ocr v9.4: each line keeps the surer reading', () => {
    const ko = [L('실습을 정리했다', 0, 0, 500, 40, 95), L('너1\\1L 파일', 0, 60, 500, 100, 40)];
    const mix = [L('MES 정리했다', 0, 2, 500, 41, 70), L('HTML 파일', 0, 61, 500, 99, 88)];
    const r = fuseLines(ko, mix);
    eq(r.map(l => l.text), ['실습을 정리했다', 'HTML 파일']);
    eq(r.map(l => l.from), ['ko', 'mix']);
    eq(r[1].words.map(w => w.text), ['HTML 파일'], 'boxes come with the chosen reading');
  });

  await test('ocr v9.4: two-column order is kept; a line only one model saw goes into its column', () => {
    // left column: a1 a2 ; right column: b1 b2 (engine order = column by column)
    const ko = [L('a1', 0, 0, 200, 30, 90), L('a2', 0, 100, 200, 130, 90), L('b1', 300, 0, 500, 30, 90), L('b2', 300, 100, 500, 130, 90)];
    const mix = [L('a1', 0, 0, 200, 30, 80), L('b-mid', 300, 50, 500, 80, 85)];
    eq(fuseLines(ko, mix).map(l => l.text), ['a1', 'a2', 'b1', 'b-mid', 'b2']);
  });

  await test('ocr v9.4: one mixed-model line is not used for two Korean lines', () => {
    const ko = [L('윗줄', 0, 0, 500, 30, 50), L('아랫줄', 0, 25, 500, 55, 50)];
    const mix = [L('WIDE', 0, 0, 500, 55, 90)];
    const r = fuseLines(ko, mix);
    eq(r.filter(l => l.text === 'WIDE').length, 1);
  });
}
