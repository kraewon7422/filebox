// Deployment check: does the published site work with nothing from this computer?
//
//   node tests/deploy-check.mjs            fresh `git clone` of the last commit → npm ci → vendor → site
//   node tests/deploy-check.mjs --here     the working folder as it is (faster; skips clone and install)
//
// The site is served from a sub-folder (/filebox/), the way GitHub Pages serves a project site, by a plain
// static server (no share server, no /api). Then real Chrome opens it and uses the main engines.
// Any request that fails (404 etc.) or any page error fails the check.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync, statSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, extname, dirname, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import puppeteer from 'puppeteer-core';
import { miniRelay } from './lib-relay.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const here = process.argv.includes('--here');
const S = join(root, 'samples', 'generated');
const sh = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, stdio: 'inherit', shell: process.platform === 'win32' });

let work = root, tmp = null;
if (!here) {
  tmp = mkdtempSync(join(tmpdir(), 'filebox-deploy-'));
  work = join(tmp, 'filebox');
  console.log('clone →', work);
  sh('git', ['clone', '--quiet', root, work]);
  sh('npm', ['ci', '--no-audit', '--no-fund', '--loglevel=error'], work);
  sh('npm', ['run', 'vendor'], work);
}
const site = join(work, '_deploy_site');
sh('node', [join(work, 'scripts', 'site.mjs'), '_deploy_site'], work);

