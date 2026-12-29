// v13: previews in the "파일 정보" window — PDF, HWP, Office, images, archives, CSV, JSON — sharp (drawn at the
// screen's pixel density × zoom), at PC and phone size, in Korean and English.
import { join } from 'node:path';
import { openApp, upload, shot, overflowScan, S } from './lib.mjs';

const FILES = ['sample-3p.pdf', 'notes.hwpx', 'office.docx', 'office.xlsx', 'office.pptx', 'img.png', 'photo.heic', 'sample.7z', 'office-cp949.csv', 'data.json'];

async function open(page, name) {
  const id = await page.evaluate(n => window.filebox.state.items.find(i => i.name === n)?.id, name);
  await page.evaluate(id => document.querySelector(`.item[data-id="${id}"] .item-actions button`).click(), id);
  await page.waitForFunction(n => document.getElementById('sheet').open && document.getElementById('sheetSub').textContent === n, {}, name);
}
const wait = (page, fn, arg, timeout = 60000) => page.waitForFunction(fn, { timeout, polling: 100 }, arg);
/** canvas pixel width ÷ its CSS width, for the first drawn page (should equal devicePixelRatio) */
const sharpness = page => page.evaluate(() => {
  const c = document.querySelector('#sheetBody .pv-page canvas');
  return c ? +(c.width / c.getBoundingClientRect().width).toFixed(2) : 0;
});

