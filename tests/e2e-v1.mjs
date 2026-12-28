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
    if (tag === 'desk') await test(`${tag}: v9.3 worker unzip = the old path, byte for byte; damage and lying sizes are caught`, async () => {
      const r = await page.evaluate(async () => {
        const Z = await import('./js/core/zip.js'), A = await import('./js/core/archive.js');
        const rnd = n => { const u = new Uint8Array(n); for (let i = 0; i < n; i += 65536) crypto.getRandomValues(u.subarray(i, Math.min(n, i + 65536))); return u; };
        const txt = n => new TextEncoder().encode('가나다 abc 123\n'.repeat(n));
        const files = [...Array.from({ length: 150 }, (_, i) => ({ path: `t/${i}.txt`, data: txt(50 + i * 37) })), { path: 'big.txt', data: txt(400000) }, { path: 'r.bin', data: rnd(3 << 20) }, { path: 'empty.txt', data: new Uint8Array(0) }];
        const bytes = await Z.writeZip(files);
        const open = b => A.openArchive(new Blob([b]), { ext: 'zip' }, { name: 'a.zip' });
        const a = await open(bytes);
        const list = a.entries.filter(e => !e.isDir);
        const t0 = performance.now(); const fast = await a.extractMany(list); const tf = performance.now() - t0;
        const slow = await a.extractMany(list, { workers: false });
        const same = list.every(e => { const x = fast.get(e), y = slow.get(e); return x.length === y.length && x.every((v, i) => v === y[i]); });
        const orig = list.every(e => { const f = files.find(f => f.path === e.path).data, x = fast.get(e); return x.length === f.length && x.every((v, i) => v === f[i]); });
        const errOf = async (b, opts) => { try { const z = await open(b); await z.extractMany(z.entries.filter(e => !e.isDir), opts); return 'no error'; } catch (e) { return e.message; } };
        // damage one byte inside big.txt's compressed data
        const big = a.entries.find(e => e.path === 'big.txt');
        const loc = big.offset, ds = loc + 30 + (bytes[loc + 26] | bytes[loc + 27] << 8) + (bytes[loc + 28] | bytes[loc + 29] << 8);
        const bad = bytes.slice(); bad[ds + Math.floor(big.csize / 2)] ^= 0x55;
        // a central directory that says big.txt is only 1000 bytes (the data is far bigger)
        const liar = bytes.slice();
        const cd = (() => { for (let i = liar.length - 22; i >= 0; i--) if (liar[i] === 0x50 && liar[i + 1] === 0x4b && liar[i + 2] === 5 && liar[i + 3] === 6) return new DataView(liar.buffer).getUint32(i + 16, true); })();
        const dv = new DataView(liar.buffer);
        for (let p = cd; dv.getUint32(p, true) === 0x02014b50;) {
          const nl = dv.getUint16(p + 28, true), el = dv.getUint16(p + 30, true), cl = dv.getUint16(p + 32, true);
          if (new TextDecoder().decode(liar.subarray(p + 46, p + 46 + nl)) === 'big.txt') dv.setUint32(p + 24, 1000, true);
          p += 46 + nl + el + cl;
        }
        return { same, orig, n: list.length, tf: Math.round(tf), bad: [await errOf(bad), await errOf(bad, { workers: false })], liar: await errOf(liar) };
      });
      ok(r.same && r.orig, JSON.stringify(r));
      eq(r.n, 153);
      ok(/big\.txt/.test(r.bad[0]) && /(손상|CRC)/.test(r.bad[0]), r.bad[0]);
      ok(/big\.txt/.test(r.bad[1]), r.bad[1]);
      ok(/big\.txt/.test(r.liar) && /(손상|CRC)/.test(r.liar), r.liar);
    });
    if (tag === 'desk') await test(`${tag}: v9.3 review: a lost worker falls back, a failing call does not hang another, over-long streams and 멈추기`, async () => {
      const r = await page.evaluate(async () => {
        const Z = await import('./js/core/zip.js'), A = await import('./js/core/archive.js'), P = await import('./js/lib/inflate-pool.js'), B = await import('./js/core/bytes.js');
        const txt = n => new TextEncoder().encode('가나다 abc 123\n'.repeat(n));
        const files = Array.from({ length: 200 }, (_, i) => ({ path: `f${i}.txt`, data: txt(3000 + i * 50) }));
        const bytes = await Z.writeZip(files);
        const open = b => A.openArchive(new Blob([b]), { ext: 'zip' }, { name: 'a.zip' });
        const same = m => files.every((f, i) => { const e = [...m.keys()].find(e => e.path === f.path), d = m.get(e); return d.length === f.data.length && d.every((v, k) => v === f.data[k]); });
        const errOf = p => p.then(() => 'no error', e => e.message || String(e));
        const out = {};
        // 1. every worker dies while it works: the rest is done on the page, same bytes
        let a = await open(bytes);
        const run1 = a.extractMany(a.entries.filter(e => !e.isDir));
        setTimeout(() => P.stopPool(), 0);
        out.lost = same(await run1);
        // 2. a damaged archive and a good one at the same time: only the damaged one fails
        const bad = bytes.slice();
        const e0 = a.entries[100], ds = e0.offset + 30 + (bad[e0.offset + 26] | bad[e0.offset + 27] << 8) + (bad[e0.offset + 28] | bad[e0.offset + 29] << 8);
        bad[ds + 5] ^= 0xff;
        const [good, badA] = await Promise.all([open(bytes), open(bad)]);
        const [g, b] = await Promise.all([good.extractMany(good.entries), errOf(badA.extractMany(badA.entries))]);
        out.parallel = [same(g), b];
        // 3. a header that says one byte less, with the CRC of that shorter file: both paths refuse it
        const liar = bytes.slice(), dv = new DataView(liar.buffer);
        const f7 = files[7].data, short = f7.subarray(0, f7.length - 1);
        let cd = 0; for (let i = liar.length - 22; i >= 0; i--) if (dv.getUint32(i, true) === 0x06054b50) { cd = dv.getUint32(i + 16, true); break; }
        for (let p = cd; dv.getUint32(p, true) === 0x02014b50;) {
          const nl = dv.getUint16(p + 28, true), el = dv.getUint16(p + 30, true), cl = dv.getUint16(p + 32, true);
          if (new TextDecoder().decode(liar.subarray(p + 46, p + 46 + nl)) === 'f7.txt') { dv.setUint32(p + 24, short.length, true); dv.setUint32(p + 16, B.crc32(short), true); }
          p += 46 + nl + el + cl;
        }
        const la = await open(liar);
        out.longer = [await errOf(la.extractMany(la.entries)), await errOf(la.extractMany(la.entries, { workers: false }))];
        // 4. 멈추기 during the run
        a = await open(bytes);
        const ctrl = new AbortController(); ctrl.abort();
        out.abort = await errOf(a.extractMany(a.entries, { signal: ctrl.signal }));
        // 5. after all that the pool still works
        a = await open(bytes);
        out.after = same(await a.extractMany(a.entries));
        return out;
      });
      eq(r.lost, true, 'lost worker → page fallback, same bytes');
      eq(r.parallel[0], true, 'the good archive finished');
      ok(/f100\.txt/.test(r.parallel[1]), r.parallel[1]);
      ok(r.longer.every(m => /f7\.txt/.test(m)), JSON.stringify(r.longer));
      ok(/멈췄/.test(r.abort), r.abort);
      eq(r.after, true);
    });
    if (tag === 'desk') await test(`${tag}: v9.3 review: a solid EGG can be extracted twice; a late personal number still flags a long text`, async () => {
      const r = await page.evaluate(async () => {
        const { openAlzip } = await import('./js/lib/alzip-client.js');
        const blob = await (await fetch('/samples/public/egg/solid.egg')).blob();
        const a = await openAlzip('egg', blob, { name: 'solid.egg' });
        const files = a.entries.filter(e => !e.isDir);
        const once = await a.extractMany(files), twice = await a.extractMany(files);
        const sizes = m => files.map(e => m.get(e)?.length ?? -1);
        // long text: phone number only after 100 KB
        const body = 'x'.repeat(100 * 1024) + '\n연락처 010-1234-5678\n';
        await window.filebox.addFiles([new File([body], 'long.txt', { type: 'text/plain' })]);
        const it = window.filebox.state.items.at(-1);
        for (let i = 0; i < 100 && it.annotating; i++) await new Promise(r => setTimeout(r, 50));
        return { once: sizes(once), twice: sizes(twice), expect: files.map(e => e.usize), flag: (it.flags || []).find(f => f.pii)?.[1] || null };
      });
      eq(r.once, r.expect); eq(r.twice, r.expect);
      ok(r.flag && /개인정보 1건/.test(r.flag), String(r.flag));
    });
    await test(`${tag}: no console errors`, async () => eq(page.errors, []));
    await page.close();
  }
}
