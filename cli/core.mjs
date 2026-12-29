// Filebox for the command line and for AI tools: the web app itself, run in a headless Chrome or Edge on this
// computer. Files go from disk into that local browser and the results come back to disk; nothing is uploaded.
// By default the app is loaded from the published site (only its code comes from there, kept by the browser
// after the first run); `local: true` serves this repository instead (after `npm run vendor`), with no internet.
import puppeteer from 'puppeteer-core';
import { createServer } from 'node:http';
import { createReadStream, existsSync, mkdirSync, renameSync, statSync, copyFileSync, rmSync, mkdtempSync } from 'node:fs';
import { homedir, platform, tmpdir } from 'node:os';
import { join, resolve, extname, dirname, parse, sep, normalize } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { pipeline } from 'node:stream';

export const SITE = 'https://kraewon7422.github.io/filebox/';
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));

/** Chrome or Edge on this computer (FILEBOX_BROWSER overrides) */
export function findBrowser() {
  if (process.env.FILEBOX_BROWSER) return process.env.FILEBOX_BROWSER;
  const os = platform();
  const bases = [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA].filter(Boolean);
  const paths = os === 'win32'
    ? bases.flatMap(b => [join(b, 'Google', 'Chrome', 'Application', 'chrome.exe'), join(b, 'Microsoft', 'Edge', 'Application', 'msedge.exe')])
    : os === 'darwin'
      ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', '/Applications/Chromium.app/Contents/MacOS/Chromium']
      : [];
  for (const p of paths) if (existsSync(p)) return p;
  if (os !== 'win32') {
    for (const n of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge']) {
      try { const p = execFileSync('which', [n], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); if (p) return p; } catch { /* not this one */ }
    }
  }
  throw new Error('Chrome or Edge was not found. Install one, or set FILEBOX_BROWSER to its path.');
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml', '.webp': 'image/webp', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.wasm': 'application/wasm', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.otf': 'font/otf', '.py': 'text/plain; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8', '.gz': 'application/gzip', '.zip': 'application/zip',
};

/** this repository's app files on 127.0.0.1 (only those the published site has), cross-origin isolated */
async function serveRepo() {
  if (!existsSync(join(REPO, 'index.html')) || !existsSync(join(REPO, 'vendor'))) {
    throw new Error(`--local needs the app with its engines next to this tool (${REPO}): run "npm ci" and "npm run vendor" there first.`);
  }
  const { PUBLIC } = await import('../server/share.mjs');
  const server = createServer((req, res) => {
    let rel;
    try { rel = decodeURIComponent(new URL(req.url, 'http://x').pathname).replace(/^\/+/, '') || 'index.html'; } catch { res.writeHead(400).end(); return; }
    // as server/share.mjs: no dot segments ("js/../.git/config" matches the js/ pattern), only the site's files
    const clean = normalize(rel).split(sep).join('/');
    const full = join(REPO, clean);
    let st = null;
    if (clean === rel && !clean.split('/').some(x => x.startsWith('.')) && PUBLIC.some(re => re.test(clean))) { try { st = statSync(full); } catch { /* none */ } }
    if (!st?.isFile()) { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'content-type': MIME[extname(full).toLowerCase()] || 'application/octet-stream', 'content-length': st.size,
      'cache-control': 'no-cache', 'cross-origin-opener-policy': 'same-origin', 'cross-origin-embedder-policy': 'require-corp' });
    if (req.method === 'HEAD') { res.end(); return; }
    pipeline(createReadStream(full), res, () => {});
  });
  await new Promise(ok => server.listen(0, '127.0.0.1', ok));
  return server;
}

/**
 * A free path in `dir` for a result name: "name.ext", else "name (2).ext", … Folders in the name (files unpacked
 * from an archive) are kept as folders under `dir`; "." and ".." parts are dropped, so nothing lands outside it.
 */
