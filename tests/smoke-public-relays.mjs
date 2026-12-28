// Manual smoke test (needs the internet; not part of CI, since it depends on third-party relays):
// two browser profiles pair through the REAL public Nostr relays and public STUN, as on the published site.
//   python -m http.server 8790   (in another window)   then   node tests/smoke-public-relays.mjs
import puppeteer from 'puppeteer-core';

const base = 'http://localhost:8790/?nosw';
const browser = await puppeteer.launch({ executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe', headless: true });
try {
  const t0 = Date.now();
  const a = await (await browser.createBrowserContext()).newPage();
  await a.goto(base, { waitUntil: 'domcontentloaded' });
  await a.waitForFunction(() => !!window.filebox);
  await a.evaluate(() => window.filebox.openView('transfer', []));
  await a.waitForSelector('#sheet[open] .xfer-code', { timeout: 20000 });
  const url = await a.$eval('.xfer-how .dupe-path', e => e.textContent);
  const b = await (await browser.createBrowserContext()).newPage();
  await b.goto(url.replace('?join=', '?nosw&join='), { waitUntil: 'domcontentloaded' });
  const st = p => p.waitForFunction(() => document.querySelector('.xfer-status')?.dataset.state === 'direct', { timeout: 60000 });
  await Promise.all([st(a), st(b)]);
  console.log(`✓ paired through public relays + STUN in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
} catch (e) {
  console.log('✗', e.message);
  process.exitCode = 1;
} finally { await browser.close(); }
