// Regression tests for the v2 review findings.
export default async function ({ test, eq, ok }) {
  const { _test: A } = await import('../js/ops/archive.js');
  const { plainMarks } = await import('../js/core/textpdf.js');
  const alz = { ext: 'alz' };
  const item = (name, det = alz) => ({ name, det, blob: new Blob([name]) });

  await test('review2#3: split parts — duplicates ignored, stop at first gap', async () => {
    const first = item('x.alz');
    const a00 = item('x.a00'), a00b = item('X.A00'), a02 = item('x.a02');
    eq(A.volumesFor(first, [first, a00, a00b, a02]).length, 1, 'only .a00 (gap at .a01)');
    const a01 = item('x.a01');
    eq(A.volumesFor(first, [a02, a01, first, a00]).length, 3, 'sorted, complete');
  });
  await test('review2#7: .b00 is part 102; non-ALZ "report.c01" is not a part', async () => {
    eq(A.splitPart(item('x.b00')).n, 102);
    eq(A.splitPart(item('x.a99')).n, 101);
    eq(A.splitPart(item('report.c01', { ext: 'bin' })), null);
    eq(A.splitPart(item('x.vol3.egg', { ext: 'egg' })).n, 3);
  });
  await test('review2#6: 100k identical names stay fast and unique', async () => {
    const t0 = Date.now();
    const names = A.uniqueNames(Array.from({ length: 100000 }, () => ({ path: 'a.txt' })));
    ok(Date.now() - t0 < 2000, `${Date.now() - t0} ms`);
    eq(new Set(names).size, 100000);
    eq(names.slice(0, 3), ['a.txt', 'a (2).txt', 'a (3).txt']);
  });
  await test('review2#10: footnote marks [^n] → [n] for PDF/TXT', async () => {
    const d = plainMarks({ blocks: [{ type: 'p', text: '본문[^1] 끝[^12]' }, { type: 'table', cells: [['칸[^2]']] }], footnotes: [], headers: [] });
    eq(d.blocks[0].text, '본문[1] 끝[12]');
    eq(d.blocks[1].cells[0][0], '칸[2]');
  });
}
