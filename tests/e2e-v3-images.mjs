// v3 image tools in real Chrome: batch convert/rename incl. HEIC, hidden-info removal, fit to size, photo → scan.
import { join } from 'node:path';
import { openApp, upload, shot, overflowScan, S } from './lib.mjs';
import { run, pdfPages } from './e2e-v3-pdf.mjs';

const idOf = (page, name) => page.evaluate(n => window.filebox.state.items.findLast(i => i.name === n)?.id, name);
const buf = b64 => Buffer.from(b64, 'base64');
const jpgSize = b => { for (let p = 2; p < b.length;) { const m = b[p + 1]; const len = b.readUInt16BE(p + 2); if (m >= 0xC0 && m <= 0xC2) return [b.readUInt16BE(p + 7), b.readUInt16BE(p + 5)]; p += 2 + len; } return null; };

export default async function ({ browser, test, eq, ok }) {
  for (const [w, hgt, dpr, mobile, tag] of [[1440, 900, 1, false, 'desk'], [390, 844, 3, true, 'phone']]) {
    const page = await openApp(browser, { width: w, height: hgt, dpr, mobile });
    await upload(page, ['photo.heic', 'photo-big.jpg', 'img-gps.jpg', 'img-meta.png', 'img-gps.webp', 'img.gif', 'doc-photo.jpg'].map(f => join(S, f)));
    await page.waitForFunction(() => window.filebox.state.items.every(i => !i.annotating), { timeout: 20000 });

    await test(`${tag}: GPS photo is flagged; image tools listed`, async () => {
      const gps = await idOf(page, 'img-gps.jpg');
      const flags = await page.evaluate(id => window.filebox.state.items.find(i => i.id === id).flags, gps);
      ok(flags?.some(f => /GPS/.test(f[1])), JSON.stringify(flags));
      await page.evaluate(id => window.filebox.select([id]), gps);
      const tools = await page.$$eval('[data-op]', els => els.map(e => e.dataset.op));
      for (const t of ['img-convert', 'img-strip', 'img-fit', 'photo-scan', 'images-to-pdf']) ok(tools.includes(t), `missing ${t}`);
      ok(await page.$eval('[data-op="img-strip"]', e => e.classList.contains('suggest')), 'strip suggested');
      await page.click('[data-op="img-convert"]');
      await shot(page, `v3-${tag}-image-tools`);
      eq(await overflowScan(page), [], 'overflow');
    });

    await test(`${tag}: HEIC + JPG → resized JPGs with numbered names`, async () => {
      const outs = await run(page, 'img-convert', [await idOf(page, 'photo.heic'), await idOf(page, 'photo-big.jpg')], { format: 'jpg', maxSide: 800, rename: '여행_{n}' });
      eq(outs.map(o => o.name), ['여행_01.jpg', '여행_02.jpg']);
      eq(jpgSize(buf(outs[0].b64)), [800, 534]);
      eq(jpgSize(buf(outs[1].b64)), [800, 600]);
    });

    await test(`${tag}: hidden info removed (jpg/png/webp lossless, gif redrawn)`, async () => {
      const ids = await Promise.all(['img-gps.jpg', 'img-meta.png', 'img-gps.webp', 'img.gif'].map(n => idOf(page, n)));
      const outs = await run(page, 'img-strip', ids);
      eq(outs.map(o => o.name), ['img-gps_정보지움.jpg', 'img-meta_정보지움.png', 'img-gps_정보지움.webp', 'img_정보지움.png']);
      ok(/위치/.test(outs[0].note), outs[0].note);
      ok(!buf(outs[0].b64).includes('Exif') && !buf(outs[0].b64).includes('TestCam'));
      ok(!buf(outs[1].b64).includes('secret-author'));
      ok(!buf(outs[2].b64).includes('EXIF'));
      // the cleaned photo is no longer flagged
      const flags = await page.evaluate(id => window.filebox.state.items.find(i => i.id === id).flags || [], outs[0].id);
      ok(!flags.some(f => /GPS/.test(f[1])), JSON.stringify(flags));
    });

    await test(`${tag}: photo fits under 120 KB`, async () => {
      const [o] = await run(page, 'img-fit', [await idOf(page, 'photo-big.jpg')], { targetKB: 120 });
      ok(o.size <= 120 * 1024 && o.size > 40 * 1024, `${o.size}`);
      eq(o.name, 'photo-big_120KB.jpg');
    });

    await test(`${tag}: photo of paper → 1-page scan PDF (auto corners)`, async () => {
      const [o] = await run(page, 'photo-scan', [await idOf(page, 'doc-photo.jpg')], { mode: 'bw', output: 'pdf' });
      const pp = await pdfPages(o.b64);
      eq(pp.length, 1);
      // marked corners give edges ≈ 864 × 1158 px (the paper was shot at an angle)
      ok(Math.abs(pp[0].h / pp[0].w - 1158 / 864) < 0.04, `aspect ${pp[0].w}x${pp[0].h}`);
      eq(page.errors, []);
    });

    await test(`${tag}: scan view — corners shown, saves`, async () => {
      await page.evaluate(id => { window.filebox.openView('photo-scan', [id]); }, await idOf(page, 'doc-photo.jpg'));
      await page.waitForSelector('.scanprev canvas', { timeout: 30000 });
      eq(await page.$$eval('.scanpt', e => e.length), 4);
      // drag corner 0 to photo pixel (500, 400): screen ↔ photo mapping must respect the letterbox bars
      const pts = await page.evaluate(() => {
        const svg = document.querySelector('.scansvg'), M = svg.getScreenCTM();
        const c = document.querySelector('.scanpt');
        const at = (x, y) => { const p = new DOMPoint(x, y).matrixTransform(M); return [p.x, p.y]; };
        return { from: at(+c.getAttribute('cx'), +c.getAttribute('cy')), to: at(500, 400) };
      });
      await page.mouse.move(...pts.from); await page.mouse.down();
      await page.mouse.move(...pts.to, { steps: 5 }); await page.mouse.up();
      const p0 = await page.$eval('.scanpt', c => [+c.getAttribute('cx'), +c.getAttribute('cy')]);
      ok(Math.abs(p0[0] - 500) < 6 && Math.abs(p0[1] - 400) < 6, `dragged to ${p0}`);
      // then the keyboard moves it from where it is now (not from where it started)
      await page.evaluate(() => document.querySelector('.scanpt').focus());
      await page.keyboard.press('ArrowLeft');
      const p1 = await page.$eval('.scanpt', c => [+c.getAttribute('cx'), +c.getAttribute('cy')]);
      ok(Math.abs(p1[0] - (p0[0] - 6)) < 1 && p1[1] === p0[1], `key moved to ${p1}`);
      await shot(page, `v3-${tag}-scan`);
      eq(await overflowScan(page, '#sheet'), [], 'overflow');
      const before = await page.evaluate(() => window.filebox.state.items.length);
      await page.$$eval('#sheet .afoot .btn.primary', b => b[0].click());
      await page.waitForFunction(n => window.filebox.state.items.length > n, { timeout: 30000 }, before);
      eq(await page.evaluate(() => window.filebox.state.items.at(-1).name), 'doc-photo_스캔.pdf');
      eq(page.errors, []);
    });
    if (tag === 'desk') await test(`${tag}: v9.3 batch conversion: one broken picture stops every lane, nothing reports progress afterwards`, async () => {
      const r = await page.evaluate(async () => {
        const { OPS } = await import('./js/ops/registry.js');
        const op = OPS.find(o => o.id === 'img-convert');
        const good = await new Promise(res => { const c = document.createElement('canvas'); c.width = c.height = 600; c.getContext('2d').fillRect(0, 0, 300, 300); c.toBlob(res, 'image/png'); });
        const items = Array.from({ length: 12 }, (_, i) => ({ name: `p${i}.png`, blob: i === 3 ? new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3])]) : good, det: { ext: 'png' } }));
        let calls = 0, after = 0, ended = false;
        const ctx = { signal: new AbortController().signal, progress: () => { calls++; if (ended) after++; }, log: () => {} };
        let msg = '';
        try { await op.run(items, { format: 'jpg', maxSide: 0, quality: 80, rename: '{name}' }, ctx); } catch (e) { msg = e.message; }
        ended = true;
        await new Promise(r => setTimeout(r, 600));
        return { msg, calls, after };
      });
      ok(/열지 못했/.test(r.msg), r.msg);
      eq(r.after, 0, 'no progress after the error');
      ok(r.calls < 12, `stopped early (${r.calls} done)`);
    });
    await page.close();
  }
}