const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json', '.wasm': 'application/wasm', '.svg': 'image/svg+xml', '.webp': 'image/webp', '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json', '.md': 'text/plain; charset=utf-8' };
const PREFIX = '/filebox/';
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (!u.pathname.startsWith(PREFIX)) { res.writeHead(404); res.end(); return; }
  let rel = decodeURIComponent(u.pathname.slice(PREFIX.length)) || 'index.html';
  const p = normalize(join(site, rel));
  if (!p.startsWith(site) || !existsSync(p) || statSync(p).isDirectory()) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'content-type': MIME[extname(p)] || 'application/octet-stream' });
  res.end(readFileSync(p));
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}${PREFIX}`;

// protocolTimeout: the first Office conversion in an empty cache downloads and starts a 250 MB engine
const browser = await puppeteer.launch({ executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe', headless: true, protocolTimeout: 600_000 });
const bad = [];
let failed = 0;
let lastCheck = 'start';
const check = (cond, msg) => { console.log(`${cond ? '✓' : '✗'} ${msg}`); if (!cond) failed++; lastCheck = msg.slice(0, 60); };
try {
  const page = await browser.newPage();
  page.on('response', r => { if (r.status() >= 400) bad.push(`${r.status()} ${r.url()}`); });
  page.on('requestfailed', r => { if (!/favicon/.test(r.url())) bad.push(`failed ${r.url()} ${r.failure()?.errorText}`); });
  page.on('pageerror', e => bad.push(`page error (after "${lastCheck}"): ${e}\n${String(e?.stack || '').split('\n').slice(0, 6).join('\n')}`));
  await page.goto(base, { waitUntil: 'networkidle0' });
  await page.waitForFunction(() => !!window.filebox);
  check(true, `app opens at ${base}`);

  // offline worker under the sub-folder
  const sw = await page.evaluate(async () => { const r = await navigator.serviceWorker.ready; return r.scope; });
  check(sw === base, `service worker scope ${sw}`);
  // v10: this static server sends no COOP/COEP (like GitHub Pages); the service worker adds them, and the app reloads
  // once when it takes over (empty workbench). After that the page must be cross-origin isolated.
  await page.waitForFunction(() => self.crossOriginIsolated && !!window.filebox, { timeout: 30000 }).catch(() => {});
  check(await page.evaluate(() => self.crossOriginIsolated), 'cross-origin isolated by the service worker (Office engine)');

  const upload = async files => {
    const input = await page.$('#file');
    const before = await page.evaluate(() => window.filebox.state.items.length);
    await input.uploadFile(...files.map(f => join(S, f)));
    await page.waitForFunction(n => window.filebox.state.items.length >= n, { timeout: 30000 }, before + files.length);
  };
  const idOf = name => page.evaluate(n => window.filebox.state.items.find(i => i.name === n).id, name);
  const run = (op, ids, params = {}) => page.evaluate(async (o, i, p) => (await window.filebox.runOp(o, i, p)).map(x => ({ name: x.name, size: x.blob.size })), op, ids, params);

  await upload(['sample.7z', 'sample-3p.pdf', 'img.jpg']);
  const un = await run('unpack', [await idOf('sample.7z')]);
  check(un.length >= 2, `7-Zip engine: ${un.length} files out of sample.7z`);
  const pages = await run('pdf-split', [await idOf('sample-3p.pdf')]);
  check(pages.length === 3, `PDF engine: split into ${pages.length} pages`);
  const shrunk = await run('pdf-compress', [await idOf('sample-3p.pdf')], { targetMB: 1 });
  check(shrunk.length === 1, 'PDF shrink worker');
  const hwpDir = join(root, 'samples', 'public', 'hwp');
  const hwpName = existsSync(hwpDir) ? (readdirSync(hwpDir).includes('plain.hwp') ? 'plain.hwp' : readdirSync(hwpDir).find(f => /\.hwp$/i.test(f))) : null;
  check(!!hwpName, `HWP sample: ${hwpName}`);
  if (hwpName) {
    const input = await page.$('#file');
    await input.uploadFile(join(hwpDir, hwpName));
    await page.waitForFunction(n => window.filebox.state.items.some(i => i.name === n), { timeout: 30000 }, hwpName);
    const pdf = await run('hwp-to-pdf', [await idOf(hwpName)]);
    check(pdf.length === 1 && pdf[0].size > 1000, `HWP engine (Pyodide): ${pdf[0]?.name} ${pdf[0]?.size} B`);
  }
  await upload(['office.docx']);
  const office = await run('office-to-pdf', [await idOf('office.docx')]).catch(e => String(e));
  check(Array.isArray(office) && office[0]?.size > 1000, `Office engine (LibreOffice): ${Array.isArray(office) ? `${office[0].name} ${office[0].size} B` : office}`);
  const ocr = await run('ocr', [await idOf('img.jpg')], { output: 'txt', engine: 'tesseract' }).catch(e => String(e));
  check(Array.isArray(ocr), `OCR engine (tesseract): ${Array.isArray(ocr) ? 'ok' : ocr}`);
  const ocrP = await run('ocr', [await idOf('img.jpg')], { output: 'txt', engine: 'paddle' }).catch(e => String(e));
  check(Array.isArray(ocrP), `OCR engine (PaddleOCR models + onnxruntime): ${Array.isArray(ocrP) ? 'ok' : ocrP}`);
  const bg = await run('img-bg-remove', [await idOf('img.jpg')], { subject: 'person', output: 'png' }).catch(e => String(e));
  check(Array.isArray(bg) && bg[0]?.size > 1000, `background removal (onnxruntime + model): ${Array.isArray(bg) ? `${bg[0].name} ${bg[0].size} B` : bg}`);

  // v12: the multi-threaded video engine (vendor/ffmpeg/core-mt) and our own GIF encoder
  await upload(['sample-720p.mp4']);
  const vid = await run('video-convert', [await idOf('sample-720p.mp4')], { format: 'mp4', height: '360', quality: 'high' }).catch(e => String(e));
  const threads = await page.evaluate(async b => (await import(b + 'js/ops/media.js')).engines.threads, base);
  check(Array.isArray(vid) && vid[0]?.size > 1000 && threads > 1, `video engine on ${threads} cores: ${Array.isArray(vid) ? `${vid[0].name} ${vid[0].size} B` : vid}`);
  // from the H.264 file just made (the sample itself is MPEG-4 part 2, which browsers can not decode)
  const gif = !Array.isArray(vid) ? 'no video to make it from' : await run('make-gif', [await idOf(vid[0].name)], { start: '0', length: 1, width: '320', fps: '8' }).catch(e => String(e));
  const gifEngine = await page.evaluate(async b => (await import(b + 'js/ops/media.js')).engines.gif, base);
  check(Array.isArray(gif) && gif[0]?.size > 1000 && gifEngine === 'own', `GIF encoder (${gifEngine}): ${Array.isArray(gif) ? `${gif[0].size} B` : gif}`);
  // v13: previews draw real pages (pdf.js) in the info window
  const pv = await page.evaluate(async () => {
    const it = window.filebox.state.items.find(i => i.name === 'sample-3p.pdf');
    document.querySelector(`.item[data-id="${it.id}"] .item-actions button`).click();
    for (let k = 0; k < 300; k++) { if (document.querySelector('#sheetBody .pv-page canvas')) break; await new Promise(r => setTimeout(r, 100)); }
    const n = document.querySelectorAll('#sheetBody .pv-page canvas').length;
    document.getElementById('sheet').close();
    return n;
  });
  check(pv >= 1, `PDF preview drew ${pv} page(s)`);

  // transfer: no share server here → the published-site mode. A local relay stands in for the public ones;
  // the phone is a second browser profile that opens the QR address (a real page load with ?join=).
  const relay = await miniRelay();
  const setRelay = p => p.evaluateOnNewDocument(r => { try { localStorage.setItem('filebox-relays', JSON.stringify([r])); localStorage.setItem('filebox-ice', '[]'); } catch { /* about:blank */ } }, relay.url);
  try {
    const pcCtx = await browser.createBrowserContext();
    const pc = await pcCtx.newPage();
    await setRelay(pc);
    pc.on('pageerror', e => bad.push(`pc page error: ${e}`));
    await pc.goto(base, { waitUntil: 'domcontentloaded' });
    await pc.waitForFunction(() => !!window.filebox);
    await pc.evaluate(() => window.filebox.openView('transfer', []));
    await pc.waitForSelector('#sheet[open] .xfer-code', { timeout: 15000 });
    const code = await pc.$eval('.xfer-code', e => e.textContent.trim());
    const url = await pc.$eval('.xfer-how .dupe-path', e => e.textContent);
    check(/^[A-Z2-9]{5}-[A-Z2-9]{5}$/.test(code) && url.startsWith(base), `transfer QR address: ${url}`);
    const phCtx = await browser.createBrowserContext();
    const phone = await phCtx.newPage();
    await setRelay(phone);
    phone.on('pageerror', e => bad.push(`phone page error: ${e}`));
    phone.on('response', r => { if (r.status() >= 400) bad.push(`${r.status()} ${r.url()}`); });
    await phone.goto(url, { waitUntil: 'domcontentloaded' });
    const st = s => p => p.waitForFunction(x => document.querySelector('.xfer-status')?.dataset.state === x, { timeout: 30000 }, s);
    await Promise.all([st('direct')(pc), st('direct')(phone)]);
    const input = await pc.$('#sheet input[type=file]');
    await input.uploadFile(join(S, 'img.jpg'));
    await phone.waitForFunction(() => window.filebox.state.items.some(i => i.name === 'img.jpg'), { timeout: 30000 });
    check(true, 'phone ↔ PC connected without any server of ours; a file arrived');
    await pcCtx.close(); await phCtx.close();
  } catch (e) { check(false, `transfer: ${e.message}`); } finally { relay.close(); }

  const notices = await page.evaluate(async () => (await fetch('THIRD_PARTY_NOTICES.md')).status);
  check(notices === 200, 'license notices are published');
  check(bad.length === 0, `no failed requests or page errors${bad.length ? ':\n   ' + bad.join('\n   ') : ''}`);
} finally {
  await browser.close();
  server.close();
  rmSync(site, { recursive: true, force: true });
  if (tmp) rmSync(tmp, { recursive: true, force: true });
}
console.log(failed ? `\n${failed} check(s) failed` : '\nall deployment checks passed');
process.exit(failed ? 1 : 0);
