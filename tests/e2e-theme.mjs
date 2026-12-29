// Theme palette: 나무 / 대리석 / 흑백 / 밤. Menu works by mouse and keyboard, the choice survives a reload,
// every theme passes text contrast (4.5:1 body text, 3:1 large text) and the no-overflow scan at 390 and 1440.
import { join } from 'node:path';
import { openApp, upload, shot, overflowScan, S } from './lib.mjs';

const THEMES = ['wood', 'marble', 'mono', 'night'];

/** Contrast of text against what is really behind it (the nearest painted background), in the page. */
const contrasts = page => page.evaluate(() => {
  const cv = document.createElement('canvas'); cv.width = cv.height = 1;
  const g = cv.getContext('2d', { willReadFrequently: true });
  const rgba = c => { g.clearRect(0, 0, 1, 1); g.fillStyle = '#000'; g.fillStyle = c; g.fillRect(0, 0, 1, 1); return [...g.getImageData(0, 0, 1, 1).data]; };
  const lum = ([r, gg, b]) => { const f = v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(gg) + 0.0722 * f(b); };
  const bgOf = el => {
    const layers = [];
    for (let e = el; e; e = e.parentElement) {
      const c = rgba(getComputedStyle(e).backgroundColor);
      if (c[3] > 0) { layers.push(c); if (c[3] === 255) break; }
    }
    if (!layers.length || layers.at(-1)[3] < 255) layers.push(rgba(getComputedStyle(document.documentElement).backgroundColor));
    let out = layers.pop().slice(0, 3);
    while (layers.length) { const l = layers.pop(), a = l[3] / 255; out = out.map((v, i) => v * (1 - a) + l[i] * a); }
    return out;
  };
  const pick = {
    'body text': '#trayTitle', 'panel title': '#panelTitle', 'panel hint': '#panelHint', 'drawer title': '.drawer-front h3',
    'tool name': '.tool b', 'tool desc': '.tool span', 'primary button': '.btn.primary:not([hidden])', 'small meta': '.item-meta span',
    'format chip': '.fmt', 'footer facts': '.facts', 'theme menu': '.theme-menu button span:last-child',
  };
  const out = {};
  for (const [k, sel] of Object.entries(pick)) {
    const el = [...document.querySelectorAll(sel)].find(e => e.getClientRects().length);
    if (!el) continue;
    const cs = getComputedStyle(el);
    const fg = rgba(cs.color), bg = bgOf(el);
    const a = fg[3] / 255, f = fg.slice(0, 3).map((v, i) => v * a + bg[i] * (1 - a));
    const [L1, L2] = [lum(f), lum(bg)].sort((x, y) => y - x);
    const big = parseFloat(cs.fontSize) >= 24 || (parseFloat(cs.fontSize) >= 18.6 && +cs.fontWeight >= 700);
    out[k] = { ratio: +((L1 + 0.05) / (L2 + 0.05)).toFixed(2), need: big ? 3 : 4.5 };
  }
  return out;
});

