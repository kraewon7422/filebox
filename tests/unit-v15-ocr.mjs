// v15: OCR clean-up (table rules erased, solid bars kept), the blank row a page is cut at for two readers, and the
// word-by-word choice between the Korean and the Korean+English readings.
import { toGray, removeRules, blankRow, unevenLight } from '../js/core/ocrprep.js';
import { pickWord, refineWords, fixChars } from '../js/lib/ocr.js';

/** a white page with "letters" (short bars) on rows `rows` */
function page(w, h, rows = []) {
  const g = new Uint8Array(w * h).fill(250);
  for (const y0 of rows) for (let x = 40; x < w - 40; x++) {
    if (x % 23 > 15) continue;
    for (let y = y0; y < y0 + 20; y++) if ((y - y0) % 7 < 4 || x % 23 < 3) g[y * w + x] = 20;
  }
  return g;
}

const k2 = (text, conf) => ({ text, conf });

export default function ({ test, eq, ok }) {
  test('v15 ocr: thin table rules are erased, letters and a solid bar stay', () => {
    const w = 800, h = 400;
    const g = page(w, h, [100, 200]);
    for (let x = 20; x < 780; x++) g[60 * w + x] = g[61 * w + x] = 0; // a horizontal rule, 2 px
    for (let y = 50; y < 350; y++) g[y * w + 30] = 0; // a vertical rule
    for (let y = 300; y < 340; y++) for (let x = 100; x < 700; x++) g[y * w + x] = 40; // a solid bar (a header)
    const before = g.slice();
    const n = removeRules(g, w, h);
    ok(n > 1000, `rule pixels ${n}`);
    eq(g[60 * w + 400], 255, 'horizontal rule gone');
    eq(g[150 * w + 30], 255, 'vertical rule gone');
    eq(g[320 * w + 400], 40, 'solid bar kept');
    let same = 0, all = 0;
    for (let y = 100; y < 220; y++) for (let x = 45; x < 760; x++) { all++; if (g[y * w + x] === before[y * w + x]) same++; }
    ok(same / all > 0.995, `letters kept ${same}/${all}`);
    eq(removeRules(page(w, h, [100]), w, h), 0, 'a page of text has no rules');
    // a big heading letter's bar ('ㅡ' of a 150 px title: 130 x 10 px) is a letter, not a rule
    const big = page(w, h, []);
    for (let y = 200; y < 210; y++) for (let x = 300; x < 430; x++) big[y * w + x] = 10;
    eq(removeRules(big, w, h, { minLen: 60 }), 0, 'heading bar kept');
    eq(big[205 * w + 360], 10, 'heading bar untouched');
    const dark = page(w, h, [100]).map(v => 255 - v);
    for (let x = 20; x < 780; x++) dark[60 * w + x] = 255;
    eq(removeRules(dark, w, h), 0, 'a dark page is left alone');
  });

  test('v15 ocr: uneven light (a photographed page) told from a scan, a screen and a dark page', () => {
    const w = 1000, h = 1400;
    const scan = page(w, h, [100, 300, 500]);
    eq(unevenLight(scan, w, h), false, 'scan');
    const photo = scan.map((v, i) => { const x = i % w, y = (i / w) | 0; const light = 140 + 110 * (x / w) * (1 - y / h * 0.5); return Math.min(v, light) | 0; });
    eq(unevenLight(photo, w, h), true, 'photo with falling light');
    const screen = page(w, h, [100, 300]);
    for (let y = 0; y < h; y++) for (let x = 0; x < 60; x++) screen[y * w + x] = 235; // a light side bar
    eq(unevenLight(screen, w, h), false, 'screen with a light bar');
    eq(unevenLight(scan.map(v => 255 - v), w, h), false, 'dark page');
  });

  test('v15 ocr: blank row near the middle to cut a tall page at', () => {
    const w = 400, h = 1200;
    const rows = []; for (let y = 60; y < 1140; y += 36) rows.push(y); // 20 px lines, 16 px gaps
    const g = page(w, h, rows);
    const y = blankRow(g, w, h);
    ok(y >= 420 && y <= 780, `in the middle ${y}`);
    for (let k = 0; k < 20; k++) ok(g[y * w + 40 + k * 15] === 250, 'no ink on the cut');
    eq(blankRow(page(w, 600, [100]), w, 600), 0, 'short page: no cut');
  });

  test('v15 ocr: word choice by script — English from the mixed reading, Hangul from the Korean one', () => {
    const k = (text, conf) => ({ text, conf });
    eq(pickWord(k('058', 70), k('USB', 60)).text, 'USB');
    eq(pickWord(k('>\\00', 40), k('Python', 85)).text, 'Python');
    eq(pickWord(k('안팎으로', 80), k('AFORE', 90)).text, '안팎으로');
    eq(pickWord(k('안팎으로', 20), k('AFORE', 90)).text, 'AFORE', 'a very unsure Korean reading loses');
    eq(pickWord(k('실험', 60), k('실험', 70)).conf, 70, 'same script: surer one');
    // measured pairs: one-syllable scraps of English lose to a sure English reading; real Korean words win
    eq(pickWord(k('가', 82), k('The', 89)).text, 'The');
    eq(pickWord(k('약', 93), k('of', 83)).text, '약');
    eq(pickWord(k('평균', 90), k('BRE', 65)).text, '평균');
  });

  test('v15 ocr: refineWords swaps single words in place, one to one', () => {
    const box = (x0, x1) => ({ x0, y0: 0, x1, y1: 20 });
    const line = { from: 'ko', text: '파일은 058 에', box: box(0, 300), conf: 80, words: [
      { text: '파일은', conf: 85, box: box(0, 90) }, { text: '058', conf: 60, box: box(100, 160) }, { text: '에', conf: 90, box: box(170, 200) }] };
    const raw = { ko: [line], mix: [{ from: 'mix', text: 'x', box: box(0, 300), conf: 70, words: [
      { text: 'IhE', conf: 50, box: box(0, 90) }, { text: 'USB', conf: 75, box: box(102, 158) }, { text: '01', conf: 40, box: box(170, 200) }] }] };
    const [out] = refineWords([line], raw);
    eq(out.text, '파일은 USB 에');
    eq(out.words[1].text, 'USB');
    // a piece of a word does not replace the word; a sure number does not become letters
    const url = { from: 'ko', text: 'example.com', box: box(0, 300), conf: 80, words: [{ text: 'example.com', conf: 80, box: box(0, 300) }] };
    eq(refineWords([url], { ko: [url], mix: [{ words: [{ text: 'com', conf: 96, box: box(220, 300) }] }] })[0].text, 'example.com');
    eq(pickWord(k2('2024', 95), k2('ZOZA', 30)).text, '2024');
    // one wide other word over two kept lines is used for neither (no doubled text)
    const L = (y, t) => ({ from: 'ko', text: t, box: { x0: 0, y0: y, x1: 100, y1: y + 20 }, conf: 50, words: [{ text: t, conf: 50, box: { x0: 0, y0: y, x1: 100, y1: y + 20 } }] });
    const two = [L(0, '가'), L(22, '나')];
    const r2 = refineWords(two, { ko: two, mix: [{ words: [{ text: 'Wide', conf: 99, box: { x0: 0, y0: 0, x1: 100, y1: 42 } }] }] });
    eq(r2.map(l => l.text).join('|'), '가|나');
    // scraps: the Korean reading split "GitHub" into two syllables lying on the one English word
    const scr = { from: 'ko', text: '이 타 저장소', box: box(0, 400), conf: 80, words: [
      { text: '이', conf: 92, box: box(0, 40) }, { text: '타', conf: 87, box: box(42, 90) }, { text: '저장소', conf: 90, box: box(110, 200) }] };
    const [o2] = refineWords([scr], { ko: [scr], mix: [{ words: [{ text: 'GitHub', conf: 96, box: box(0, 92) }, { text: 'AE', conf: 70, box: box(110, 200) }] }] });
    eq(o2.text, 'GitHub 저장소');
  });

  test('v15 ocr: middle dot read as ㆍ is put back; grey from RGBA', () => {
    eq(fixChars('국어ㆍ수학'), '국어·수학');
    eq([...toGray(new Uint8ClampedArray([255, 255, 255, 255, 0, 0, 0, 255, 255, 0, 0, 255]), 3, 1)], [255, 0, 76]);
  });
}
