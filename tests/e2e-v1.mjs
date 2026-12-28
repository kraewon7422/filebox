// v1: archives in the real browser (7-Zip worker), name repair, risk flags, passwords, browser sheet.
import { join } from 'node:path';
import { openApp, upload, shot, overflowScan, S } from './lib.mjs';

const FILES = ['zip-cp949.zip', 'zip-danger.zip', 'sample.7z', 'sample-7z-encrypted-12345678.7z', 'sample-7z-enc-header-12345678.7z',
  'sample-rar-unicode.rar', 'sample.tar.xz', 'zip-password-1234.zip', 'zip-bomb-ratio.zip', 'zip-nfd.zip', 'sample-zip-aes256-password.zip', 'single.txt.bz2'];

const idOf = (page, name) => page.evaluate(n => window.filebox.state.items.find(i => i.name === n)?.id, name);
const flagsOf = (page, name) => page.evaluate(n => (window.filebox.state.items.find(i => i.name === n)?.flags || []).map(f => f.join(':')), name);
const waitAnnotated = page => page.waitForFunction(() => window.filebox.state.items.every(i => !i.annotating), { timeout: 60000 });
const names = page => page.evaluate(() => window.filebox.state.items.map(i => i.name));

/** Answer the next password prompt. */
async function answer(page, value) {
  await page.waitForSelector('#ask[open]', { timeout: 20000 });
  await page.$eval('#askInput', (el, v) => { el.value = v; }, value);
  await page.click('#ask button[value=ok]');
}

/** find and click in one step inside the page: the tool list re-renders right after a selection, and an element
 *  handle found a moment earlier can already be gone ("Node is detached") */
async function clickNow(page, sel) {
  await page.waitForSelector(sel);
  await page.waitForFunction(q => { const el = document.querySelector(q); if (!el) return false; el.click(); return true; }, {}, sel);
}

