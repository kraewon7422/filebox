// v2 docs: HWP/HWPX → PDF/TXT/MD and text → PDF in the real browser (Pyodide worker).
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
import { openApp, upload, shot, overflowScan, S, root, OUT } from './lib.mjs';

const H = join(root, 'samples', 'public', 'hwp');
const idOf = (page, name) => page.evaluate(n => window.filebox.state.items.find(i => i.name === n)?.id, name);
/** Run an op and bring back the results' names, notes and bytes (base64). */
const run = (page, id, ids, params = {}) => page.evaluate(async (id, ids, params) => {
  const out = await window.filebox.runOp(id, ids, params);
  const b64 = async blob => { const b = new Uint8Array(await blob.arrayBuffer()); let s = ''; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000)); return btoa(s); };
  return Promise.all(out.map(async i => ({ name: i.name, note: i.note, b64: await b64(i.blob) })));
}, id, ids, params);
const pdfText = async b64 => {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const pdf = await pdfjs.getDocument({ data: new Uint8Array(Buffer.from(b64, 'base64')), verbosity: 0 }).promise;
  let s = '';
  for (let i = 1; i <= pdf.numPages; i++) s += (await (await pdf.getPage(i)).getTextContent()).items.map(x => x.str).join('');
  return { text: s.replace(/\s/g, ''), pages: pdf.numPages };
};
const WANT = ['배포용시험문서입니다.가나다ABC123.', '둘째문단:특수문자①※▶☐〇—“따옴표”', '항목', '속도', '빠름', '마지막문단끝.'];

/** Draw page 1 of a PDF in the page with pdf.js and screenshot it. */
async function shotPdf(browser, b64, name) {
  const p = await openApp(browser, { width: 900, height: 1200 });
  await p.evaluate(async b64 => {
    const pdfjs = await import('/vendor/pdfjs/pdf.min.mjs');
    pdfjs.GlobalWorkerOptions.workerSrc = '/vendor/pdfjs/pdf.worker.min.mjs';
    const data = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
    const pdf = await pdfjs.getDocument({ data, cMapUrl: '/vendor/pdfjs/cmaps/', standardFontDataUrl: '/vendor/pdfjs/standard_fonts/' }).promise;
    const pg = await pdf.getPage(1);
    const vp = pg.getViewport({ scale: 1.4 });
    const c = document.createElement('canvas');
    c.width = vp.width; c.height = vp.height;
    document.body.replaceChildren(c);
    document.body.style.cssText = 'margin:0;background:#888';
    await pg.render({ canvasContext: c.getContext('2d'), viewport: vp, canvas: c }).promise;
  }, b64);
  await p.screenshot({ path: join(OUT, `${name}.png`) });
  await p.close();
}

