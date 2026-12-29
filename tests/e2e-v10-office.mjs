// v10 Office: Word / Excel / PowerPoint (new and old formats, OpenDocument, RTF) → PDF and between formats,
// through the LibreOffice engine in the real browser (cross-origin isolated page).
import { join } from 'node:path';
import { openApp, upload, shot, overflowScan, S, OUT } from './lib.mjs';

const idOf = (page, name) => page.evaluate(n => window.filebox.state.items.find(i => i.name === n)?.id, name);
const run = (page, id, ids, params = {}) => page.evaluate(async (id, ids, params) => {
  const out = await window.filebox.runOp(id, ids, params);
  const b64 = async blob => { const b = new Uint8Array(await blob.arrayBuffer()); let s = ''; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000)); return btoa(s); };
  return Promise.all(out.map(async i => ({ name: i.name, type: i.blob.type, b64: await b64(i.blob) })));
}, id, ids, params);
const pdfText = async b64 => {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const pdf = await pdfjs.getDocument({ data: new Uint8Array(Buffer.from(b64, 'base64')), verbosity: 0 }).promise;
  let s = '';
  for (let i = 1; i <= pdf.numPages; i++) s += (await (await pdf.getPage(i)).getTextContent()).items.map(x => x.str).join('');
  return { text: s.replace(/\s/g, ''), pages: pdf.numPages, meta: await pdf.getMetadata().catch(() => null) };
};
// what each sample must say (spaces removed)
const WORD = ['화학수행평가보고서', 'Python으로그래프를그렸다', '시간(초)', '결론:온도가높을수록빨랐다'];
const SHEET = ['이름', '가람', '88', '나래', '95', '91.5'];
const SLIDES = ['동아리발표', '첫번째장:활동소개', '실험결과', '두번째장:평균91.5점'];
const FILES = { docx: WORD, doc: WORD, odt: WORD, rtf: WORD, xlsx: SHEET, xls: SHEET, ods: SHEET, pptx: SLIDES, ppt: SLIDES, odp: SLIDES };