export default async function ({ browser, test, eq, ok }) {
  for (const [w, hgt, dpr, mobile, tag] of [[1440, 900, 1, false, 'desk'], [390, 844, 3, true, 'phone']]) {
    const page = await openApp(browser, { width: w, height: hgt, dpr, mobile });
    await upload(page, FILES.map(f => join(S, f)));
    await waitAnnotated(page);

    await test(`${tag}: tray flags — repaired names, danger, bomb, locked header`, async () => {
      ok((await flagsOf(page, 'zip-cp949.zip')).some(f => f.includes('깨진 한글 이름 3개 복구')), 'cp949 repaired');
      ok((await flagsOf(page, 'zip-nfd.zip')).some(f => f.includes('복구')), 'nfd repaired');
      ok((await flagsOf(page, 'sample.7z')).some(f => f.startsWith('info:파일 2개')), 'info flag');
      ok((await flagsOf(page, 'zip-danger.zip')).some(f => f.startsWith('danger')), 'danger flagged');
      ok((await flagsOf(page, 'zip-bomb-ratio.zip')).some(f => f.startsWith('danger')), 'bomb flagged');
      ok((await flagsOf(page, 'sample-7z-enc-header-12345678.7z')).some(f => f.includes('암호')), 'header locked');
      await page.evaluate(() => window.filebox.select([]));
      await shot(page, `v1-${tag}-tray`);
      eq(await overflowScan(page), [], 'overflow');
    });

    await test(`${tag}: unpack skips dangerous entries`, async () => {
      const id = await idOf(page, 'zip-danger.zip');
      const out = await page.evaluate(id => window.filebox.runOp('unpack', [id], { skipDanger: true }).then(a => a.map(i => i.name)), id);
      eq(out.sort(), ['inner.zip', 'run.bat']);
    });
    await test(`${tag}: unpack 7z / rar / tar.xz / bz2 via 7-Zip worker`, async () => {
      for (const [file, want] of [['sample.7z', '폴더/한글.txt'], ['sample-rar-unicode.rar', '表だよ/漢字長いファイル名long-filename-in-漢字.txt'], ['sample.tar.xz', '폴더/안.txt'], ['single.txt.bz2', 'single.txt']]) {
        const id = await idOf(page, file);
        const out = await page.evaluate(id => window.filebox.runOp('unpack', [id], {}).then(a => a.map(i => i.name)), id);
        ok(out.includes(want), `${file} → ${JSON.stringify(out)}`);
      }
    });
    await test(`${tag}: passwords — zip param, encrypted 7z prompt, AES zip`, async () => {
      let id = await idOf(page, 'zip-password-1234.zip');
      let out = await page.evaluate(id => window.filebox.runOp('unpack', [id], { password: '1234' }).then(a => a.map(i => i.name)), id);
      eq(out.sort(), ['open.txt', '비밀.txt']);
      id = await idOf(page, 'sample-7z-encrypted-12345678.7z');
      const p1 = page.evaluate(id => window.filebox.runOp('unpack', [id], {}).then(a => a.map(i => i.name)), id);
      await answer(page, '12345678');
      eq(await p1, ['bar.txt']);
      id = await idOf(page, 'sample-zip-aes256-password.zip');
      const p2 = page.evaluate(id => window.filebox.runOp('unpack', [id], {}).then(a => a.map(i => i.name)), id);
      await answer(page, 'wrong');      // first try wrong → asks again
      await answer(page, 'password');
      ok((await p2).length >= 1, 'aes zip extracted');
    });
    await test(`${tag}: password prompt accepts Enter (review#1)`, async () => {
      // fresh item (the first one remembers the password it was given)
      const id = await page.evaluate(async () => {
        const src = window.filebox.state.items.find(i => i.name === 'zip-password-1234.zip');
        const [it] = await window.filebox.addFiles([{ name: 'pw-copy.zip', blob: src.blob }]);
        return it.id;
      });
      const p = page.evaluate(id => window.filebox.runOp('unpack', [id], {}).then(a => a.map(i => i.name)), id);
      await page.waitForSelector('#ask[open]');
      await page.focus('#askInput');
      await page.keyboard.type('1234');
      await page.keyboard.press('Enter');
      eq((await p).sort(), ['open.txt', '비밀.txt']);
    });
    await test(`${tag}: header-encrypted 7z asks before listing`, async () => {
      const id = await idOf(page, 'sample-7z-enc-header-12345678.7z');
      const p = page.evaluate(id => window.filebox.runOp('unpack', [id], {}).then(a => a.map(i => i.name)), id);
      await answer(page, '12345678');
      ok((await p).length >= 1, 'extracted');
    });
    await test(`${tag}: archive browser — repaired names, preview, take out 2`, async () => {
      const id = await idOf(page, 'zip-cp949.zip');
      await page.evaluate(id => window.filebox.select([id]), id);
      await clickNow(page, '.tool[data-op="unpack"]');
      await clickNow(page, '#opForm .btn:not(.primary):not(.ghost)'); // 직접 고르기
      await page.waitForSelector('#sheet[open] .arow');
      eq(await page.$$eval('.arow .abase', els => els.map(e => e.textContent)), ['수행평가.txt', '졸업앨범.txt', '뷁똠.txt']);
      eq(await page.$$eval('.arow .flag.ok', els => els.length), 3);
      await clickNow(page, '.arow:first-child .icon-btn');
      await page.waitForFunction(() => document.querySelector('.apreview pre')?.textContent.startsWith('안녕하세요'));
      await shot(page, `v1-${tag}-browser`);
      eq(await overflowScan(page, '#sheet'), [], 'sheet overflow');
      await clickNow(page, '.arow:nth-child(3) input');   // untick 뷁똠
      await clickNow(page, '.afoot .btn.primary');
      await page.waitForFunction(() => !document.querySelector('#sheet').open);
      const n = await names(page);
      ok(n.includes('수행평가.txt') && n.includes('사진/졸업앨범.txt'), 'taken out');
    });
    await test(`${tag}: danger zip browser shows reasons`, async () => {
      const id = await idOf(page, 'zip-danger.zip');
      await page.evaluate(id => window.filebox.select([id]), id);
      await clickNow(page, '.tool[data-op="unpack"]');
      await clickNow(page, '#opForm .btn:not(.primary):not(.ghost)');
      await page.waitForSelector('#sheet[open] .arow.danger');
      eq(await page.$$eval('.arow.danger', els => els.length), 3);
      ok(await page.$$eval('.arow .abase', els => els.some(e => e.textContent.includes('⟦U+202E⟧'))), 'bidi made visible');
      ok(!(await page.$eval('.alist', e => e.textContent.includes('null'))), 'no stray null');
      ok(await page.$eval('.risk.danger', e => e.textContent.includes('위험')), 'banner');
      await shot(page, `v1-${tag}-danger`);
      eq(await overflowScan(page, '#sheet'), [], 'sheet overflow');
      await clickNow(page, '#sheet [data-close]');
    });
    await test(`${tag}: repack with fixed names → UTF-8 zip`, async () => {
      const id = await idOf(page, 'zip-cp949.zip');
      const res = await page.evaluate(async id => {
        const [out] = await window.filebox.runOp('repack-utf8', [id], {});
        const { readZip } = await import('./js/core/zip.js');
        const z = await readZip(out.blob);
        return [out.name, z.entries.map(e => [e.path, e.encoding])];
      }, id);
      eq(res, ['zip-cp949 (이름 고침).zip', [['수행평가.txt', 'utf-8'], ['사진/졸업앨범.txt', 'utf-8'], ['뷁똠.txt', 'utf-8']]]);
    });
    await test(`${tag}: no console errors`, async () => eq(page.errors, []));
    await page.close();
  }
}
