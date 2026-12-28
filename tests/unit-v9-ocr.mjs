// v9.4: line-level fusion of the Korean-only and Korean+English readings.
export default async function ({ test, eq, ok }) {
  const { fuseLines } = await import('../js/lib/ocr.js');
  const L = (text, x0, y0, x1, y1, conf) => ({ text, box: { x0, y0, x1, y1 }, conf, words: [{ text, conf, box: { x0, y0, x1, y1 } }] });
  const texts = r => r.map(l => l.text);

  await test('ocr v9.4: each line keeps the surer reading', () => {
    const ko = [L('실습을 정리했다', 0, 0, 500, 40, 95), L('너1\\1L 파일', 0, 60, 500, 100, 40)];
    const mix = [L('MES 정리했다', 0, 2, 500, 41, 70), L('HTML 파일', 0, 61, 500, 99, 88)];
    const r = fuseLines(ko, mix);
    eq(texts(r), ['실습을 정리했다', 'HTML 파일']);
    eq(r.map(l => l.from), ['ko', 'mix']);
    eq(r[1].words.map(w => w.text), ['HTML 파일'], 'boxes come with the chosen reading');
  });

  await test('ocr v9.4 review: a sure fragment never replaces a whole line (the number stays)', () => {
    const ko = [L('신청인 연락처 010-1234-5678', 0, 0, 900, 40, 80)];
    const mix = [L('신청인', 0, 0, 200, 40, 95)];
    eq(texts(fuseLines(ko, mix)), ['신청인 연락처 010-1234-5678']);
  });

  await test('ocr v9.4 review: one wide line against two side-by-side lines is decided once (no doubling)', () => {
    const ko = [L('성명', 0, 0, 200, 40, 60), L('홍길동', 400, 0, 600, 40, 60)];
    const mix = [{ ...L('성명 홍길동', 0, 0, 600, 40, 90), words: [{ text: '성명', conf: 90, box: { x0: 0, y0: 0, x1: 200, y1: 40 } }, { text: '홍길동', conf: 90, box: { x0: 400, y0: 0, x1: 600, y1: 40 } }] }];
    const r = fuseLines(ko, mix);
    eq(texts(r), ['성명 홍길동']);
    const r2 = fuseLines(ko.map(l => ({ ...l, conf: 95 })), mix);
    eq(texts(r2), ['성명', '홍길동'], 'or both Korean lines, never both readings');
  });

  await test('ocr v9.4 review: a value only one reading saw stays in its row, next to its label', () => {
    const ko = [L('제목', 0, 0, 300, 40, 90), L('이메일:', 0, 100, 150, 140, 90), L('끝', 0, 200, 100, 240, 90)];
    const mix = [L('hong@example.com', 300, 102, 700, 138, 90), L('another', 300, 202, 600, 238, 90)];
    const r = fuseLines(ko, mix);
    eq(texts(r), ['제목', '이메일:', 'hong@example.com', '끝', 'another']);
  });

  await test('ocr v9.4: two-column reading order is kept', () => {
    const ko = [L('a1', 0, 0, 200, 30, 90), L('a2', 0, 100, 200, 130, 90), L('b1', 300, 0, 500, 30, 90), L('b2', 300, 100, 500, 130, 90)];
    const mix = [L('a1', 0, 0, 200, 30, 80), L('b-mid', 300, 50, 500, 80, 85)];
    eq(texts(fuseLines(ko, mix)), ['a1', 'a2', 'b1', 'b-mid', 'b2']);
  });

  await test('ocr v9.4: nothing is lost or doubled across a messy page', () => {
    const ko = [L('가', 0, 0, 100, 30, 70), L('나', 0, 25, 100, 55, 70), L('다', 0, 100, 100, 130, 99)];
    const mix = [L('GA NA', 0, 0, 100, 55, 90), L('DA', 0, 100, 100, 130, 50), L('extra', 0, 300, 100, 330, 60)];
    const r = texts(fuseLines(ko, mix));
    ok(r.join('|') === 'GA NA|다|extra', r.join('|'));
  });

  await test('ocr v9.4 review 2: a reading that covers one row of two cannot drop the other row', () => {
    const ko = [L('윗줄 전체 내용', 0, 0, 900, 40, 70), L('아랫줄 전체 내용 010-1234-5678', 0, 25, 900, 65, 70)];
    const mix = [L('top row all', 0, 0, 900, 40, 95), L('low', 0, 25, 100, 65, 95)];
    const r = texts(fuseLines(ko, mix));
    ok(r.includes('아랫줄 전체 내용 010-1234-5678'), r.join('|'));
  });

  await test('ocr v9.4 review 2: a mixed line across two columns keeps the Korean column order when Korean wins', () => {
    const ko = [L('a1', 0, 0, 200, 30, 95), L('a2', 0, 100, 200, 130, 95), L('b1', 300, 0, 500, 30, 95), L('b2', 300, 100, 500, 130, 95)];
    const mix = [{ ...L('a1 b1', 0, 0, 500, 30, 60), words: [{ text: 'a1', conf: 60, box: { x0: 0, y0: 0, x1: 200, y1: 30 } }, { text: 'b1', conf: 60, box: { x0: 300, y0: 0, x1: 500, y1: 30 } }] }];
    eq(texts(fuseLines(ko, mix)), ['a1', 'a2', 'b1', 'b2']);
  });

  await test('ocr v9.4 review 2: a same-row value goes next to its own label, not the other column', () => {
    const ko = [L('성명:', 0, 0, 120, 30, 95), L('a2', 0, 100, 200, 130, 95), L('주소:', 500, 0, 620, 30, 95), L('b2', 500, 100, 700, 130, 95)];
    const mix = [L('Hong', 140, 2, 300, 28, 90)];
    eq(texts(fuseLines(ko, mix)), ['성명:', 'Hong', 'a2', '주소:', 'b2']);
  });
}
