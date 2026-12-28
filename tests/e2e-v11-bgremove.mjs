// v11: background removal in the browser (both models), compared with the true mask of a generated picture.
import { join } from 'node:path';
import { openApp, upload, shot, overflowScan, S } from './lib.mjs';

export default async function ({ browser, test, eq, ok }) {
  for (const [w, hgt, dpr, mobile, tag] of [[1440, 900, 1, false, 'desk'], [390, 844, 3, true, 'phone']]) {
    const page = await openApp(browser, { width: w, height: hgt, dpr, mobile });
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await upload(page, [join(S, 'bg-object.png'), join(S, 'bg-object_mask.png')]);
    const id = n => page.evaluate(n => window.filebox.state.items.find(i => i.name === n).id, n);
    const pic = await id('bg-object.png');

    await test(`${tag}: the form fits`, async () => {
      await page.evaluate(ids => window.filebox.select(ids), [pic]);
      await page.click('[data-op="img-bg-remove"]');
      await new Promise(r => setTimeout(r, 300));
      await shot(page, `v11-${tag}-bgremove-form`);
      eq(await overflowScan(page), [], 'overflow');
      await page.keyboard.press('Escape');
    });
    if (tag !== 'desk') { ok(errors.length === 0, errors.join('\n')); await page.close(); continue; }

    const check = (subject, output) => page.evaluate(async (pic, subject, output) => {
      const F = window.filebox;
      const t0 = performance.now();
      const [r] = await F.runOp('img-bg-remove', [pic], { subject, output });
      const ms = performance.now() - t0;
      const truth = F.state.items.find(i => i.name === 'bg-object_mask.png');
      const px = async b => { const im = await createImageBitmap(b); const c = new OffscreenCanvas(im.width, im.height); const g = c.getContext('2d'); g.drawImage(im, 0, 0); return g.getImageData(0, 0, im.width, im.height); };
      const a = await px(r.blob), t = await px(truth.blob);
      let inter = 0, uni = 0, soft = 0, whiteBg = 0, bgN = 0;
      for (let k = 0; k < t.data.length; k += 4) {
        const v = output === 'png' ? a.data[k + 3] : output === 'mask' ? a.data[k] : 0;
        const g = t.data[k] > 127;
        if (output === 'white') { if (!g) { bgN++; if (a.data[k] > 240 && a.data[k + 1] > 240 && a.data[k + 2] > 240) whiteBg++; } continue; }
        const m = v > 127;
        if (m && g) inter++;
        if (m || g) uni++;
        if (v > 10 && v < 245) soft++;
      }
      return { name: r.name, type: r.blob.type, size: [a.width, a.height], iou: uni ? inter / uni : null, soft, white: bgN ? whiteBg / bgN : null, note: r.note, ms: Math.round(ms) };
    }, pic, subject, output);

    for (const subject of ['object', 'person']) {
      await test(`desk: ${subject} model → transparent PNG matches the true mask (IoU ≥ 0.98), soft edges kept`, async () => {
        const r = await check(subject, 'png');
        eq(r.name, 'bg-object_배경제거.png');
        eq(r.size, [900, 700]);
        ok(r.iou >= 0.98, JSON.stringify(r));
        ok(r.soft > 100, 'antialiased edge pixels: ' + r.soft);
        console.log(`      ${subject}: IoU ${r.iou.toFixed(4)}, ${r.ms} ms, ${r.note}`);
      });
    }
    await test('desk: without WebGPU (most phones) the CPU path gives the same mask', async () => {
      await page.evaluate(() => { window.filebox.bgCpu = true; });
      for (const subject of ['person', 'object']) {
        const r = await check(subject, 'png');
        ok(r.iou >= 0.98 && /CPU/.test(r.note), JSON.stringify(r));
        console.log(`      ${subject} on CPU: IoU ${r.iou.toFixed(4)}, ${r.ms} ms`);
      }
      await page.evaluate(() => { window.filebox.bgCpu = false; });
    });
    await test('desk: white JPG and mask PNG outputs', async () => {
      const w = await check('object', 'white');
      ok(/\.jpg$/.test(w.name) && w.white > 0.97, JSON.stringify(w));
      const m = await check('object', 'mask');
      ok(/_마스크\.png$/.test(m.name) && m.iou >= 0.98, JSON.stringify(m));
    });
    await test('desk: a see-through picture saved on white keeps its clear parts white (not black)', async () => {
      const r = await page.evaluate(async () => {
        const F = window.filebox, c = new OffscreenCanvas(400, 300), g = c.getContext('2d');
        g.fillStyle = '#c33'; g.beginPath(); g.arc(200, 150, 90, 0, 7); g.fill(); // a red disc, the rest fully transparent
        const [it] = await F.addFiles([{ name: 'clear.png', blob: await c.convertToBlob({ type: 'image/png' }) }], { from: 'test' });
        await new Promise(res => { const w = () => (it.det ? res() : setTimeout(w, 50)); w(); });
        const [o] = await F.runOp('img-bg-remove', [it.id], { subject: 'object', output: 'white' });
        const im = await createImageBitmap(o.blob), d = new OffscreenCanvas(im.width, im.height).getContext('2d');
        d.drawImage(im, 0, 0);
        const corner = [...d.getImageData(5, 5, 1, 1).data].slice(0, 3);
        return corner;
      });
      ok(r.every(v => v > 245), 'corner ' + r);
    });
    ok(errors.length === 0, errors.join('\n'));
    await page.close();
  }
}