/** Draw page 1 of a PDF with pdf.js and screenshot it. */
async function shotPdf(browser, b64, name) {
  const p = await openApp(browser, { width: 900, height: 1000 });
  await p.evaluate(async b64 => {
    const pdfjs = await import('/vendor/pdfjs/pdf.min.mjs');
    pdfjs.GlobalWorkerOptions.workerSrc = '/vendor/pdfjs/pdf.worker.min.mjs';
    const data = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
    const pdf = await pdfjs.getDocument({ data, cMapUrl: '/vendor/pdfjs/cmaps/', standardFontDataUrl: '/vendor/pdfjs/standard_fonts/' }).promise;
    const pg = await pdf.getPage(1);
    const vp = pg.getViewport({ scale: 1.3 });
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
  const page = await openApp(browser);
  await upload(page, Object.keys(FILES).map(e => join(S, `office.${e}`)));

  await test('desk: the page is cross-origin isolated (the engine needs threads)', async () => {
    eq(await page.evaluate(() => crossOriginIsolated), true);
  });

  await test('desk: Office files are detected and offered the Office tools', async () => {
    const det = await page.evaluate(() => window.filebox.state.items.map(i => `${i.name}:${i.det?.ext}`));
    for (const e of Object.keys(FILES)) ok(det.includes(`office.${e}:${e}`), det.join(' '));
    await page.evaluate(id => window.filebox.select([id]), await idOf(page, 'office.docx'));
    const tools = await page.$$eval('[data-op]', els => els.map(e => e.dataset.op));
    ok(tools.includes('office-to-pdf') && tools.includes('word-convert') && !tools.includes('sheet-convert'), tools.join(','));
    await shot(page, 'v10-desk-office-tools');
    eq(await overflowScan(page), [], 'overflow');
  });

  let docxPdf = null;
  await test('desk: all ten formats → PDF with every Korean line (first run starts the engine)', async () => {
    for (const e of Object.keys(FILES)) {
      const t0 = Date.now();
      const [r] = await run(page, 'office-to-pdf', [await idOf(page, `office.${e}`)]);
      eq(r.name, 'office.pdf');
      eq(r.type, 'application/pdf');
      const { text, pages } = await pdfText(r.b64);
      for (const w of FILES[e]) ok(text.includes(w), `${e}: missing ${w} in ${text.slice(0, 200)}`);
      if (e === 'pptx') eq(pages, 2, 'one page per slide');
      if (e === 'docx') docxPdf = r.b64;
      console.log(`      ${e} → pdf ${Date.now() - t0} ms`);
    }
    await shotPdf(browser, docxPdf, 'v10-docx-pdf-page1');
  });

  await test('desk: PDF/A option writes a PDF/A document', async () => {
    const [r] = await run(page, 'office-to-pdf', [await idOf(page, 'office.docx')], { pdfa: true });
    const xmp = Buffer.from(r.b64, 'base64').toString('latin1');
    ok(/pdfaid:part["=>\s]*2/.test(xmp) || /<pdfaid:part>2<\/pdfaid:part>/.test(xmp), 'PDF/A-2 marker in XMP');
  });

  await test('desk: between formats: docx → odt, xlsx → csv, pptx → odp, and each result is readable again', async () => {
    const [odt] = await run(page, 'word-convert', [await idOf(page, 'office.docx')], { to: 'odt' });
    eq(odt.name, 'office.odt');
    const [csv] = await run(page, 'sheet-convert', [await idOf(page, 'office.xlsx')], { to: 'csv' });
    const csvText = Buffer.from(csv.b64, 'base64').toString('utf8');
    ok(csvText.includes('가람') && csvText.includes('88') && csvText.includes('91.5'), csvText);
    const [odp] = await run(page, 'slide-convert', [await idOf(page, 'office.pptx')], { to: 'odp' });
    eq(odp.name, 'office.odp');
    // the converted files go back on the workbench, are detected, and convert to PDF again
    const ids = await page.evaluate(async list => {
      const files = list.map(([n, b]) => new File([Uint8Array.from(atob(b), c => c.charCodeAt(0))], 'again-' + n));
      const before = window.filebox.state.items.length;
      await window.filebox.addFiles(files);
      return window.filebox.state.items.slice(before).map(i => [i.id, i.det?.ext]);
    }, [[odt.name, odt.b64], [odp.name, odp.b64]]);
    eq(ids.map(x => x[1]), ['odt', 'odp']);
    for (const [id, e] of ids) {
      const [r] = await run(page, 'office-to-pdf', [id]);
      const { text } = await pdfText(r.b64);
      for (const w of FILES[e]) ok(text.includes(w), `${e} again: missing ${w}`);
    }
  });

  await test('desk: a Korean CSV saved as CP949 → XLSX keeps the Korean', async () => {
    await upload(page, [join(S, 'office-cp949.csv')]);
    const id = await idOf(page, 'office-cp949.csv');
    eq(await page.evaluate(i => window.filebox.state.items.find(x => x.id === i).det?.ext, id), 'csv');
    const [x] = await run(page, 'sheet-convert', [id], { to: 'xlsx' });
    eq(x.name, 'office-cp949.xlsx');
    const back = await page.evaluate(async b => {
      const before = window.filebox.state.items.length;
      await window.filebox.addFiles([new File([Uint8Array.from(atob(b), c => c.charCodeAt(0))], 'back.xlsx')]);
      return window.filebox.state.items[before].id;
    }, x.b64);
    const [pdf] = await run(page, 'office-to-pdf', [back]);
    const { text } = await pdfText(pdf.b64);
    for (const w of ['이름', '점수', '가람', '88', '나래', '95']) ok(text.includes(w), `missing ${w} in ${text}`);
  });

  await test('desk: cancel stops a conversion, and the next one still works', async () => {
    const msg = await page.evaluate(async id => {
      const p = window.filebox.runOp('office-to-pdf', [id]).then(() => 'finished', e => e.message);
      await new Promise(r => setTimeout(r, 30));
      document.querySelector('#cancelBtn')?.click();
      return p;
    }, await idOf(page, 'office.pptx'));
    ok(msg === '멈췄어요.' || msg === 'finished', msg); // a very fast run may finish before the click
    const [r] = await run(page, 'office-to-pdf', [await idOf(page, 'office.docx')]);
    ok((await pdfText(r.b64)).text.includes(WORD[0]));
  });

  ok(page.errors.filter(e => !/LOK|warn:|\[Worker\]/.test(e)).length === 0, page.errors.join('\n'));
  await test('desk: a cancelled conversion keeps the engine busy until it is free; another engine starting does not stop it', async () => {
    const r = await page.evaluate(async id => {
      const O = await import('/js/lib/office.js'), E = await import('/js/lib/engines.js'), OCR = await import('/js/lib/ocr.js');
      const it = window.filebox.state.items.find(i => i.id === id);
      const bytes = new Uint8Array(await it.blob.arrayBuffer());
      const busy = () => E.engineState().find(e => e.name === 'office').busy;
      const ac = new AbortController();
      const p = O.convertOffice(bytes, { from: 'docx', to: 'pdf' }, { signal: ac.signal });
      await null;
      ac.abort(); // at once: the job inside the engine is still running
      const cancelled = await p.then(() => 'finished', e => e.name);
      const busyAfterCancel = busy();
      // another heavy engine starts meanwhile: it must not stop the working Office engine
      const c = document.createElement('canvas'); c.width = 400; c.height = 120;
      const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, 400, 120); g.fillStyle = '#000'; g.font = '40px sans-serif'; g.fillText('가나다 123', 20, 70);
      await OCR.recognize(c, { engine: 'tesseract' });
      for (let k = 0; k < 600 && busy(); k++) await new Promise(res => setTimeout(res, 100));
      const again = await O.convertOffice(bytes, { from: 'docx', to: 'pdf' });
      for (let k = 0; k < 100 && busy(); k++) await new Promise(res => setTimeout(res, 50)); // the engine settles just after
      return { cancelled, busyAfterCancel, idleAtEnd: !busy(), againBytes: again.length };
    }, await idOf(page, 'office.docx'));
    eq(r.cancelled, 'AbortError', JSON.stringify(r));
    ok(r.busyAfterCancel, `busy right after the cancel: ${JSON.stringify(r)}`);
    ok(r.idleAtEnd && r.againBytes > 1000, JSON.stringify(r));
  });

  await page.close();

  const phone = await openApp(browser, { width: 390, height: 844, dpr: 3, mobile: true });
  await upload(phone, [join(S, 'office.xlsx')]);
  await test('phone: the Office tools fit the screen', async () => {
    await phone.evaluate(id => window.filebox.select([id]), await idOf(phone, 'office.xlsx'));
    await phone.click('[data-op="office-to-pdf"]');
    await new Promise(r => setTimeout(r, 300));
    await shot(phone, 'v10-phone-office-form');
    eq(await overflowScan(phone), [], 'overflow');
  });
  await phone.close();
}