export default async function ({ browser, test, eq, ok }) {
  const errors = [];
  for (const [tag, opts] of [['pc', { width: 1440, height: 900, dpr: 1 }], ['phone', { width: 390, height: 844, dpr: 3, mobile: true }]]) {
    const page = await openApp(browser, opts);
    page.on('pageerror', e => errors.push(`${tag}: ${e.message}`));
    await upload(page, FILES.map(f => join(S, f)));

    await test(`v13 ${tag}: PDF — every page, drawn at the screen's pixel density, sharper after zooming in`, async () => {
      await open(page, 'sample-3p.pdf');
      await wait(page, () => document.querySelectorAll('#sheetBody .pv-page canvas').length >= 1);
      eq(await page.$$eval('#sheetBody .pv-page', els => els.length), 3, 'three pages');
      ok(Math.abs(await sharpness(page) - opts.dpr) < 0.05, `sharpness ${await sharpness(page)} vs dpr ${opts.dpr}`);
      const w0 = await page.$eval('#sheetBody .pv-page canvas', c => c.width);
      await page.evaluate(() => document.querySelector('#sheetBody .pv-bar button[aria-label="확대"]').click());
      await wait(page, w => { const c = document.querySelector('#sheetBody .pv-page canvas'); return c && c.width > w * 1.2; }, w0);
      ok(Math.abs(await sharpness(page) - opts.dpr) < 0.05, 'still sharp after zoom');
      // the page really has ink on it (not a blank canvas)
      const ink = await page.$eval('#sheetBody .pv-page canvas', c => { const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; let n = 0; for (let i = 0; i < d.length; i += 16) if (d[i] < 128) n++; return n; });
      ok(ink > 50, `ink ${ink}`);
      await page.evaluate(() => document.querySelector('#sheetBody .pv-bar .btn:last-child').click()); // fit width
      await shot(page, `v13-${tag}-pdf`);
      eq(await overflowScan(page, '#sheet'), [], 'overflow');
    });

    await test(`v13 ${tag}: HWPX — pages from the layout engine`, async () => {
      await open(page, 'notes.hwpx');
      await wait(page, () => document.querySelector('#sheetBody .pv-page canvas') || document.querySelector('#sheetBody .pv pre'), null, 90000);
      ok(await page.$('#sheetBody .pv-page canvas'), 'drawn as pages, not the text fallback');
      ok(Math.abs(await sharpness(page) - opts.dpr) < 0.05, 'sharp');
      await shot(page, `v13-${tag}-hwpx`);
      eq(await overflowScan(page, '#sheet'), [], 'overflow');
    });

    await test(`v13 ${tag}: Word — text at once${tag === 'pc' ? ', then the real pages' : ', real pages on request'}`, async () => {
      await open(page, 'office.docx');
      await wait(page, () => /화학\s*수행평가/.test(document.querySelector('#sheetBody .pv-doc')?.textContent || ''), null, 20000);
      await shot(page, `v13-${tag}-docx-text`);
      if (tag === 'phone') {
        ok(await page.$eval('#sheetBody .pv-status', el => el.textContent.includes('실제 모양으로 보기')), 'button offered on phones');
        await page.evaluate(() => document.querySelector('#sheetBody .pv-status button').click());
      }
      await wait(page, () => document.querySelector('#sheetBody .pv-page canvas'), null, 240000);
      ok(Math.abs(await sharpness(page) - opts.dpr) < 0.05, 'sharp');
      await shot(page, `v13-${tag}-docx-pages`);
      eq(await overflowScan(page, '#sheet'), [], 'overflow');
    });

    await test(`v13 ${tag}: Excel — first sheet as a table; PowerPoint — slide text`, async () => {
      await open(page, 'office.xlsx');
      await wait(page, () => [...document.querySelectorAll('#sheetBody .pv-table td')].some(td => td.textContent === '가람'), null, 20000);
      await shot(page, `v13-${tag}-xlsx`);
      eq(await overflowScan(page, '#sheet'), [], 'overflow');
      await open(page, 'office.pptx');
      await wait(page, () => document.querySelectorAll('#sheetBody .pv-slide').length >= 2 || document.querySelector('#sheetBody .pv-page canvas'), null, 120000);
    });

    await test(`v13 ${tag}: pictures — PNG at its size with an actual-size switch, iPhone HEIC decoded`, async () => {
      await open(page, 'img.png');
      await wait(page, () => /\d+ × \d+ px/.test(document.querySelector('#sheetBody .pv-size')?.textContent || ''));
      const nat = await page.$eval('#sheetBody .pv-imgwrap img', i => [i.naturalWidth, i.naturalHeight]);
      ok(nat[0] > 0, String(nat));
      await page.evaluate(() => document.querySelector('#sheetBody .pv-bar .btn').click());
      const w = await page.$eval('#sheetBody .pv-imgwrap img', i => i.getBoundingClientRect().width);
      ok(Math.abs(w - nat[0]) < 1, `actual size: ${w} vs ${nat[0]}`);
      await open(page, 'photo.heic');
      await wait(page, () => document.querySelector('#sheetBody .pv-imgwrap img')?.naturalWidth > 0, null, 60000);
      await shot(page, `v13-${tag}-heic`);
      eq(await overflowScan(page, '#sheet'), [], 'overflow');
    });

    await test(`v13 ${tag}: archive list, CSV table (CP949), JSON indented`, async () => {
      await open(page, 'sample.7z');
      await wait(page, () => document.querySelectorAll('#sheetBody .pv-list tbody tr').length > 0, null, 60000);
      ok(await page.$eval('#sheetBody .pv-sum', el => /파일 \d+개/.test(el.textContent)), 'summary line');
      await shot(page, `v13-${tag}-archive`);
      eq(await overflowScan(page, '#sheet'), [], 'overflow');
      await open(page, 'office-cp949.csv');
      await wait(page, () => document.querySelectorAll('#sheetBody .pv-table tr').length > 1);
      ok(await page.$eval('#sheetBody .pv-table', el => /[가-힣]/.test(el.textContent)), 'Korean readable');
      await open(page, 'data.json');
      await wait(page, () => document.querySelector('#sheetBody .pv pre'));
      ok(await page.$eval('#sheetBody .pv pre', el => /\n {2}"/.test(el.textContent)), 'indented');
    });

    if (tag === 'pc') await test('v13 pc: English mode — the PDF toolbar is fully translated', async () => {
      await page.evaluate(() => document.querySelector('[data-lang="en"]')?.click());
      await open(page, 'sample-3p.pdf');
      await wait(page, () => document.querySelector('#sheetBody .pv-page canvas'));
      const bar = await page.$eval('#sheetBody .pv-bar', el => el.textContent + [...el.querySelectorAll('[aria-label]')].map(b => b.getAttribute('aria-label')).join(' '));
      ok(!/[가-힣]/.test(bar), bar);
      await page.evaluate(() => document.querySelector('[data-lang="ko"]')?.click());
    });
    await page.close();
  }
  await test('v13: no page errors', async () => { eq(errors, []); });
}
