// v0: shell, upload, detection in the UI, fix-ext, pack-zip, inspect sheet, layout at 390/1440.
import { join } from 'node:path';
import { openApp, upload, shot, overflowScan, S } from './lib.mjs';

const FILES = ['zip-utf8.zip', 'sample.7z', 'sample-rar5.rar', 'sample.tar.gz', 'sample-3p.pdf', 'invoice.pdf', 'img.png',
  'img-gps.jpg', 'really-png.jpg', 'sig.heic', 'sig.mp4', 'sig.mp3', 'data.json', 'table.csv', 'cp949.txt', 'sig.exe',
  'noext', 'font.ttf', 'sig.egg', 'sig.alz'];

export default async function ({ browser, test, eq, ok }) {
  for (const [w, hgt, dpr, mobile, tag] of [[1440, 900, 1, false, 'desk'], [390, 844, 3, true, 'phone']]) {
    const page = await openApp(browser, { width: w, height: hgt, dpr, mobile });
    await test(`${tag}: empty state renders, no console errors`, async () => {
      ok(await page.$eval('#empty', e => !e.hidden), 'empty text visible');
      await shot(page, `v0-${tag}-empty`);
      eq(await overflowScan(page), [], 'overflow');
    });
    await test(`${tag}: upload ${FILES.length} files → all detected`, async () => {
      await upload(page, FILES.map(f => join(S, f)));
      const dets = await page.evaluate(() => Object.fromEntries(window.filebox.state.items.map(i => [i.name, i.det.ext])));
      eq([dets['sample.7z'], dets['invoice.pdf'], dets['noext'], dets['sig.heic'], dets['really-png.jpg'], dets['sig.egg']], ['7z', 'exe', 'pdf', 'heic', 'png', 'egg']);
      ok(await page.$$eval('.item .flag.danger', els => els.some(e => e.textContent.includes('.exe'))), 'disguise flag shown');
    });
    await test(`${tag}: layout clean with items`, async () => {
      await page.evaluate(() => window.filebox.select([]));
      await shot(page, `v0-${tag}-items`);
      eq(await overflowScan(page), [], 'overflow');
    });
    await test(`${tag}: fix-ext suggested for invoice.pdf and works`, async () => {
      const id = await page.evaluate(() => window.filebox.state.items.find(i => i.name === 'invoice.pdf').id);
      await page.evaluate(id => window.filebox.select([id]), id);
      ok(await page.$('.tool.suggest[data-op="fix-ext"]'), 'fix-ext suggested');
      await page.click('.tool[data-op="fix-ext"]');
      await page.click('#opForm button[type=submit]');
      await page.waitForFunction(() => window.filebox.state.items.some(i => i.name === 'invoice.exe'));
      await shot(page, `v0-${tag}-after-fix`);
    });
    await test(`${tag}: pack-zip round trip with Hangul names`, async () => {
      const ids = await page.evaluate(() => window.filebox.state.items.filter(i => ['cp949.txt', 'data.json', 'img.png'].includes(i.name)).map(i => i.id));
      const out = await page.evaluate(ids => window.filebox.runOp('pack-zip', ids, { name: '테스트 묶음' }).then(a => a.map(i => [i.name, i.det.ext, i.det.entries])), ids);
      eq(out, [['테스트 묶음.zip', 'zip', 3]]);
    });
    await test(`${tag}: inspect sheet shows image preview + sha`, async () => {
      const id = await page.evaluate(() => window.filebox.state.items.find(i => i.name === 'img.png').id);
      // find and click in one step inside the page: the list may re-render in between under load
      await page.waitForFunction(i => { const b = document.querySelector(`.item[data-id="${i}"] .icon-btn[title="미리보기"]`); if (b) b.click(); return !!b; }, {}, id);
      await page.waitForSelector('#sheet[open] .preview img');
      await page.waitForFunction(() => /^[0-9a-f]{64}$/.test(document.querySelector('#sha')?.textContent || ''));
      await shot(page, `v0-${tag}-inspect`);
      eq(await overflowScan(page, '#sheet'), [], 'sheet overflow');
      await page.click('#sheet [data-close]');
    });
    await test(`${tag}: no console errors`, async () => eq(page.errors, []));
    await page.close();
  }
}
