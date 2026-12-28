// Shared browser-test helpers (puppeteer-core + installed Chrome + python http.server).
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

export const root = join(dirname(fileURLToPath(import.meta.url)), '..');
export const S = join(root, 'samples', 'generated');
export const OUT = join(root, 'tests', 'out');
mkdirSync(OUT, { recursive: true });
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
export const PORT = Number(process.env.FB_PORT || 8790);
export const BASE = `http://localhost:${PORT}/`;

export async function startServer() {
  let r = null;
  try { r = await fetch(BASE); } catch { /* not running */ }
  if (r?.ok) {
    if (r.headers.get('cross-origin-embedder-policy') !== 'require-corp') throw new Error(`port ${PORT}: a server without COOP/COEP is running (old "python -m http.server"?). Stop it, or use FB_PORT.`);
    return { stop() {} };
  }
  // the dev server sends COOP/COEP like the published site (the Office engine needs a cross-origin isolated page)
  const p = spawn(process.execPath, [join(root, 'scripts', 'serve.mjs'), String(PORT)], { cwd: root, stdio: 'ignore' });
  for (let i = 0; i < 50; i++) {
    await new Promise(r => setTimeout(r, 200));
    try { if ((await fetch(BASE)).ok) return { stop: () => p.kill() }; } catch { /* wait */ }
  }
  p.kill();
  throw new Error('server did not start');
}

export async function launch() {
  return puppeteer.launch({
    executablePath: CHROME, headless: true,
    args: ['--no-first-run', '--no-default-browser-check', '--disable-extensions', '--lang=ko-KR'],
  });
}

/** Open the app in a fresh page; collects console errors into page.errors. */
export async function openApp(browser, { width = 1440, height = 900, dpr = 1, mobile = false, query = '?nosw' } = {}) {
  const page = await browser.newPage();
  page.errors = [];
  page.on('console', m => { if (m.type() === 'error') page.errors.push(m.text()); });
  page.on('pageerror', e => page.errors.push(String(e)));
  await page.setViewport({ width, height, deviceScaleFactor: dpr, isMobile: mobile, hasTouch: mobile });
  await page.goto(BASE + query, { waitUntil: 'networkidle0' });
  await page.waitForFunction(() => !!window.filebox);
  return page;
}

export async function upload(page, paths) {
  const before = await page.evaluate(() => window.filebox.state.items.length);
  const input = await page.$('#file');
  await input.uploadFile(...paths);
  await page.waitForFunction(n => window.filebox.state.items.length >= n, { timeout: 30000 }, before + paths.length);
}

export async function shot(page, name) {
  await new Promise(r => setTimeout(r, 150));
  await page.screenshot({ path: join(OUT, `${name}.png`), fullPage: false });
}

/**
 * Overflow + sibling-overlap scan: elements wider than the viewport, text that is clipped,
 * and visible siblings that overlap each other.
 */
export async function overflowScan(page, scope = 'body') {
  return page.evaluate(sel => {
    const problems = [];
    const vw = document.documentElement.clientWidth;
    if (document.documentElement.scrollWidth > vw + 1) problems.push(`page scrollWidth ${document.documentElement.scrollWidth} > ${vw}`);
    const root = document.querySelector(sel);
    const els = root ? root.querySelectorAll('*') : [];
    const visible = el => { const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none'; };
    for (const el of els) {
      if (!visible(el)) continue;
      const r = el.getBoundingClientRect();
      const inScroller = el.closest('.sheet-body, .log ol, .preview pre, .scroll');
      if (!inScroller && r.right > vw + 1) problems.push(`right overflow: ${el.tagName}.${el.className} "${(el.textContent || '').slice(0, 30)}" right=${Math.round(r.right)}`);
      const cs = getComputedStyle(el);
      if (el.children.length === 0 && (el.textContent || '').trim() && cs.overflow !== 'visible' && el.scrollWidth > el.clientWidth + 1 && !['INPUT', 'SELECT', 'TEXTAREA', 'PRE', 'CODE'].includes(el.tagName)) {
        problems.push(`clipped text: ${el.tagName}.${el.className} "${el.textContent.slice(0, 30)}"`);
      }
    }
    // short names (no spaces, ≤ 24 chars) must sit on one line: catches columns squeezed by mistake
    for (const el of root ? root.querySelectorAll('.item-name, .arow .path') : []) {
      const t = (el.textContent || '').trim();
      if (!t || /\s/.test(t) || [...t].length > 24 || !visible(el)) continue;
      const lh = parseFloat(getComputedStyle(el).lineHeight) || 20;
      if (el.getBoundingClientRect().height > lh * 1.5) problems.push(`short name wraps: "${t}"`);
    }
    // sibling overlap among flex/grid children
    for (const parent of root ? root.querySelectorAll('*') : []) {
      if (parent.closest('svg')) continue;
      const kids = [...parent.children].filter(k => visible(k) && getComputedStyle(k).position === 'static');
      for (let i = 0; i < kids.length; i++) for (let j = i + 1; j < kids.length; j++) {
        const a = kids[i].getBoundingClientRect(), b = kids[j].getBoundingClientRect();
        const ox = Math.min(a.right, b.right) - Math.max(a.left, b.left);
        const oy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
        if (ox > 2 && oy > 2) problems.push(`overlap: ${kids[i].tagName}.${kids[i].getAttribute('class')} × ${kids[j].tagName}.${kids[j].getAttribute('class')} in ${parent.tagName}.${parent.getAttribute('class')}`);
      }
    }
    return [...new Set(problems)].slice(0, 30);
  }, scope);
}

export function makeTester() {
  let pass = 0, fail = 0;
  const failures = [];
  return {
    async test(name, fn) {
      try { await fn(); pass++; process.stdout.write('.'); } catch (e) { fail++; failures.push(`✗ ${name}: ${e.message}`); process.stdout.write('F'); }
    },
    eq(a, b, msg = '') { const A = JSON.stringify(a), B = JSON.stringify(b); if (A !== B) throw new Error(`${msg} expected ${B}, got ${A}`); },
    ok(v, msg = 'expected truthy') { if (!v) throw new Error(msg); },
    async throws(fn, re) {
      let err = null;
      try { await fn(); } catch (e) { err = e; }
      if (!err) throw new Error(`expected an error matching ${re}`);
      if (re && !re.test(err.message)) throw new Error(`wrong error: ${err.message}`);
    },
    report() { console.log('\n' + failures.join('\n')); console.log(`\n${pass}/${pass + fail} passed`); return fail; },
  };
}