function freeName(dir, name) {
  const parts = String(name).split(/[\\/]+/).map(x => x.replace(/[:*?"<>|\u0000-\u001f]/g, '_').replace(/[. ]+$/, '')).filter(x => x && x !== '.' && x !== '..');
  const base = parts.pop() || 'result';
  const folder = join(dir, ...parts);
  if (!resolve(folder).startsWith(resolve(dir))) throw new Error(`unsafe result name: ${name}`);
  mkdirSync(folder, { recursive: true });
  const p = parse(base);
  for (let k = 1; ; k++) {
    const f = join(folder, k === 1 ? p.base : `${p.name} (${k})${p.ext}`);
    if (!existsSync(f)) return f;
  }
}

/** "key=value" → typed value for that setting */
function typed(def, v) {
  if (def.type === 'number' || def.type === 'range') {
    const n = Number(v);
    if (!Number.isFinite(n)) throw new Error(`setting "${def.key}" needs a number, got "${v}"`);
    return n;
  }
  if (def.type === 'checkbox') return v === true || ['true', '1', 'yes', 'on'].includes(String(v).toLowerCase());
  if (def.type === 'select' && def.options && !def.options.some(o => String(o.value) === String(v))) {
    throw new Error(`setting "${def.key}" is one of: ${def.options.map(o => o.value).join(', ')} (got "${v}")`);
  }
  return String(v);
}

export class Filebox {
  /**
   * site: app address (default the published one); local: serve this repository instead; browser: Chrome/Edge
   * path; profile: browser profile folder (keeps the app and its engines between runs); lang: 'ko' | 'en'
   * (tool names and messages); log: (msg) => void (progress, on stderr in the CLI); timeout: ms per job
   */
  constructor({ site = process.env.FILEBOX_SITE || SITE, local = !!process.env.FILEBOX_LOCAL, browser, profile, lang = 'ko', log = () => {}, timeout = 30 * 60e3 } = {}) {
    Object.assign(this, { site, local, browserPath: browser, profile, lang, log, timeout });
    this.queue = Promise.resolve();
  }

  async open() {
    if (this.page && !this.page.isClosed()) return this.page;
    await this.close();
    let url = this.site;
    if (this.local) {
      this.server = await serveRepo();
      // ?nosw: no service worker here (each run gets a new port, so a new origin and another cached copy of the
      // engines in the profile); this server sends the isolation headers itself
      url = `http://127.0.0.1:${this.server.address().port}/?nosw`;
    }
    const executablePath = this.browserPath || findBrowser();
    const args = ['--no-first-run', '--no-default-browser-check', '--disable-features=Translate'];
    const dir = this.profile || join(homedir(), '.filebox', 'browser-profile');
    mkdirSync(dir, { recursive: true });
    try {
      this.browser = await puppeteer.launch({ executablePath, headless: true, userDataDir: dir, args, protocolTimeout: 0 });
    } catch (e) {
      // the profile is in use by another run: a throwaway one (the engines are downloaded again)
      this.log(`browser profile busy (${String(e.message).split('\n')[0]}); using a temporary one`);
      this.tmpProfile = mkdtempSync(join(tmpdir(), 'filebox-profile-'));
      this.browser = await puppeteer.launch({ executablePath, headless: true, userDataDir: this.tmpProfile, args, protocolTimeout: 0 });
    }
    const page = await this.browser.newPage();
    // the page's own console only when asked (FILEBOX_DEBUG=1): errors reach the caller as the job's error anyway
    if (process.env.FILEBOX_DEBUG) page.on('console', m => this.log(`page ${m.type()}: ${m.text().slice(0, 500)}`));
    this.log(`opening ${url}`);
    await page.goto(url, { waitUntil: 'load', timeout: 180000 });
    // The first visit of the published site reloads once, when its service worker takes over (it adds the
    // cross-origin isolation the Office engine needs). Wait for the app on the settled page: isolated, or still
    // not after 15 s (a browser that does not isolate: everything but Office works).
    const t0 = Date.now();
    for (;;) {
      let st = null;
      try { st = await page.evaluate(() => ({ app: !!window.filebox, iso: self.crossOriginIsolated })); } catch { /* reloading */ }
      if (st?.app && (st.iso || Date.now() - t0 > 15000)) break;
      if (Date.now() - t0 > 180000) throw new Error(`the app did not start in the browser (${url})`);
      await sleep(250);
    }
    await page.evaluate(async (u, l) => { (await import(u)).setLang(l); }, new URL('js/i18n.js', page.url()).href, this.lang);
    // results go to disk through the browser's own download path (no copy through this process's memory)
    this.cdp = await this.browser.target().createCDPSession();
    this.downloads = new Map(); // guid → waiting resolve, or the final state when it came first (small files)
    this.cdp.on('Browser.downloadWillBegin', e => { const w = this.begin; this.begin = null; w?.(e.guid); });
    this.browser.on('disconnected', () => this.onGone?.());
    this.cdp.on('Browser.downloadProgress', e => {
      this.onProgress?.();
      if (e.state !== 'completed' && e.state !== 'canceled') return;
      const w = this.downloads.get(e.guid);
      if (typeof w === 'function') { this.downloads.delete(e.guid); w(e.state); } else this.downloads.set(e.guid, e.state);
    });
    this.page = page;
    return page;
  }

  async close() {
    const b = this.browser;
    this.page = this.browser = this.cdp = null;
    await b?.close().catch(() => {});
    this.server?.close();
    this.server = null;
    if (this.tmpProfile) { rmSync(this.tmpProfile, { recursive: true, force: true }); this.tmpProfile = null; }
  }

  /** one job at a time, as the app does; a crashed tab is replaced before the next one */
  serial(fn) {
    const job = this.queue.then(async () => {
      try { return await fn(); } catch (e) {
        // an error from the page arrives with the page's stack appended: the message is its first line
        if (e?.message && !process.env.FILEBOX_DEBUG) e.message = e.message.split('\n')[0];
        if (e?.restart || !this.page || this.page.isClosed() || !this.browser?.connected || /Target closed|Session closed|Connection closed|crash|detached/i.test(String(e?.message))) {
          this.log('the browser tab stopped; it is restarted for the next job');
          await this.close();
        }
        throw e;
      }
    });
    this.queue = job.catch(() => {});
    return job;
  }

  /** put files on the app's workbench → their item ids (after the type check and the background checks) */
  async add(paths) {
    const page = await this.open();
    const abs = paths.map(p => resolve(p));
    for (const p of abs) { if (!existsSync(p) || !statSync(p).isFile()) throw new Error(`not a file: ${p}`); }
    const before = await page.evaluate(() => window.filebox.state.items.map(i => i.id));
    const input = await page.$('#file');
    await input.uploadFile(...abs);
    await page.waitForFunction((n, b) => {
      const fresh = window.filebox.state.items.filter(i => !b.includes(i.id));
      return fresh.length >= n && fresh.every(i => i.det && !i.annotating);
    }, { timeout: 300000, polling: 100 }, abs.length, before);
    return page.evaluate(b => window.filebox.state.items.filter(i => !b.includes(i.id)).map(i => i.id), before);
  }

  async clear(ids) { if (ids?.length) await this.page?.evaluate(ids => window.filebox.remove(ids), ids).catch(() => {}); }

  /** the tools that run without a screen; with paths: only those that take these files (together) */
  tools(paths = []) {
    return this.serial(async () => {
      const page = await this.open();
      const ids = paths.length ? await this.add(paths) : [];
      try {
        return await page.evaluate(async (ids, u) => {
          const { t } = await import(u);
          const items = window.filebox.state.items.filter(i => ids.includes(i.id));
          const fits = o => { try { return o.accepts(items); } catch { return false; } };
          return window.filebox.ops.filter(o => o.run && (!ids.length || fits(o))).map(o => ({
            id: o.id, group: t(o.group), title: t(o.title), description: o.desc ? t(o.desc) : '',
            settings: o.params.map(p => ({
              key: p.key, type: p.type || 'text', label: p.label ? t(p.label) : p.key,
              default: typeof p.default === 'function' ? p.default() : p.default ?? null,
              ...(p.options ? { options: p.options.map(([value, label]) => ({ value, label: t(label) })) } : {}),
              ...(p.min != null ? { min: p.min } : {}), ...(p.max != null ? { max: p.max } : {}),
              ...(p.help ? { help: t(p.help) } : {}),
            })),
          }));
        }, ids, new URL('js/i18n.js', page.url()).href);
      } finally { await this.clear(ids); }
    });
  }

  /** what each file really is (by its content, not its name) and what the app warns about */
  inspect(paths) {
    return this.serial(async () => {
      const page = await this.open();
      const ids = await this.add(paths);
      try {
        await page.evaluate(ids => window.filebox.select(ids), ids);
        await sleep(100); // one redraw: the warnings are shown on the rows
        return await page.evaluate(async (ids, u) => {
          const { t } = await import(u);
          return window.filebox.state.items.filter(i => ids.includes(i.id)).map(i => {
            const row = document.querySelector(`#items li.item[data-id="${i.id}"]`);
            const d = i.det || {};
            const extra = Object.fromEntries(Object.entries(d).filter(([k, v]) => !['ext', 'kind', 'label', 'mime'].includes(k) && v != null && typeof v !== 'object'));
            return {
              name: i.name, size: i.blob.size, type: d.label ? t(d.label) : '', ext: d.ext || '', kind: d.kind || '', mime: d.mime || '', ...extra,
              // the marks the app shows on the row: warnings (wrong extension, GPS location, …) and facts (pages)
              flags: row ? [...row.querySelectorAll('.flag')].map(f => f.textContent.trim()) : [],
            };
          });
        }, ids, new URL('js/i18n.js', page.url()).href);
      } finally { await this.clear(ids); }
    });
  }

  /**
   * Run a tool on files and save the results in `out` → [{ path, name, size, note }].
   * settings: { key: value } (see tools()); password: the answer when the tool asks for one.
   */
  run(tool, paths, { settings = {}, out = '.', password = null } = {}) {
    return this.serial(async () => {
      const page = await this.open();
      const spec = (await page.evaluate(id => {
        const o = window.filebox.ops.find(x => x.id === id);
        return o ? { run: !!o.run, params: o.params.map(p => ({ key: p.key, type: p.type || 'text', options: p.options?.map(([value]) => ({ value })) })) } : null;
      }, tool));
      if (!spec) throw new Error(`unknown tool "${tool}" (list them with: filebox tools)`);
      if (!spec.run) throw new Error(`"${tool}" works only on screen, in the app`);
      const params = {};
      for (const [k, v] of Object.entries(settings)) {
        const def = spec.params.find(p => p.key === k);
        if (!def) throw new Error(`"${tool}" has no setting "${k}" (it has: ${spec.params.map(p => p.key).join(', ') || 'none'})`);
        params[k] = typed(def, v);
      }
      // the password opens the input: it also fills the tool's own "password" setting (Office documents, PDF unlock,
      // archives), but never where that setting is the password of what is made (pack-zip, pack-archive)
      if (password != null && !('password' in params) && !/^pack-/.test(tool) && spec.params.some(p => p.key === 'password')) params.password = String(password);
      const outDir = resolve(out);
      mkdirSync(outDir, { recursive: true });
      const ids = await this.add(paths);
      let made = [];
      try {
        const fits = await page.evaluate((id, ids) => {
          const items = window.filebox.state.items.filter(i => ids.includes(i.id));
          try { return window.filebox.ops.find(o => o.id === id).accepts(items); } catch { return false; }
        }, tool, ids);
        if (!fits) throw new Error(`"${tool}" does not take ${paths.length === 1 ? 'this file' : 'these files together'} (see which tools do: filebox tools <files>)`);
        // a tool that asks for a password gets this one once per question; asked again (it was wrong), it gets no
        // answer and stops, instead of trying the same wrong password forever
        await page.evaluate(pw => {
          const asked = new Set();
          window.filebox.setAsk((msg, o) => { if (o.type !== 'password' || pw == null || asked.has(msg)) return null; asked.add(msg); return pw; });
        }, password);
        const job = page.evaluate(async (tool, ids, params) => {
          const r = await window.filebox.runOp(tool, ids, params);
          if (r == null) throw new Error('the tool did not finish');
          return r.map(i => ({ id: i.id, name: i.name, size: i.blob.size, note: i.note || '' }));
        }, tool, ids, params);
        let timer;
        made = await Promise.race([job, new Promise((_, rej) => { timer = setTimeout(() => rej(Object.assign(new Error(`no result after ${Math.round(this.timeout / 60e3)} min`), { restart: true })), this.timeout); })])
          .finally(() => clearTimeout(timer));
        await this.cdp.send('Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: outDir, eventsEnabled: true });
        const saved = [];
        for (const m of made) saved.push({ path: await this.save(m.id, outDir, m.name), name: m.name, size: m.size, note: m.note });
        return saved;
      } finally {
        await page.evaluate(() => window.filebox.setAsk(null)).catch(() => {});
        await this.clear([...ids, ...made.map(m => m.id)]);
      }
    });
  }

  /** save one workbench item into `dir` under its own name (a free one when taken) */
  async save(id, dir, name) {
    let startTimer, stallTimer, guid = null;
    const gone = new Promise((_, no) => { this.onGone = () => no(new Error('the browser closed while saving')); });
    gone.catch(() => {});
    try {
      const begun = new Promise((ok, no) => { this.begin = ok; startTimer = setTimeout(() => no(new Error(`saving ${name} did not start`)), 60000); });
      begun.catch(() => {});
      await this.page.evaluate(id => {
        const it = window.filebox.state.items.find(i => i.id === id);
        if (!it) throw new Error('result not found');
        const a = document.createElement('a');
        a.href = URL.createObjectURL(it.blob); a.download = 'result';
        document.body.append(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 600000);
      }, id);
      guid = await Promise.race([begun, gone]);
      const early = this.downloads.get(guid);
      const state = typeof early === 'string' ? early : await Promise.race([gone, new Promise((ok, no) => {
        this.downloads.set(guid, ok);
        // no progress for 2 minutes: stalled (each progress event restarts the clock)
        this.onProgress = () => { clearTimeout(stallTimer); stallTimer = setTimeout(() => no(new Error(`saving ${name} stalled`)), 120000); };
        this.onProgress();
      })]);
      if (state !== 'completed') throw new Error(`saving ${name} failed`);
      const target = freeName(dir, name);
      const tmp = join(dir, guid);
      try { renameSync(tmp, target); } catch { copyFileSync(tmp, target); rmSync(tmp, { force: true }); }
      return target;
    } finally {
      clearTimeout(startTimer); clearTimeout(stallTimer);
      this.begin = this.onProgress = this.onGone = null;
      if (guid) this.downloads.delete(guid);
    }
  }
}