export default async function ({ browser, test, eq, ok }) {
  for (const [w, hgt, dpr, mobile, tag] of [[1440, 900, 1, false, 'desk'], [390, 844, 3, true, 'phone']]) {
    const page = await openApp(browser, { width: w, height: hgt, dpr, mobile });
    await upload(page, ['plain.hwp', 'plain.hwpx', 'dist.hwp', 'dist_secured.hwpx'].map(f => join(H, f)).concat(join(S, 'cp949.txt')));

    await test(`${tag}: HWP tools are offered and suggested`, async () => {
      await page.evaluate(id => window.filebox.select([id]), await idOf(page, 'plain.hwp'));
      const tools = await page.$$eval('[data-op]', els => els.map(e => e.dataset.op));
      ok(tools.includes('hwp-to-pdf') && tools.includes('hwp-to-text'), tools.join(','));
      await shot(page, `v2-${tag}-hwp-tools`);
      eq(await overflowScan(page), [], 'overflow');
    });

    await test(`${tag}: hwp, hwpx and distribution hwp → PDF with all text`, async () => {
      for (const f of ['plain.hwp', 'plain.hwpx', 'dist.hwp']) {
        const [r] = await run(page, 'hwp-to-pdf', [await idOf(page, f)]);
        eq(r.name, f.replace(/\.hwpx?$/, '.pdf'));
        const { text, pages } = await pdfText(r.b64);
        eq(pages, 1);
        for (const wnt of WANT) ok(text.includes(wnt), `${f}: missing "${wnt}"`);
        if (tag === 'desk' && f === 'plain.hwp') { writeFileSync(join(OUT, 'v2-plain.pdf'), Buffer.from(r.b64, 'base64')); await shotPdf(browser, r.b64, 'v2-plain-pdf-page1'); }
      }
    });

    await test(`${tag}: v9.5 the original page layout is the default; paper and size options show only for text re-flow`, async () => {
      await page.evaluate(id => window.filebox.select([id]), await idOf(page, 'plain.hwp'));
      await page.click('[data-op="hwp-to-pdf"]');
      await page.waitForSelector('#f-layout');
      const vis = () => page.evaluate(() => ['layout', 'pageSize', 'fontSize', 'pageNumbers'].map(k => !document.getElementById(`f-${k}`).closest('label').hidden));
      eq(await vis(), [true, false, false, false]);
      await page.select('#f-layout', 'text');
      eq(await vis(), [true, true, true, true]);
      await shot(page, `v9-${tag}-hwp-form-text`);
      eq(await overflowScan(page), [], 'overflow');
      await page.select('#f-layout', 'page');
      eq(await vis(), [true, false, false, false]);
      const [r] = await run(page, 'hwp-to-pdf', [await idOf(page, 'plain.hwp')]);
      const note = await page.evaluate(() => [...window.filebox.state.items].pop().note);
      ok(/원본 쪽 모양|original layout/.test(note), note);
      const reflow = (await run(page, 'hwp-to-pdf', [await idOf(page, 'plain.hwp')], { layout: 'text', pageSize: 'B5' }))[0];
      const a = await pdfText(r.b64), b2 = await pdfText(reflow.b64);
      ok(a.pages === 1 && b2.pages === 1 && b2.text.includes('따옴표'), 'both engines');
      await page.evaluate(() => document.querySelector('#opForm .btn.ghost')?.click());
    });

    await test(`${tag}: hwp → markdown and txt`, async () => {
      const id = await idOf(page, 'plain.hwpx');
      const [md] = await run(page, 'hwp-to-text', [id], { format: 'md' });
      eq(md.name, 'plain.md');
      const s = Buffer.from(md.b64, 'base64').toString('utf8');
      ok(s.includes('| 항목 | 값 |') && s.includes('| 속도 | 빠름 |'), 'table in markdown');
      const [txt] = await run(page, 'hwp-to-text', [id], { format: 'txt' });
      ok(Buffer.from(txt.b64, 'base64').toString('utf8').includes('항목\t값'));
    });

    await test(`${tag}: encrypted HWPX gives a clear Korean error, no MCP hints`, async () => {
      const err = await page.evaluate(async id => { try { await window.filebox.runOp('hwp-to-pdf', [id]); return 'no error'; } catch (e) { return e.message; } }, await idOf(page, 'dist_secured.hwpx'));
      const log = await page.$eval('#logList', el => el.textContent);
      const msg = err + log;
      ok(/암호화된 HWPX/.test(msg), msg.slice(-200));
      ok(!/hwp_open_in_hangul|hwp_preview/.test(msg), 'no MCP tool names');
    });

    await test(`${tag}: CP949 text file → PDF`, async () => {
      const [r] = await run(page, 'text-to-pdf', [await idOf(page, 'cp949.txt')]);
      const { text } = await pdfText(r.b64);
      ok(/[가-힣]{2}/.test(text), 'korean text present');
    });

    await test(`${tag}: no console errors`, async () => { eq(page.errors.filter(e => !/암호화된 HWPX/.test(e)), []); });
    await page.close();
  }
}