export default async function ({ browser, test, eq, ok }) {
  await test('theme: the toolbox ends inside the window and its last drawer (transfer) is reachable, in every theme', async () => {
    const page = await openApp(browser);
    for (const [w, h] of [[1440, 900], [1280, 720]]) {
      await page.setViewport({ width: w, height: h });
      for (const th of THEMES) {
        await page.evaluate(t => window.filebox.theme.set(t), th);
        await page.evaluate(() => scrollTo(0, 0));
        await new Promise(r => setTimeout(r, 120));
        const r = await page.evaluate(() => {
          const p = document.querySelector('.panel'), b0 = p.getBoundingClientRect().bottom;
          p.scrollTop = p.scrollHeight;
          const last = [...p.querySelectorAll('.drawer')].at(-1).getBoundingClientRect();
          const track = getComputedStyle(p).scrollbarColor;
          return { b0, lastBottom: last.bottom, vh: innerHeight, track };
        });
        ok(r.b0 <= r.vh, `${w}x${h} ${th}: panel ends at ${r.b0} > ${r.vh}`);
        ok(r.lastBottom <= r.vh, `${w}x${h} ${th}: last drawer ends at ${r.lastBottom} > ${r.vh}`);
        ok(/transparent|rgba\(0, 0, 0, 0\)/.test(r.track), `${th}: scrollbar track is see-through (${r.track})`);
        // the page must not grow while it scrolls (the panel's outer height stays the same)
        const grow = await page.evaluate(async () => {
          const h0 = document.documentElement.scrollHeight;
          for (let k = 0; k < 4; k++) { scrollTo(0, 1e6); await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))); }
          const h1 = document.documentElement.scrollHeight; scrollTo(0, 0);
          return [h0, h1];
        });
        eq(grow[1], grow[0], `${w}x${h} ${th}: page height changed while scrolling`);
      }
    }
    await page.evaluate(() => { window.filebox.theme.set('wood'); localStorage.removeItem('filebox-theme'); }); // leave the default for the next tests
    await page.close();
  });
  await test('theme: palette menu by mouse and keyboard; the choice survives a reload; no flash of wood', async () => {
    const page = await openApp(browser);
    eq(await page.evaluate(() => document.documentElement.dataset.theme), 'wood', 'default');
    await page.click('#themeBtn');
    eq(await page.$eval('#themeMenu', m => !m.hidden), true);
    eq(await page.$eval('#themeBtn', b => b.getAttribute('aria-expanded')), 'true');
    eq(await page.evaluate(() => document.activeElement.dataset.themePick), 'wood', 'focus on the checked one');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    eq(await page.evaluate(() => [document.documentElement.dataset.theme, document.documentElement.dataset.mode]), ['marble', 'light']);
    eq(await page.$eval('#themeMenu', m => m.hidden), true, 'closes after a pick');
    eq(await page.evaluate(() => document.activeElement.id), 'themeBtn', 'focus back on the button');
    // Escape and outside click close without changing anything
    await page.click('#themeBtn'); await page.keyboard.press('Escape');
    eq(await page.$eval('#themeMenu', m => m.hidden), true);
    await page.click('#themeBtn'); await page.mouse.click(300, 600);
    eq(await page.$eval('#themeMenu', m => m.hidden), true);
    // night by mouse, then reload: the inline script applies it before the app runs
    await page.click('#themeBtn'); await page.click('[data-theme-pick=night]');
    eq(await page.$eval('[data-theme-pick=night]', b => b.getAttribute('aria-checked')), 'true');
    await page.reload({ waitUntil: 'domcontentloaded' });
    eq(await page.evaluate(() => [document.documentElement.dataset.theme, document.documentElement.dataset.mode]), ['night', 'dark']);
    // wood follows the system: dark system → walnut
    await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'dark' }]);
    await page.evaluate(() => window.filebox.theme.set('wood'));
    eq(await page.evaluate(() => document.documentElement.dataset.mode), 'dark');
    await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'light' }]);
    await page.waitForFunction(() => document.documentElement.dataset.mode === 'light');
    eq(page.errors, []);
    await page.evaluate(() => localStorage.removeItem('filebox-theme'));
    await page.close();
  });

  for (const [w, h, dpr, mobile, tag] of [[1440, 900, 1, false, 'desk'], [390, 844, 3, true, 'phone']]) {
    await test(`theme ${tag}: every theme readable (contrast), nothing clipped, screenshots`, async () => {
      const page = await openApp(browser, { width: w, height: h, dpr, mobile });
      for (const th of THEMES) {
        await page.evaluate(t => window.filebox.theme.set(t), th);
        await page.evaluate(() => { const ids = window.filebox.state.items.map(i => i.id); window.filebox.remove?.(ids); });
        await shot(page, `theme-${th}-${tag}-empty`);
        if (th === THEMES[0]) await upload(page, ['sample-3p.pdf', 'img.jpg', 'sample.7z'].map(f => join(S, f)));
        await page.evaluate(() => window.filebox.select(window.filebox.state.items.map(i => i.id)));
        await page.evaluate(() => document.querySelector('.tool[data-op=pdf-merge], .tool')?.click());
        await new Promise(r => setTimeout(r, 200));
        const c = await contrasts(page);
        const bad = Object.entries(c).filter(([, v]) => v.ratio < v.need).map(([k, v]) => `${k} ${v.ratio}`);
        eq(bad, [], `${th}: low contrast`);
        ok(Object.keys(c).length >= 8, `${th}: measured ${Object.keys(c).join(', ')}`);
        eq(await overflowScan(page), [], `${th}: overflow`);
        await shot(page, `theme-${th}-${tag}-work`);
        if (!mobile) { // a sheet with its header bar
          await page.click('#aboutBtn');
          await page.waitForSelector('#sheet[open]');
          await shot(page, `theme-${th}-${tag}-sheet`);
          await page.click('#sheet [data-close]');
        }
        await page.click('#themeBtn');
        const box = await page.$eval('#themeMenu', m => { const r = m.getBoundingClientRect(); return [r.left, r.right, innerWidth]; });
        ok(box[0] >= 0 && box[1] <= box[2], `${th}: menu on screen ${box}`);
        eq(await overflowScan(page, '#themeMenu'), [], `${th}: menu overflow`);
        await shot(page, `theme-${th}-${tag}-menu`);
        await page.keyboard.press('Escape');
      }
      eq(page.errors, []);
      await page.evaluate(() => localStorage.removeItem('filebox-theme'));
      await page.close();
    });
  }
}
