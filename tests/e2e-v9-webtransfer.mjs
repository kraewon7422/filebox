// v9: phone ↔ PC transfer on the published site (no share server). The setup messages go through Nostr relays;
// here a tiny relay of our own stands in for the public ones (tests/lib-relay.mjs), so the test needs no internet.
// The phone opens the real QR address (a page load with ?join=). Address gathering is made slow on purpose
// (an unreachable STUN server), as with real public STUN, so races between offers show up.
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { writeFileSync, mkdirSync } from 'node:fs';
import { OUT, shot, overflowScan } from './lib.mjs';
import { miniRelay } from './lib-relay.mjs';
import { schnorr } from '../vendor/noble/secp256k1.js';

const MB = 2 ** 20;
const SLOW_ICE = [{ urls: 'stun:127.0.0.1:9' }]; // never answers: each side waits the full 2.5 s gathering time

export default async function ({ browser, test, eq, ok }) {
  const dir = join(OUT, 'v9-web-files');
  mkdirSync(dir, { recursive: true });
  const make = (name, size, seed) => {
    const b = Buffer.alloc(size);
    let x = seed;
    for (let i = 0; i < size; i += 4) { x = (x * 1664525 + 1013904223) >>> 0; b.writeUInt32LE(x, i); }
    writeFileSync(join(dir, name), b);
    return { path: join(dir, name), name, size, sha: createHash('sha256').update(b).digest('hex') };
  };
  const up = make('보고서_20MB.bin', 20 * MB, 5);
  const down = make('phone-video.bin', 20 * MB, 77);

  const relay = await miniRelay();
  const BASE = 'http://localhost:8790/';
  const contexts = [];

  /** A device = its own browser profile; relays and STUN are set before the app runs (as the QR page load does). */
  async function device({ width = 1440, height = 900, mobile = false, relays = [relay.url], ice = SLOW_ICE, url = BASE + '?nosw', context = null } = {}) {
    const ctx = context || await browser.createBrowserContext();
    if (!context) contexts.push(ctx);
    const page = await ctx.newPage();
    page.errors = [];
    page.on('pageerror', e => page.errors.push(String(e)));
    await page.evaluateOnNewDocument((r, i) => { try { localStorage.setItem('filebox-relays', JSON.stringify(r)); localStorage.setItem('filebox-ice', JSON.stringify(i)); } catch { /* about:blank */ } }, relays, ice);
    await page.setViewport({ width, height, deviceScaleFactor: 1, isMobile: mobile, hasTouch: mobile });
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!window.filebox);
    return page;
  }
  const phoneAt = (url, opts = {}) => device({ width: 390, height: 844, mobile: true, url: url.replace('?join=', '?nosw&join='), ...opts });
  const stateOf = page => page.$eval('.xfer-status', e => e.dataset.state).catch(() => null);
  const waitState = (page, states, timeout = 30000) => page.waitForFunction(s => s.includes(document.querySelector('.xfer-status')?.dataset.state), { timeout }, states);
  const sendFrom = async (page, f) => { const input = await page.$('#sheet input[type=file]'); await input.uploadFile(f.path); };
  const received = (page, f, timeout = 120000) => page.waitForFunction(n => window.filebox.state.items.some(i => i.name === n), { timeout }, f.name);
  const shaOf = (page, name) => page.evaluate(async n => {
    const it = window.filebox.state.items.find(i => i.name === n);
    const h = await crypto.subtle.digest('SHA-256', await it.blob.arrayBuffer());
    return [...new Uint8Array(h)].map(b => b.toString(16).padStart(2, '0')).join('');
  }, name);
  const smallFile = (name, seed) => make(name, 5000, seed);
  const roundTrip = async (from, to, f) => { await sendFrom(from, f); await received(to, f); eq(await shaOf(to, f.name), f.sha, f.name); };

  try {
    let pc, phone, url, code;
    await test('v9 web: without the share server the QR points at this page with a 10-letter code', async () => {
      pc = await device();
      await pc.evaluate(() => window.filebox.openView('transfer', []));
      await pc.waitForSelector('#sheet[open] .xfer-code');
      code = await pc.$eval('.xfer-code', e => e.textContent.trim());
      ok(/^[A-HJ-NP-Z2-9]{5}-[A-HJ-NP-Z2-9]{5}$/.test(code), code);
      url = await pc.$eval('.xfer-how .dupe-path', e => e.textContent);
      ok(url.endsWith(`/?join=${code.replace('-', '')}`), url);
      ok(await pc.$eval('.xfer-qr-img svg', s => s.querySelectorAll('rect, path').length > 0), 'QR drawn');
      ok(await pc.$eval('#sheet', s => !s.textContent.includes('npm run share')), 'no server instructions');
      eq(await overflowScan(pc), []);
      await shot(pc, 'v9-web-desk-qr');
    });

    await test('v9 web: the phone opens the QR address (page load); direct; 20 MB each way arrives whole', async () => {
      phone = await phoneAt(url);
      await waitState(pc, ['direct']);
      await waitState(phone, ['direct']);
      ok(!(await phone.evaluate(() => location.search.includes('join'))), 'code removed from the address bar');
      await shot(phone, 'v9-web-phone-connected');
      eq(await overflowScan(phone), []);
      await roundTrip(pc, phone, up);
      await roundTrip(phone, pc, down);
      eq([...pc.errors, ...phone.errors], []);
    });

    await test('v9 web: the relay only ever saw encrypted, signed messages under a derived tag', async () => {
      ok(relay.log.length >= 2 && relay.log.length < 60, `few messages: ${relay.log.length}`);
      const plain = code.replace('-', '');
      const tag = createHash('sha256').update(plain).digest('hex');
      for (const ev of relay.log) {
        ok(!/sdp|offer|answer|hello|candidate/i.test(ev.content), 'content is not readable');
        ok(!JSON.stringify(ev).includes(plain), 'code never sent');
        ok(/^[0-9a-f]{64}$/.test(ev.tags[0][1]) && ev.tags[0][1] !== tag && /^[0-9a-f]{128}$/.test(ev.sig), 'tag is not a plain hash of the code; signed');
      }
    });

    await test('v9 web: a copied setup message re-signed by a stranger on the relay changes nothing', async () => {
      const offer = [...relay.log].sort((a, b) => b.content.length - a.content.length)[0]; // the biggest: an offer or answer with its SDP
      const k = schnorr.keygen();
      const pub = Buffer.from(k.publicKey).toString('hex');
      const ev = { pubkey: pub, created_at: Math.floor(Date.now() / 1000), kind: offer.kind, tags: offer.tags, content: offer.content };
      ev.id = createHash('sha256').update(JSON.stringify([0, ev.pubkey, ev.created_at, ev.kind, ev.tags, ev.content])).digest('hex');
      ev.sig = Buffer.from(await schnorr.signAsync(Buffer.from(ev.id, 'hex'), k.secretKey)).toString('hex');
      relay.inject(ev);
      await new Promise(r => setTimeout(r, 4000));
      eq([await stateOf(pc), await stateOf(phone)], ['direct', 'direct']);
      await roundTrip(pc, phone, smallFile('after-attack.txt', 21));
    });

    await test('v9 web: the phone page reloads and connects again; files still move', async () => {
      await phone.goto(url.replace('?join=', '?nosw&join='), { waitUntil: 'domcontentloaded' });
      await waitState(phone, ['direct'], 40000);
      await waitState(pc, ['direct'], 40000);
      await roundTrip(pc, phone, smallFile('again.txt', 9));
    });

    await test('v9 web: a second phone tab (same code) takes over even while addresses are still gathering; the older tab says so', async () => {
      const tab2 = await device({ width: 390, height: 844, mobile: true, url: url.replace('?join=', '?nosw&join='), context: contexts.at(-1) });
      await waitState(tab2, ['direct'], 40000);
      await waitState(phone, ['closed'], 30000);
      ok(await phone.$eval('.xfer-status', e => e.textContent.includes('다른 탭')), 'old tab told');
      await new Promise(r => setTimeout(r, 3000)); // the old tab must not win it back
      eq(await stateOf(tab2), 'direct');
      await roundTrip(tab2, pc, smallFile('tab2.txt', 13));
      phone = tab2;
    });

    await test('v9 web: the phone goes away for 40 s (past the 30 s connection timeout); the PC keeps waiting and a phone joins again', async () => {
      await phone.close();
      await waitState(pc, ['left'], 20000);
      await new Promise(r => setTimeout(r, 40000));
      eq(await stateOf(pc), 'left', 'PC still waiting, not given up');
      ok(await pc.$eval('.xfer-qr', q => !q.hidden), 'QR shown again');
      phone = await phoneAt(url);
      await waitState(phone, ['direct'], 40000);
      await waitState(pc, ['direct'], 40000);
      await roundTrip(phone, pc, smallFile('back.txt', 17));
    });

    await test('v9 web: a wrong code never connects, and the phone stops waiting with a message', async () => {
      const stranger = await phoneAt(url.replace(/join=.*/, 'join=ABCDEFGHJK'));
      await stranger.evaluate(async () => { (await import('/js/lib/transfer.js')).defaults.guestWait = 6000; });
      // the page already started waiting with the default; start over with the short wait
      await stranger.evaluate(() => document.querySelector('#sheet [data-close]')?.click());
      await stranger.evaluate(() => window.filebox.openView('transfer', [], { join: 'ABCDEFGHJK' }));
      await waitState(stranger, ['closed'], 20000);
      ok(await stranger.$eval('.xfer-status', e => e.textContent.includes('PC를 찾지 못했어요')), 'says no PC');
      ok(await stranger.$eval('#xferAgain', b => !b.hidden), 'retry button');
      eq(await stateOf(pc), 'direct', 'the real pair is untouched');
      await stranger.close();
    });

    await test('v9 web: a short (share-server) code typed on the published site says the code is wrong', async () => {
      const p = await device({ width: 390, height: 844, mobile: true });
      await p.evaluate(() => window.filebox.openView('transfer', [], { join: 'ABC123' }));
      await waitState(p, ['closed'], 10000);
      ok(await p.$eval('.xfer-status', e => e.textContent.includes('코드에 맞는 연결이 없어요')), await p.$eval('.xfer-status', e => e.textContent));
      await p.close();
    });

    await test('v9 web: relays out of reach give a clear message (no endless waiting)', async () => {
      const lonely = await device({ relays: ['ws://127.0.0.1:9'] });
      await lonely.evaluate(() => window.filebox.openView('transfer', []));
      await waitState(lonely, ['closed'], 25000);
      ok(await lonely.$eval('.xfer-status', e => e.textContent.includes('중계 서버')), 'says relays unreachable');
      ok(await lonely.$eval('#xferAgain', b => !b.hidden), 'retry button');
      await lonely.close();
    });
    await test('v9 web: no page errors', async () => { eq([...pc.errors, ...phone.errors], []); });
  } finally {
    for (const c of contexts) await c.close().catch(() => {});
    relay.close();
  }
}
