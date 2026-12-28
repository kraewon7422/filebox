// KO/EN switch: in English nothing Korean is left except file names (and the "한" button), names are
// never rewritten, typed form values survive a switch, and the layout stays clean at 390 and 1440.
import { join } from 'node:path';
import { openApp, upload, shot, overflowScan, S } from './lib.mjs';

const FILES = ['sample-3p.pdf', 'img-gps.jpg', 'zip-cp949.zip', 'cp949.txt'];
const HWP = join(S, '..', 'public', 'hwp', 'plain.hwp');

// Hangul on screen outside file names: walk text nodes, skip the ones inside name elements
const leftovers = root => (root || document).querySelectorAll ? [...(function* walk(n) {
  const w = document.createTreeWalker(n, NodeFilter.SHOW_TEXT);
  for (let x; (x = w.nextNode());) {
    const el = x.parentElement;
    if (!el || el.closest('.item-name, .from, .apath, .apv-title, [data-lang], script, style, .preview pre, .sheet-head p, #logList, option') || el.closest('[hidden], dialog:not([open])')) continue;
    if (getComputedStyle(el).display === 'none') continue;
    if (/[가-힣]/.test(x.textContent)) yield x.textContent.trim();
  }
})(root || document.body)] : [];

export default async function ({ browser, test, eq, ok }) {
  for (const [w, hgt, dpr, mobile, tag] of [[1440, 900, 1, false, 'desk'], [390, 844, 3, true, 'phone']]) {
    const page = await openApp(browser, { width: w, height: hgt, dpr, mobile });
    const scan = sel => page.evaluate(`(${leftovers.toString()})(${sel ? `document.querySelector(${JSON.stringify(sel)})` : 'null'})`);
    try {
      await test(`${tag}: English empty page has no Korean left`, async () => {
        await page.click('[data-lang=en]');
        eq(await page.$eval('html', e => e.lang), 'en');
        eq(await scan(), []);
        await shot(page, `i18n-${tag}-empty`);
        eq(await overflowScan(page), [], 'overflow');
      });
      await test(`${tag}: English with files: rows, flags and every tool form`, async () => {
        await upload(page, [...FILES.map(f => join(S, f)), HWP]);
        const names = await page.$$eval('.item-name', els => els.map(e => e.textContent));
        eq(names.sort(), [...FILES, 'plain.hwp'].sort(), 'names shown exactly');
        const ids = await page.evaluate(() => window.filebox.state.items.map(i => i.id));
        const bad = [];
        for (const id of ids) {
          await page.evaluate(id => window.filebox.select([id]), id);
          const ops = await page.$$eval('.tool', els => els.map(e => e.dataset.op));
          for (const op of ops) {
            const isView = await page.evaluate(op => { const o = window.filebox.ops.find(x => x.id === op); return !!(o.view && !o.run); }, op);
            if (isView) continue;
            await page.$eval(`.tool[data-op="${op}"]`, b => b.click());
            for (const s of await scan('.panel')) bad.push(`${op}: ${s}`);
          }
          for (const s of await scan('.tray')) bad.push(`tray: ${s}`);
        }
        eq([...new Set(bad)], []);
        await shot(page, `i18n-${tag}-items`);
        eq(await overflowScan(page), [], 'overflow');
      });
      await test(`${tag}: English sheets (help, file info, archive) have no Korean outside names`, async () => {
        await page.click('#aboutBtn');
        eq(await scan('#sheet'), [], 'help');
        await page.evaluate(() => document.getElementById('sheet').close());
        const pdf = await page.evaluate(() => window.filebox.state.items.find(i => i.name === 'sample-3p.pdf').id);
        await page.evaluate(id => window.filebox.openView('inspect', [id]), pdf);
        await page.waitForSelector('#sheet[open] .kv');
        eq(await scan('#sheet'), [], 'file info');
        await page.evaluate(() => document.getElementById('sheet').close());
        const zip = await page.evaluate(() => window.filebox.state.items.find(i => i.name === 'zip-cp949.zip').id);
        await page.evaluate(id => window.filebox.openView('unpack', [id]), zip);
        await page.waitForSelector('#sheet[open] .arow', { timeout: 8000 });
        eq(await scan('#sheet'), [], 'archive view');
        ok((await page.$$eval('.apath', els => els.map(e => e.textContent).join('|'))).match(/[가-힣]/), 'repaired Korean entry names stay Korean');
        await shot(page, `i18n-${tag}-archive`);
        await page.evaluate(() => document.getElementById('sheet').close());
      });
      await test(`${tag}: typed values survive a language switch; defaults follow the language`, async () => {
        const pdf = await page.evaluate(() => window.filebox.state.items.find(i => i.name === 'sample-3p.pdf').id);
        await page.evaluate(id => window.filebox.select([id]), pdf);
        await page.evaluate(() => document.getElementById('sheet').close());
        await page.$eval('.tool[data-op="pdf-watermark"]', b => b.click());
        eq(await page.$eval('#f-text', e => e.value), 'CONFIDENTIAL', 'English default');
        await page.$eval('#f-text', e => { e.value = '내 표시'; });
        await page.$eval('#f-size', e => { e.value = '77'; });
        await page.$eval('[data-lang=ko]', b => b.click());
        eq(await page.$eval('#opForm h3', e => e.textContent), '워터마크');
        eq([await page.$eval('#f-text', e => e.value), await page.$eval('#f-size', e => e.value)], ['내 표시', '77']);
      });
    } finally {
      // the choice is stored in localStorage: leave the profile in Korean for the other suites
      await page.evaluate(() => localStorage.removeItem('filebox-lang'));
      await page.close();
    }
  }
}
