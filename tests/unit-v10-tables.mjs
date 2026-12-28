// v10: finding tables from word positions and drawn lines.
export default async function ({ test, eq, ok }) {
  const T = await import('../js/core/tables.js');
  // a word at column x (left edge), line y (top), 10 pt high, 6 pt per letter
  const W = (s, x, y) => ({ s, x0: x, x1: x + 6 * [...s].length, y0: y, y1: y + 10 });
  const H = (y, x0, x1) => ({ x0, x1, y0: y - 0.5, y1: y + 0.5 });
  const V = (x, y0, y1) => ({ x0: x - 0.5, x1: x + 0.5, y0, y1 });

  await test('tables: a full grid, with a two-line cell and an empty cell', () => {
    const words = [W('이름', 105, 105), W('점수', 205, 105), W('메모', 305, 105),
      W('가람', 105, 125), W('88', 205, 125), W('첫', 305, 125), W('줄', 305, 137),
      W('나래', 105, 155), W('95', 205, 155)];
    const segs = [H(100, 100, 400), H(120, 100, 400), H(150, 100, 400), H(170, 100, 400),
      V(100, 100, 170), V(200, 100, 170), V(300, 100, 170), V(400, 100, 170)];
    const t = T.findTables(words, segs);
    eq(t.length, 1);
    eq(t[0].rows, [['이름', '점수', '메모'], ['가람', '88', '첫\n줄'], ['나래', '95', '']]);
    ok(t[0].ruled);
  });

  await test('tables: horizontal rules only (booktabs), several rows between two rules', () => {
    const words = [W('과목', 100, 105), W('평균', 200, 105),
      W('국어', 100, 125), W('81.5', 200, 125), W('수학', 100, 140), W('77', 200, 140), W('영어', 100, 155), W('90', 200, 155)];
    const segs = [H(100, 95, 260), H(120, 95, 260), H(170, 95, 260)];
    eq(T.findTables(words, segs).map(t => t.rows), [[['과목', '평균'], ['국어', '81.5'], ['수학', '77'], ['영어', '90']]]);
  });

  await test('tables: no lines at all, words in columns; a sentence above is not part of it', () => {
    let x = 100;
    const words = [...'이 문서의 표는 아래와 같다'.split(' ').map(s => { const w = W(s, x, 60); x = w.x1 + 3; return w; }),
      W('이름', 100, 100), W('반', 200, 100), W('번호', 260, 100),
      W('홍', 100, 115), W('길동', 112, 115), W('1', 200, 115), W('7', 260, 115),
      W('김', 100, 130), W('철수', 112, 130), W('2', 200, 130), W('12', 260, 130)];
    const t = T.findTables(words);
    eq(t.length, 1);
    eq(t[0].rows, [['이름', '반', '번호'], ['홍 길동', '1', '7'], ['김 철수', '2', '12']]);
    ok(!t[0].ruled);
  });

  await test('tables: prose, and prose framed by two page rules, give no table', () => {
    const sentence = (text, y) => { let x = 100; return text.split(' ').map(s => { const w = W(s, x, y); x = w.x1 + 3; return w; }); };
    const para = ['그날 아침 우리는 일찍 길을 나섰다', '안개가 짙어서 앞이 잘 보이지 않았고', '다리를 건너자 마을이 나타났다', '사람들은 벌써 장터에 모여 있었다']
      .flatMap((t, r) => sentence(t, 100 + r * 14));
    eq(T.findTables(para), []);
    eq(T.findTables(para, [H(90, 80, 500), H(160, 80, 500)]), []);
  });

  await test('tables: splitItem places words by their share of the letters', () => {
    eq(T.splitItem('가람  88', 0, 0, 60, 10).map(w => [w.s, w.x0, w.x1]), [['가람', 0, 20], ['88', 40, 60]]);
  });

  await test('tables: two same-width ruled tables on one page stay two tables', () => {
    const grid = (y) => [H(y, 100, 300), H(y + 20, 100, 300), H(y + 40, 100, 300), V(100, y, y + 40), V(200, y, y + 40), V(300, y, y + 40)];
    const words = [W('가', 105, 105), W('나', 205, 105), W('1', 105, 125), W('2', 205, 125),
      W('사이에 있는 문장', 100, 170),
      W('다', 105, 205), W('라', 205, 205), W('3', 105, 225), W('4', 205, 225)];
    const t = T.findTables(words, [...grid(100), ...grid(200)]);
    eq(t.map(x => x.rows), [[['가', '나'], ['1', '2']], [['다', '라'], ['3', '4']]]);
  });

  await test('tables: two booktabs tables of the same width, prose between them, stay apart', () => {
    const tbl = (y, a, b) => [W(a, 100, y + 5), W('값', 200, y + 5), W('x', 100, y + 25), W('1', 200, y + 25), W('y', 100, y + 40), W('2', 200, y + 40), W(b, 100, y + 55), W('3', 200, y + 55)];
    let x = 100;
    const prose = '두 표 사이에는 평범한 문장이 한 줄 있다'.split(' ').map(s => { const w = W(s, x, 190); x = w.x1 + 3; return w; });
    const words = [...tbl(100, '항목', 'z'), ...prose, ...tbl(220, '구분', 'w')];
    const segs = [H(100, 95, 260), H(120, 95, 260), H(170, 95, 260), H(220, 95, 260), H(240, 95, 260), H(290, 95, 260)];
    const t = T.findTables(words, segs);
    eq(t.length, 2);
    eq(t[0].rows[0], ['항목', '값']);
    eq(t[1].rows[0], ['구분', '값']);
    eq(t[0].rows.length, 4);
  });

  await test('tables: a line with one word space and one column gap splits at the column gap', () => {
    const l = T.textLines([W('홍', 100, 100), W('길동', 109, 100), W('95', 145, 100)]);
    eq(T.lineCells(l[0]).map(c => c.s), ['홍 길동', '95']);
  });

  await test('tables: rule pieces on one line merge whatever their order; distant pieces stay apart', () => {
    const r = T.rulesFrom([{ x0: 300, x1: 400, y0: 100, y1: 100 }, { x0: 0, x1: 100, y0: 100.5, y1: 100.5 }, { x0: 99, x1: 301, y0: 100.2, y1: 100.2 }, { x0: 600, x1: 700, y0: 100, y1: 100 }]);
    eq(r.h.map(l => [l.x0, l.x1]), [[0, 400], [600, 700]]);
  });

  await test('tables: a grid whose vertical pieces stop 3 pt short of each rule is still one table', () => {
    const ys = [113, 132, 169, 206], xs = [71, 222, 373];
    const segs = [...ys.map(y => H(y, 71, 373)), ...xs.flatMap(x => [[116, 129], [135, 166], [172, 203]].map(([a, b]) => V(x, a, b)))];
    const words = [0, 1, 2].flatMap(r => [0, 1].map(c => W(`${r}${c}`, xs[c] + 10, ys[r] + 5)));
    eq(T.findTables(words, segs).map(t => t.rows), [[['00', '01'], ['10', '11'], ['20', '21']]]);
  });
}
