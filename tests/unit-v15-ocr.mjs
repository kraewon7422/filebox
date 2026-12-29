// v15: OCR page clean-up (js/core/ocrprep.js) on drawn test pages: shadow flattened, dark page turned over, pale
// ink stretched, line height measured, enlargement chosen.
import { isDark, invert, flatten, stretch, lineHeight, scaleFor, prepare, toGray } from '../js/core/ocrprep.js';

/** a page w×h: paper `paper(x,y)`, lines of "text" (bars with gaps, like letters) `lh` px tall every `pitch` px */
function page(w, h, { lh = 20, pitch = 50, ink = 30, paper = () => 240, top = 40 } = {}) {
  const g = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) g[y * w + x] = paper(x, y);
  for (let y0 = top; y0 + lh < h - 20; y0 += pitch) {
    for (let x = 30; x < w - 30; x++) {
      if ((x % 23) > 15) continue; // gaps between letters
      for (let y = y0; y < y0 + lh; y++) if ((y - y0) % 7 < 4 || x % 23 < 3) g[y * w + x] = Math.min(g[y * w + x], ink * paper(x, y) / 240);
    }
  }
  return g;
}

export default function ({ test, eq, ok }) {
  test('v15 ocr prep: a shadow is flattened (paper white on both sides, ink still dark)', () => {
    const w = 600, h = 400;
    const shade = (x) => (x < 300 ? 235 : 95); // the right half in shadow
    const g = page(w, h, { paper: shade });
    const f = flatten(g, w, h);
    const at = (x, y) => f[y * w + x];
    ok(at(150, 20) > 245 && at(450, 20) > 245, `paper ${at(150, 20)} / ${at(450, 20)}`);
    // ink in the shadow: before, 95·30/240 ≈ 12 vs paper 95; after, both sides dark against white
    let inkL = 255, inkR = 255;
    for (let y = 40; y < 60; y++) { inkL = Math.min(inkL, at(31, y)); inkR = Math.min(inkR, at(331, y)); }
    ok(inkL < 60 && inkR < 60, `ink ${inkL} / ${inkR}`);
  });

  test('v15 ocr prep: dark pages are found and turned over; light ones are left', () => {
    const w = 300, h = 200;
    const light = page(w, h);
    ok(!isDark(light), 'light page');
    const dark = invert(page(w, h));
    ok(isDark(dark), 'dark page');
    const p = prepare(dark, w, h);
    ok(p.dark, 'reported');
    ok(p.gray[10 * w + 10] > 240, 'paper white after');
  });

  test('v15 ocr prep: pale ink is stretched to black, paper stays white', () => {
    const g = new Uint8Array(1000).fill(255);
    for (let i = 0; i < 300; i++) g[i] = 140 + (i % 20); // pale grey ink 140–159
    stretch(g);
    ok(g[0] < 15, `darkest ${g[0]}`);
    eq(g[999], 255);
  });

  test('v15 ocr prep: line height measured; small text enlarged, normal left, huge reduced', () => {
    const w = 800, h = 1000;
    for (const lh of [14, 20, 40]) {
      const m = lineHeight(page(w, h, { lh, pitch: lh * 2 + 6 }), w, h);
      ok(Math.abs(m - lh) <= 2, `lh ${lh} → ${m}`);
    }
    ok(Math.abs(scaleFor(16, 1000, 1000) - 2.25) < 0.01, 'small → ×2.25');
    eq(scaleFor(40, 1000, 1000), 1);
    ok(scaleFor(200, 1000, 1000) < 0.5, 'huge → smaller');
    eq(scaleFor(0, 1000, 1000), 1, 'no text found');
    // the pixel budget wins over the wish to enlarge
    ok(scaleFor(10, 4000, 4000) <= Math.sqrt(24e6 / 16e6) + 1e-9, 'budget');
  });

  test('v15 ocr prep: grey from RGBA', () => {
    const g = toGray(new Uint8ClampedArray([255, 255, 255, 255, 0, 0, 0, 255, 255, 0, 0, 255]), 3, 1);
    eq([...g], [255, 0, 76]);
  });
}
