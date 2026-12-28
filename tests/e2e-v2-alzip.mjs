// v2 archives: ALZip .alz / .egg in the real browser — tray flags, passwords, split parts.
import { join } from 'node:path';
import { openApp, upload, shot, overflowScan, root } from './lib.mjs';

const E = join(root, 'samples', 'public', 'egg');
const A = join(root, 'samples', 'public', 'alz');
const idOf = (page, name) => page.evaluate(n => window.filebox.state.items.find(i => i.name === n)?.id, name);
const flagsOf = (page, name) => page.evaluate(n => (window.filebox.state.items.find(i => i.name === n)?.flags || []).map(f => f.join(':')), name);
const waitAnnotated = page => page.waitForFunction(() => window.filebox.state.items.every(i => !i.annotating), { timeout: 60000 });
const unpack = (page, id, params = {}) => page.evaluate((id, p) => window.filebox.runOp('unpack', [id], p).then(a => a.map(i => `${i.name}:${i.blob.size}`)), id, params);
async function answer(page, value) {
  await page.waitForSelector('#ask[open]', { timeout: 20000 });
  await page.focus('#askInput');
  await page.keyboard.type(value);
  await page.keyboard.press('Enter');
}

export default async function ({ browser, test, eq, ok }) {
  for (const [w, hgt, dpr, mobile, tag] of [[1440, 900, 1, false, 'desk'], [390, 844, 3, true, 'phone']]) {
    const page = await openApp(browser, { width: w, height: hgt, dpr, mobile });
    await upload(page, [join(E, 'azo.egg'), join(E, 'lzma5.egg'), join(E, 'enc_aes256.egg'), join(A, 'store.alz'), join(A, 'split_store.alz')]);
    await waitAnnotated(page);

    await test(`${tag}: .alz/.egg detected, listed, CP949 names`, async () => {
      ok((await flagsOf(page, 'azo.egg')).some(f => f.startsWith('info:파일 1개')), 'azo listed');
      ok((await flagsOf(page, 'store.alz')).some(f => f.startsWith('info:파일')), 'alz listed');
      ok((await flagsOf(page, 'enc_aes256.egg')).some(f => f.includes('암호 걸림')), 'locked flag');
      ok((await flagsOf(page, 'split_store.alz')).some(f => f.includes('split_store.a00')), 'asks for next part');
    });

    await test(`${tag}: unpack AZO / LZMA EGG and Korean ALZ`, async () => {
      eq(await unpack(page, await idOf(page, 'azo.egg')), ['azo_fix.sys:1602']);
      eq((await unpack(page, await idOf(page, 'lzma5.egg'))).length, 5);
      ok((await unpack(page, await idOf(page, 'store.alz'))).some(s => s.startsWith('store/뷁테스트.txt') || s.startsWith('뷁테스트.txt')), 'korean name');
    });

    await test(`${tag}: AES-256 EGG asks for the password (wrong, then right)`, async () => {
      const id = await idOf(page, 'enc_aes256.egg');
      const p = unpack(page, id);
      await answer(page, 'nope');
      await answer(page, 'test1234');
      const out = await p;
      ok(out.length === 2, out.join(','));
    });

    await test(`${tag}: adding the missing parts makes the split ALZ open`, async () => {
      await upload(page, [join(A, 'split_store.a00'), join(A, 'split_store.a01')]);
      await waitAnnotated(page);
      ok((await flagsOf(page, 'split_store.a00')).some(f => f.includes('2번째 조각')), 'part flag');
      ok(!(await flagsOf(page, 'split_store.alz')).some(f => f.includes('조각')), 'first part no longer asks');
      ok((await flagsOf(page, 'split_store.alz')).some(f => f.startsWith('info:파일 4개')), 'first part listed with all parts');
      const out = await unpack(page, await idOf(page, 'split_store.alz'));
      ok(out.length >= 1 && out.every(s => !s.endsWith(':0') || s.includes('empty')), out.join(','));
      await page.evaluate(() => window.filebox.select([]));
      await shot(page, `v2-${tag}-alzip-tray`);
      eq(await overflowScan(page), [], 'overflow');
    });

    await test(`${tag}: unpack with the whole split set selected (review2#2)`, async () => {
      const ids = await page.evaluate(() => window.filebox.state.items.filter(i => i.name.startsWith('split_store')).map(i => i.id));
      eq(ids.length, 3);
      const out = await page.evaluate(ids => window.filebox.runOp('unpack', ids).then(a => a.map(i => i.name)), ids);
      eq(out.length, 4, out.join(','));
    });

    await test(`${tag}: 멈추기 stops a big EGG in the worker, and it opens again after`, async () => {
      await upload(page, [join(E, 'bzip2_big.egg')]);
      await waitAnnotated(page);
      const id = await idOf(page, 'bzip2_big.egg');
      const res = page.evaluate(id => window.filebox.runOp('unpack', [id]).then(() => 'done', e => e.message), id);
      // press 멈추기 as soon as the job runs (a fixed delay raced with fast machines)
      await page.waitForFunction(() => !document.getElementById('progress').hidden, { timeout: 10000 });
      await page.evaluate(() => document.getElementById('cancelBtn').click());
      eq(await res, '멈췄어요.');
      eq(await unpack(page, id), ['huge.txt:8100000']);
    });

    await test(`${tag}: no console errors`, async () => { eq(page.errors, []); });
    await page.close();
  }
}
