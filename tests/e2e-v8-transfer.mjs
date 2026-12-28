// v8: phone ↔ PC transfer, end to end. Two separate browser profiles stand in for the PC and the phone; both
// open the app from the share server (the same thing a phone does after scanning the QR). 100 MB goes each way,
// directly (WebRTC) and through the server relay; the received bytes are hashed and compared.
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { OUT, shot, overflowScan } from './lib.mjs';
import { createShareServer } from '../server/share.mjs';

const MB = 2 ** 20;

export default async function ({ browser, test, eq, ok }) {
  const dir = join(OUT, 'v8-files');
  mkdirSync(dir, { recursive: true });
  const make = (name, size, seed) => {
    const b = Buffer.alloc(size);
    let x = seed;
    for (let i = 0; i < size; i += 4) { x = (x * 1664525 + 1013904223) >>> 0; b.writeUInt32LE(x, i); }
    writeFileSync(join(dir, name), b);
    return { path: join(dir, name), name, size, sha: createHash('sha256').update(b).digest('hex') };
  };
  const big = make('큰파일_100MB.bin', 100 * MB, 7);
  const back = make('phone-photo.bin', 100 * MB, 99);
  const small = make('메모.txt', 4096, 3);
  const empty = make('빈파일.txt', 0, 1);
  const twinA = make('twin.dat', 300_000, 11);
  const twinDir = join(dir, 'b'); mkdirSync(twinDir, { recursive: true });
  const twinB = (() => { const b = Buffer.alloc(200_000, 7); writeFileSync(join(twinDir, 'twin.dat'), b); return { path: join(twinDir, 'twin.dat'), name: 'twin.dat', size: b.length, sha: createHash('sha256').update(b).digest('hex') }; })();

  const server = createShareServer();
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}/`;
  const contexts = [];

  async function device({ width = 1440, height = 900, mobile = false, relayOnly = false, ackWait = 0, query = '?nosw', context = null } = {}) {
    const ctx = context || await browser.createBrowserContext();
    if (!context) contexts.push(ctx);
    const page = await ctx.newPage();
    page.errors = [];
    page.on('pageerror', e => page.errors.push(String(e)));
    await page.setViewport({ width, height, deviceScaleFactor: 1, isMobile: mobile, hasTouch: mobile });
    // forcing the relay must happen before the app module code runs: set it on the module, then load
    await page.goto(base + '?nosw', { waitUntil: 'networkidle0' });
    await page.waitForFunction(() => !!window.filebox);
    if (relayOnly || ackWait) await page.evaluate(async (r, a) => { const d = (await import('/js/lib/transfer.js')).defaults; if (r) d.relayOnly = true; if (a) d.ackWait = a; }, relayOnly, ackWait);
    if (query !== '?nosw') {
      await page.evaluate(q => history.replaceState(null, '', q), query);
      await page.evaluate(async () => {
        const { takeJoinCode } = await import('/js/ops/transfer.js');
        const join = takeJoinCode();
        await window.filebox.openView('transfer', [], { join });
      });
    }
    return page;
  }
  const status = page => page.$eval('.xfer-status', e => e.dataset.state);
  const waitState = (page, states, timeout = 20000) => page.waitForFunction(s => s.includes(document.querySelector('.xfer-status')?.dataset.state), { timeout }, states);
  const sendFrom = async (page, f) => { const input = await page.$('#sheet input[type=file]'); await input.uploadFile(f.path); };
  const received = (page, f, timeout = 120000) => page.waitForFunction(n => window.filebox.state.items.some(i => i.name === n), { timeout }, f.name);
  const shaOf = (page, name) => page.evaluate(async n => {
    const it = window.filebox.state.items.find(i => i.name === n);
    const h = await crypto.subtle.digest('SHA-256', await it.blob.arrayBuffer());
    return [...new Uint8Array(h)].map(b => b.toString(16).padStart(2, '0')).join('');
  }, name);

  async function pair(opts = {}) {
    const pc = await device(opts);
    await pc.evaluate(() => window.filebox.openView('transfer', []));
    await pc.waitForSelector('#sheet[open] .xfer-code');
    const code = await pc.$eval('.xfer-code', e => e.textContent.trim());
    if (opts.shotQr) { await shot(pc, 'v8-desk-qr'); const m = await device({ width: 390, height: 844, mobile: true }); await m.evaluate(() => window.filebox.openView('transfer', [])); await m.waitForSelector('#sheet[open] .xfer-code'); await shot(m, 'v8-phone-qr'); eq(await overflowScan(m), [], 'phone qr overflow'); await m.evaluate(() => document.querySelector('#sheet [data-close]')?.click()); }
    ok(/^[A-HJ-NP-Z2-9]{6}$/.test(code), code);
    const phone = await device({ width: 390, height: 844, mobile: true, relayOnly: opts.relayOnly, ackWait: opts.ackWait, query: `?nosw&join=${code}` });
    return { pc, phone, code };
  }

  try {
    await test('v8 without the share server: explains how to turn it on', async () => {
      const { openApp } = await import('./lib.mjs');
      const page = await openApp(browser);
      await page.evaluate(() => window.filebox.openView('transfer', []));
      await page.waitForSelector('#sheet[open] .flag.info');
      ok(await page.$eval('#sheet', s => s.textContent.includes('npm run share')));
      await page.close();
    });

    let p2p;
    await test('v8 direct: QR shows the LAN address; phone joins from ?join=; state is direct', async () => {
      p2p = await pair({ shotQr: true });
      const { pc, phone, code } = p2p;
      ok(await pc.$eval('.xfer-qr-img svg', s => s.querySelectorAll('rect, path').length > 0), 'QR drawn');
      const url = await pc.$eval('.xfer-how .dupe-path', e => e.textContent);
      ok(url.endsWith(`/?join=${code}`), url);
      await shot(pc, 'v8-desk-waiting');
      await waitState(pc, ['direct']);
      await waitState(phone, ['direct']);
      ok(!(await phone.evaluate(() => location.search.includes('join'))), 'join code removed from the address');
      ok(await pc.$eval('.xfer-qr', q => q.hidden), 'QR hidden once connected');
    });

    await test('v8 direct: 100 MB PC → phone and 100 MB phone → PC arrive intact', async () => {
      const { pc, phone } = p2p;
      const t0 = Date.now();
      await sendFrom(pc, big);
      await received(phone, big);
      eq(await shaOf(phone, big.name), big.sha);
      const t1 = Date.now();
      await sendFrom(phone, back);
      await received(pc, back);
      eq(await shaOf(pc, back.name), back.sha);
      console.log(`    direct: ${big.size / MB} MB in ${((t1 - t0) / 1000).toFixed(1)} s, back in ${((Date.now() - t1) / 1000).toFixed(1)} s`);
      ok(await pc.$eval('.xfer-list li[data-dir=out].done', li => li.textContent.includes('100')), 'sent row done');
      await shot(phone, 'v8-phone-received');
      await shot(pc, 'v8-desk-connected');
      for (const [name, p] of [['pc', pc], ['phone', phone]]) {
        ok(!(await p.$eval('#sheet', s => /\bnull\b|undefined/.test(s.textContent))), `${name}: no stray null/undefined`);
        const bad = await overflowScan(p);
        eq(bad, [], `${name} overflow`);
        eq(p.errors, [], `${name} errors`);
      }
    });

    await test('v8 direct: several files at once, one empty and two with the same name, all arrive in order', async () => {
      const { pc, phone } = p2p;
      const input = await pc.$('#sheet input[type=file]');
      await input.uploadFile(small.path, empty.path, twinA.path, twinB.path);
      await phone.waitForFunction(() => window.filebox.state.items.filter(i => ['메모.txt', '빈파일.txt'].includes(i.name) || i.name.startsWith('twin')).length >= 4, { timeout: 30000 });
      const got = await phone.evaluate(async () => Promise.all(window.filebox.state.items.filter(i => ['메모.txt', '빈파일.txt'].includes(i.name) || i.name.startsWith('twin')).map(async i => {
        const h = await crypto.subtle.digest('SHA-256', await i.blob.arrayBuffer());
        return [i.blob.size, [...new Uint8Array(h)].map(b => b.toString(16).padStart(2, '0')).join('')];
      })));
      eq(got.map(g => g[1]).sort(), [small.sha, empty.sha, twinA.sha, twinB.sha].sort());
      await pc.waitForFunction(() => document.querySelectorAll('.xfer-list li[data-dir=out].done').length >= 5);
    });

    await test('v8 direct: a second phone with the same code is refused while the first is connected', async () => {
      const other = await device({ width: 390, height: 844, mobile: true, query: `?nosw&join=${p2p.code}` });
      await other.waitForFunction(() => document.querySelector('.xfer-status')?.textContent.includes('이미'));
      ok((await status(p2p.pc)) === 'direct', 'first link untouched');
    });

    await test('v8 closing mid-transfer: the first Esc only warns; closing fails the file on the phone instead of hanging', async () => {
      const { pc, phone } = p2p;
      await sendFrom(pc, big);
      await phone.waitForFunction(n => [...document.querySelectorAll('.xfer-list li[data-dir=in]')].some(li => li.textContent.includes(n) && parseFloat(li.querySelector('.bar i').style.width) > 5), { timeout: 30000 }, big.name);
      await pc.keyboard.press('Escape');
      ok(await pc.$eval('#sheet', d => d.open), 'still open after the first Esc');
      await pc.keyboard.press('Escape');
      await pc.waitForFunction(() => !document.querySelector('#sheet').open);
      await phone.waitForFunction(() => document.querySelector('.xfer-list li[data-dir=in].failed'), { timeout: 20000 });
      ok(await phone.$eval('.xfer-list li[data-dir=in].failed', li => li.textContent.includes('연결')), await phone.$eval('.xfer-list li[data-dir=in].failed', li => li.textContent));
      await waitState(phone, ['closed', 'left']);
      ok(!server.rooms.has(p2p.code), 'room closed on the server');
    });

    await test('v8 with the offline helper (service worker) on: the transfer API is never cached', async () => {
      const ctxSw = await browser.createBrowserContext();
      contexts.push(ctxSw);
      const page = await ctxSw.newPage();
      await page.goto(base, { waitUntil: 'networkidle0' });
      await page.evaluate(() => navigator.serviceWorker.ready);
      await page.reload({ waitUntil: 'networkidle0' });
      ok(await page.evaluate(() => !!navigator.serviceWorker.controller), 'page is controlled');
      await page.evaluate(async () => { await fetch('/api/info'); await fetch('/api/rooms/ZZZZZZ/events?key=x').catch(() => {}); });
      const cached = await page.evaluate(async () => (await Promise.all((await caches.keys()).map(async k => (await (await caches.open(k)).keys()).map(r => r.url)))).flat().filter(u => u.includes('/api/')));
      eq(cached, []);
    });

    await test('v8 relay: with direct links off, 100 MB each way goes through the server and arrives intact', async () => {
      const { pc, phone } = await pair({ relayOnly: true });
      await waitState(pc, ['relay']);
      await waitState(phone, ['relay']);
      await sendFrom(pc, big);
      await received(phone, big);
      eq(await shaOf(phone, big.name), big.sha);
      await sendFrom(phone, small);
      await received(pc, small);
      eq(await shaOf(pc, small.name), small.sha);
      await sendFrom(phone, back);
      await received(pc, back);
      eq(await shaOf(pc, back.name), back.sha);
      ok(await pc.$eval('.xfer-status', e => e.textContent.includes('전송 서버')), 'says it goes through the server');
      eq([pc.errors, phone.errors], [[], []]);
    });

    await test('v8 a send that takes longer than the answer wait still counts as sent (direct and relay)', async () => {
      for (const relayOnly of [false, true]) {
        const { pc, phone } = await pair({ relayOnly, ackWait: 300 });
        await waitState(pc, [relayOnly ? 'relay' : 'direct']);
        await sendFrom(pc, big); // takes seconds; the 0.3 s wait starts only after the last byte
        await received(phone, big);
        await pc.waitForFunction(n => [...document.querySelectorAll('.xfer-list li[data-dir=out]')].some(li => li.textContent.includes(n) && (li.classList.contains('done') || li.classList.contains('failed'))), {}, big.name);
        ok(await pc.$eval('.xfer-list li[data-dir=out]', li => li.classList.contains('done')), await pc.$eval('.xfer-list li[data-dir=out]', li => li.textContent));
        await pc.keyboard.press('Escape');
      }
    });

    await test('v8 the phone comes back from a new tab after closing the old one, and files flow again', async () => {
      const pc = await device();
      await pc.evaluate(() => window.filebox.openView('transfer', []));
      await pc.waitForSelector('#sheet[open] .xfer-code');
      const code = await pc.$eval('.xfer-code', e => e.textContent.trim());
      const phoneCtx = await browser.createBrowserContext();
      contexts.push(phoneCtx);
      const first = await device({ width: 390, height: 844, mobile: true, query: `?nosw&join=${code}`, context: phoneCtx });
      await waitState(pc, ['direct']);
      await first.close();
      const again = await device({ width: 390, height: 844, mobile: true, query: `?nosw&join=${code}`, context: phoneCtx });
      await waitState(again, ['direct'], 30000);
      await waitState(pc, ['direct'], 30000);
      await sendFrom(again, small);
      await received(pc, small);
      eq(await shaOf(pc, small.name), small.sha);
      // scanning again while the old tab is still open: the new tab takes over, the old one is told
      const third = await device({ width: 390, height: 844, mobile: true, query: `?nosw&join=${code}`, context: phoneCtx });
      await waitState(third, ['direct'], 30000);
      await again.waitForFunction(() => document.querySelector('.xfer-status')?.textContent.includes('다른 탭'), { timeout: 15000 });
      await waitState(pc, ['direct'], 30000);
      const tiny = make('third.txt', 2048, 5);
      await sendFrom(pc, tiny);
      await received(third, tiny);
      ok(!(await again.evaluate(() => window.filebox.state.items.some(i => i.name === 'third.txt'))), 'the old tab got nothing');
      // a different device with the code is still refused
      const stranger = await device({ width: 390, height: 844, mobile: true, query: `?nosw&join=${code}` });
      await stranger.waitForFunction(() => document.querySelector('.xfer-status')?.textContent.includes('이미'));
      await pc.keyboard.press('Escape');
    });

    await test('v8 relay: 60 small files in one go all arrive', async () => {
      const many = Array.from({ length: 60 }, (_, i) => make(`작은파일_${String(i).padStart(2, '0')}.txt`, 1000 + i * 36, 100 + i));
      const { pc, phone } = await pair({ relayOnly: true });
      await waitState(pc, ['relay']);
      await waitState(phone, ['relay']);
      const input = await pc.$('#sheet input[type=file]');
      await input.uploadFile(...many.map(f => f.path));
      await phone.waitForFunction(() => window.filebox.state.items.filter(i => i.name.startsWith('작은파일_')).length >= 60, { timeout: 120000 });
      await pc.waitForFunction(() => document.querySelectorAll('.xfer-list li[data-dir=out].done').length >= 60, { timeout: 60000 });
      eq(await pc.$$eval('.xfer-list li[data-dir=out].failed', l => l.length), 0);
      const sizes = await phone.evaluate(() => window.filebox.state.items.filter(i => i.name.startsWith('작은파일_')).map(i => [i.name, i.blob.size]).sort());
      eq(sizes, many.map(f => [f.name, f.size]).sort());
      await pc.keyboard.press('Escape');
    });

    await test('v8 English: transfer screen has no Korean left', async () => {
      const { pc } = await pair();
      await pc.$eval('[data-lang=en]', b => b.click());
      await pc.keyboard.press('Escape');
      await pc.evaluate(() => window.filebox.openView('transfer', []));
      await pc.waitForSelector('#sheet[open] .xfer-code');
      const left = await pc.$eval('#sheet', s => [...s.querySelectorAll('*')].filter(e => !e.children.length && !e.closest('.dupe-path, .xfer-code, svg') && /[가-힣]/.test(e.textContent)).map(e => e.textContent));
      eq(left, []);
      await shot(pc, 'v8-desk-english');
    });
  } finally {
    for (const c of contexts) await c.close().catch(() => {});
    server.closeAll();
    await new Promise(r => server.close(r));
  }
}
