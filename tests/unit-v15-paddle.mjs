// v15: the plain-math parts of accurate text recognition (js/core/paddle.js): input size, box finding (rotated
// rectangles), CTC decoding, word boxes, reading order (two columns), spacing measured in the picture.
import { detSize, convexHull, minAreaRect, detBoxes, ctcDecode, wordBoxes, readingOrder, lineGaps, spaceRule, joinSpaced, otsu, recWidth, upright } from '../js/core/paddle.js';

const near = (a, b, d = 1) => Math.abs(a - b) <= d;

export default function ({ test, eq, ok }) {
  test('v15 paddle: finder input size — longer side at most 2048, multiples of 32', () => {
    eq(detSize(2481, 3507), [1440, 2048]);
    // small pictures are enlarged until the shorter side is 736 (small text is found), never past 2048
    eq(detSize(500, 300), [1216, 736]);
    eq(detSize(10, 10), [736, 736]);
    eq(detSize(4000, 200), [2048, 96]);
    eq(detSize(1000, 800), [992, 800]); // already big enough: only rounded to 32
  });

  test('v15 paddle: smallest rotated rectangle, angle within ±45°', () => {
    const a = 0.2, c = Math.cos(a), s = Math.sin(a);
    const pts = [];
    for (const [u, v] of [[-50, -10], [50, -10], [50, 10], [-50, 10], [0, 0], [20, 5]]) pts.push([100 + u * c - v * s, 80 + u * s + v * c]);
    const r = minAreaRect(convexHull(pts));
    ok(near(r.w, 100, 0.01) && near(r.h, 20, 0.01), `size ${r.w} x ${r.h}`);
    ok(near(r.angle, 0.2, 1e-6) && near(r.cx, 100, 1e-6) && near(r.cy, 80, 1e-6), JSON.stringify(r));
    // a tall box stays upright (no 90° turn): w is the horizontal side
    const t = minAreaRect(convexHull([[0, 0], [10, 0], [10, 40], [0, 40]]));
    ok(near(t.w, 10, 1e-6) && near(t.h, 40, 1e-6) && near(t.angle, 0, 1e-9), JSON.stringify(t));
  });

  test('v15 paddle: boxes from a probability map — two lines, a faint blot dropped, scaled to the picture', () => {
    const W = 200, H = 100, p = new Float32Array(W * H);
    for (let y = 20; y < 30; y++) for (let x = 20; x < 180; x++) p[y * W + x] = 0.9;
    for (let y = 60; y < 70; y++) for (let x = 20; x < 100; x++) p[y * W + x] = 0.8;
    for (let y = 85; y < 95; y++) for (let x = 150; x < 160; x++) p[y * W + x] = 0.35; // above 0.3, mean under 0.5
    const b = detBoxes(p, W, H, 400, 200).sort((a, c) => a.cy - c.cy);
    eq(b.length, 2);
    ok(near(b[0].cx, 200 + 2, 4) && near(b[0].cy, 50 + 1, 3), `centre ${b[0].cx},${b[0].cy}`);
    // grown by area * 1.6 / perimeter on each side: 161 x 11 → d ≈ 8.2
    ok(near(b[0].w, (161 + 16.4) * 2, 3) && near(b[0].h, (11 + 16.4) * 2, 3), `size ${b[0].w} x ${b[0].h}`);
  });

  test('v15 paddle: CTC decoding drops blanks and repeats, keeps steps and confidence', () => {
    const keys = ['가', '나', 'A'];
    const C = keys.length + 2, seq = [1, 1, 0, 1, 2, 2, 4, 3, 0]; // 가 가 _ 가 나 나 ' ' A _
    const probs = new Float32Array(seq.length * C);
    seq.forEach((c, t) => { probs[t * C + c] = 0.9; probs[t * C + ((c + 1) % C)] = 0.1; });
    const d = ctcDecode(probs, seq.length, C, keys);
    eq(d.text, '가가나 A');
    eq(d.steps, [0, 3, 4, 6, 7]);
    ok(near(d.conf, 0.9, 1e-6));
    eq(recWidth([{ w: 100, h: 10 }]), 480);
    eq(recWidth([{ w: 10, h: 10 }]), 320);
  });

  test('v15 paddle: word boxes along the line from the character steps', () => {
    const line = { text: 'ab cd', cx: 100, cy: 50, w: 200, h: 20, angle: 0 };
    const ws = wordBoxes(line, { steps: [2, 6, 6, 14, 18], stepW: 8, scale: 1, conf: 0.9 });
    eq(ws.map(w => w.text), ['ab', 'cd']);
    ok(ws[0].box.x0 < ws[0].box.x1 && ws[0].box.x1 < ws[1].box.x0, JSON.stringify(ws.map(w => w.box)));
    ok(near(ws[0].box.y0, 40) && near(ws[1].box.y1, 60), 'height of the line');
    eq(ws[0].conf, 90);
    // coverage: glyphs 32 px wide centred on their steps; the word's box spans its first to last glyph whole
    const L2 = { text: '가나다 라', cx: 300, cy: 50, w: 600, h: 48, angle: 0 };
    const w2 = wordBoxes(L2, { steps: [10, 14, 18, 18, 30], stepW: 8, scale: 1, conf: 0.9 });
    const g = s => [(s + 0.5) * 8 - 16, (s + 0.5) * 8 + 16];
    ok(w2[0].cover.x0 <= g(10)[0] && w2[0].cover.x1 >= g(18)[1], JSON.stringify(w2[0].cover));
    ok(w2[1].cover.x0 <= g(30)[0] && w2[1].cover.x1 >= g(30)[1], `one-syllable word ${JSON.stringify(w2[1].cover)}`);
    ok(w2[0].cover.x1 < w2[1].cover.x0, 'words stay apart');
    ok(w2[0].box.x1 < w2[1].box.x0 - 40, 'snug boxes keep the space between words (text layer)');
    // a one-character line: the default advance (36 of 48 px) still covers it
    const w3 = wordBoxes({ text: '김', cx: 100, cy: 24, w: 200, h: 48, angle: 0 }, { steps: [12], stepW: 8, scale: 1, conf: 0.9 });
    ok(w3[0].cover.x0 <= 100 - 16 && w3[0].cover.x1 >= 100 + 16, JSON.stringify(w3[0].cover));
  });

  test('v15 paddle: upright — a tall box is a line written top to bottom', () => {
    const t = upright({ cx: 50, cy: 200, w: 30, h: 300, angle: 0.02, coreW: 20, coreH: 290 });
    ok(Math.abs(t.angle - (0.02 + Math.PI / 2)) < 1e-9 && t.w === 300 && t.h === 30 && t.coreW === 290 && t.coreH === 20, JSON.stringify(t));
    const flat = { cx: 50, cy: 200, w: 300, h: 30, angle: 0 };
    eq(upright(flat), flat);
    eq(upright({ cx: 0, cy: 0, w: 30, h: 40, angle: 0 }).w, 30); // a single square-ish character stays
  });

  test('v15 paddle: reading order — two columns one after the other, a heading first', () => {
    const L = (x0, y0) => ({ x0, y0, x1: x0 + 400, y1: y0 + 20 });
    const bs = [L(0, 0), L(0, 40), L(500, 40), L(0, 70), L(500, 70), L(0, 100), L(500, 100)];
    bs[0] = { x0: 0, y0: 0, x1: 900, y1: 25 }; // heading across both columns
    eq(readingOrder(bs), [0, 1, 3, 5, 2, 4, 6]);
    // a table (short cells, wide gaps) is read row by row, not column by column
    const C = (x0, y0) => ({ x0, y0, x1: x0 + 80, y1: y0 + 20 });
    eq(readingOrder([C(0, 0), C(200, 0), C(400, 0), C(0, 40), C(200, 40), C(400, 40)]), [0, 1, 2, 3, 4, 5]);
    // a tilted page (6°): three lines whose straight boxes overlap are still read top to bottom
    const a = 0.105, R = (cx, cy) => ({ cx, cy, w: 900, h: 30, angle: a });
    const tilted = [R(500, 200), R(500 - 45 * Math.sin(a) * 2, 200 + 45 * Math.cos(a) * 2), R(500 - 45 * Math.sin(a), 200 + 45 * Math.cos(a))];
    eq(readingOrder(tilted), [0, 2, 1]);
    // grown boxes (the reader's margin) overlap the next line; the text's own height (coreH) is used to order
    const grown = [0, 1, 2].map(k => ({ cx: 500 - k * 6, cy: 100 + k * 40, w: 900, h: 80, angle: 0.01, coreW: 860, coreH: 30 }));
    eq(readingOrder(grown), [0, 1, 2]);
    // one row of words: left to right
    eq(readingOrder([{ x0: 200, y0: 0, x1: 260, y1: 20 }, { x0: 0, y0: 2, x1: 60, y1: 22 }, { x0: 100, y0: 1, x1: 180, y1: 21 }]), [1, 2, 0]);
  });

  test('v15 paddle: spacing measured in the picture — word gap vs syllable gap, dark lines too', () => {
    // a 48-high strip: syllables 24 px wide, 3 px apart, a word gap of 14 px between the 2nd and 3rd
    const w = 160, h = 48, g = new Uint8Array(w * h).fill(240);
    const xs = [10, 37, 78, 105];
    for (const x0 of xs) for (let y = 10; y < 38; y++) for (let x = x0; x < x0 + 24; x++) if ((x + y) % 3) g[y * w + x] = 20;
    const stepW = 8, chars = xs.map((x, i) => ({ ch: '가나다라'[i], step: Math.round((x + 12) / stepW - 0.5) }));
    const gaps = lineGaps(chars, g, w, h, stepW);
    ok(gaps[1] < 0.2 && gaps[2] > 0.45 && gaps[3] < 0.2, `gaps ${gaps.map(x => x.toFixed(2))}`);
    const sp = spaceRule(gaps);
    eq(sp, [false, false, true, false]);
    eq(joinSpaced(chars, sp).text, '가나 다라');
    eq(spaceRule(lineGaps(chars, g.map(v => 255 - v), w, h, stepW)), [false, false, true, false], 'light text on dark');
    // a wide font: syllable gaps up to 0.39, word gaps from 0.61 — a fixed 0.3 would space every syllable
    const wide = [0, 0.26, 0.32, 0.71, 0.23, 0.32, 0.61, 0.32, 0.26, 0.23];
    eq(spaceRule(wide).map((x, i) => x ? i : -1).filter(i => i > 0), [3, 6]);
    // the reader's own space counts from 0.6 of the cut; a short line uses the fixed cut (0.45)
    eq(spaceRule([0, 0.3, 0.1], [false, true, false]), [false, true, false]);
    eq(spaceRule([0, 0.3, 0.1]), [false, false, false]);
    ok(otsu(g) >= 20 && otsu(g) < 240, `otsu ${otsu(g)}`);
  });
}
