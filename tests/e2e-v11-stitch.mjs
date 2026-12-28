// v11: three chat screenshots (status bar with a changing clock, fixed input bar) → one picture, compared pixel by
// pixel with the true full chat (samples/generated/stitch-truth.png).
import { join } from 'node:path';
import { openApp, upload, shot, overflowScan, S } from './lib.mjs';

export default async function ({ browser, test, eq, ok }) {
  for (const [w, hgt, dpr, mobile, tag] of [[1440, 900, 1, false, 'desk'], [390, 844, 3, true, 'phone']]) {
    const page = await openApp(browser, { width: w, height: hgt, dpr, mobile });
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    const names = ['stitch_3.png', 'stitch_1.png', 'stitch_2.png', 'stitch_2.jpg', 'stitch-truth.png'];
    await upload(page, names.map(n => join(S, n)));
    const id = n => page.evaluate(n => window.filebox.state.items.find(i => i.name === n).id, n);
    const shots = [await id('stitch_3.png'), await id('stitch_1.png'), await id('stitch_2.png')];

    await test(`${tag}: the form fits`, async () => {
      await page.evaluate(ids => window.filebox.select(ids), shots);
      await page.click('[data-op="img-stitch"]');
      await new Promise(r => setTimeout(r, 300));
      await shot(page, `v11-${tag}-stitch-form`);
      eq(await overflowScan(page), [], 'overflow');
      await page.keyboard.press('Escape');
    });

    const compare = (ids, params) => page.evaluate(async (ids, params) => {
      const F = window.filebox;
      const [r] = await F.runOp('img-stitch', ids, params);
      const got = r;
      const truth = F.state.items.find(i => i.name === 'stitch-truth.png');
      const px = async b => { const im = await createImageBitmap(b); const c = new OffscreenCanvas(im.width, im.height); const g = c.getContext('2d'); g.drawImage(im, 0, 0); return g.getImageData(0, 0, im.width, im.height); };
      const a = await px(got.blob), t = await px(truth.blob);
      if (a.width !== t.width || a.height !== t.height) return { size: [a.width, a.height, t.width, t.height], name: r.name };
      let s = 0, worstRow = 0;
      for (let y = 0; y < a.height; y++) {
        let row = 0;
        for (let x = 0; x < a.width * 4; x += 4) row += Math.abs(a.data[y * a.width * 4 + x] - t.data[y * a.width * 4 + x]);
        s += row; worstRow = Math.max(worstRow, row / a.width);
        if (row / a.width > 5) (globalThis.__bad ||= []).push(y);
      }
      const bad = globalThis.__bad || []; globalThis.__bad = [];
      // alignment: rows 700–1500 (from the middle shot) against the truth moved by k rows; 0 must be clearly best
      const shift = k => { let d = 0; for (let y = 700; y < 1500; y++) for (let x = 0; x < a.width * 4; x += 4) d += Math.abs(a.data[y * a.width * 4 + x] - t.data[(y + k) * a.width * 4 + x]); return d / (800 * a.width); };
      const shifts = [-2, -1, 0, 1, 2].map(shift);
      return { name: r.name, mean: s / (a.width * a.height), worstRow, shifts, bad: bad.length ? [bad[0], bad[bad.length - 1], bad.length, a.height] : [] };
    }, ids, params);

    if (tag === 'desk') {
      await test('desk: PNG shots, picked out of order → sorted by name, joined exactly', async () => {
        const r = await compare(shots, { order: 'name', format: 'png' });
        ok(!r.size, 'size ' + JSON.stringify(r.size));
        eq(r.name, 'stitch_1_이어붙임.png');
        ok(r.mean < 0.01 && r.worstRow < 0.5, JSON.stringify(r));
      });
      await test('desk: shots in reverse (scrolled up) are joined the right way round', async () => {
        await upload(page, ['stitch_3.png', 'stitch_2.png', 'stitch_1.png'].map(n => join(S, n))); // workbench order 3, 2, 1
        const ids = await page.evaluate(() => window.filebox.state.items.slice(-3).map(i => i.id));
        const r = await compare(ids, { order: 'list', format: 'png' });
        ok(!r.size, 'size ' + JSON.stringify(r.size));
        ok(r.mean < 0.01, JSON.stringify(r));
      });
      await test('desk: a JPEG in the middle still joins at the right place', async () => {
        const r = await compare([await id('stitch_1.png'), await id('stitch_2.jpg'), await id('stitch_3.png')], { order: 'name', format: 'png' });
        ok(!r.size, 'size ' + JSON.stringify(r.size));
        // JPEG (quality 85) noise on text rows; the join itself must sit exactly: offset 0 far better than ±1, ±2
        ok(r.mean < 1.5, JSON.stringify(r));
        ok(r.shifts.every((v, k) => k === 2 || v > r.shifts[2] * 3), 'aligned: ' + r.shifts.map(v => v.toFixed(2)));
      });
    }
    ok(errors.length === 0, errors.join('\n'));
    await page.close();
  }
}
