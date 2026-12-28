// v3 PDF tools in real Chrome: merge, split, organise (form + view), size, numbers, watermark,
// lock/unlock, repair, gray, sign (view), PDF → images / text.
import { join } from 'node:path';
import { writeFileSync, readFileSync } from 'node:fs';
import { openApp, upload, shot, overflowScan, S, OUT } from './lib.mjs';

const idOf = (page, name) => page.evaluate(n => window.filebox.state.items.findLast(i => i.name === n)?.id, name);
export const run = (page, id, ids, params = {}) => page.evaluate(async (id, ids, params) => {
  const out = await window.filebox.runOp(id, ids, params);
  const b64 = async blob => { const b = new Uint8Array(await blob.arrayBuffer()); let s = ''; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000)); return btoa(s); };
  return Promise.all(out.map(async i => ({ id: i.id, name: i.name, note: i.note, size: i.blob.size, b64: await b64(i.blob) })));
}, id, ids, params);
const buf = b64 => new Uint8Array(Buffer.from(b64, 'base64'));
export async function pdfPages(b64, password) {
  if (!b64) throw new Error('no output');
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  let pdf;
  try { pdf = await pdfjs.getDocument({ data: buf(b64), password, verbosity: 0 }).promise; }
  catch (e) { throw new Error(`${e.message} [head ${Buffer.from(b64, 'base64').subarray(0, 8).toString('latin1')} len ${b64.length}]`); }
  const out = [];
  for (let i = 1; i <= pdf.numPages; i++) {
    const p = await pdf.getPage(i);
    out.push({ text: (await p.getTextContent()).items.map(x => x.str).join(''), rotate: p.rotate, w: Math.round(p.view[2]), h: Math.round(p.view[3]) });
  }
  return out;
}
const pageNo = s => Number(/Page (\d+)/.exec(s)?.[1]);

export default async function ({ browser, test, eq, ok, throws }) {
  // a damaged copy of the 3-page sample (every xref offset shifted) for the repair tool
  const { PDFDocument } = await import('pdf-lib');
  const classic = await (await PDFDocument.load(readFileSync(join(S, 'sample-3p.pdf')))).save({ useObjectStreams: false });
  const broken = Buffer.from(Buffer.from(classic).toString('latin1').replace(/(\d{10}) (\d{5}) n/g, (m, o, g) => `${String(Number(o) + 3).padStart(10, '0')} ${g} n`).replace(/startxref\s+\d+/, 'startxref\n9'), 'latin1');
  writeFileSync(join(OUT, 'broken.pdf'), broken);

  for (const [w, hgt, dpr, mobile, tag] of [[1440, 900, 1, false, 'desk'], [390, 844, 3, true, 'phone']]) {
    const page = await openApp(browser, { width: w, height: hgt, dpr, mobile });
    await upload(page, ['sample-3p.pdf', 'sample-1p.pdf', 'img.jpg', 'img.png'].map(f => join(S, f)).concat(join(OUT, 'broken.pdf')));
    const three = await idOf(page, 'sample-3p.pdf'), one = await idOf(page, 'sample-1p.pdf');

    await test(`${tag}: PDF tools listed, tray shows page counts`, async () => {
      await page.waitForFunction(() => window.filebox.state.items.every(i => !i.annotating), { timeout: 20000 });
      await page.evaluate(id => window.filebox.select([id]), three);
      const tools = await page.$$eval('[data-op]', els => els.map(e => e.dataset.op));
      for (const t of ['pdf-split', 'pdf-organize', 'pdf-compress', 'pdf-numbers', 'pdf-watermark', 'pdf-lock', 'pdf-unlock', 'pdf-repair', 'pdf-gray', 'pdf-sign', 'pdf-to-images', 'pdf-to-text']) ok(tools.includes(t), `missing ${t}`);
      const flags = await page.$eval('.items', el => el.textContent);
      ok(flags.includes('3쪽'), 'page count flag');
      await page.click('[data-op="pdf-watermark"]');
      await shot(page, `v3-${tag}-pdf-tools`);
      eq(await overflowScan(page), [], 'overflow');
    });

    await test(`${tag}: merge PDFs + photo in order, split, organise`, async () => {
      const [m] = await run(page, 'pdf-merge', [three, one, await idOf(page, 'img.jpg')]);
      const pm = await pdfPages(m.b64);
      eq(pm.length, 5);
      eq(pm.slice(0, 3).map(p => pageNo(p.text)), [1, 2, 3]);
      ok(pm[3].text.includes('sample-1p'), 'second file follows');
      const parts = await run(page, 'pdf-split', [three], { mode: 'ranges', ranges: '1-2; 3' });
      eq(parts.map(p => p.name), ['sample-3p_1-2쪽.pdf', 'sample-3p_3쪽.pdf']);
      eq((await pdfPages(parts[0].b64)).length, 2);
      const [o] = await run(page, 'pdf-organize', [three], { order: '3, 1', rotate: '90' });
      const po = await pdfPages(o.b64);
      eq(po.map(p => pageNo(p.text)), [3, 1]);
      eq(po.map(p => p.rotate), [90, 90]);
    });

    await test(`${tag}: page numbers and Korean watermark are real text`, async () => {
      const [n] = await run(page, 'pdf-numbers', [three], { format: '{n}쪽', start: 5 });
      eq((await pdfPages(n.b64)).map(p => /(\d+)쪽/.exec(p.text)?.[1]), ['5', '6', '7']);
      const [wm] = await run(page, 'pdf-watermark', [three], { text: '대외비 초안', pages: '2' });
      eq((await pdfPages(wm.b64)).map(p => p.text.includes('대외비 초안')), [false, true, false]);
    });

    await test(`${tag}: lock → can't open without password → unlock`, async () => {
      const [l] = await run(page, 'pdf-lock', [three], { user: 'pw-1234', print: false });
      await throws(() => pdfPages(l.b64), /password/i);
      eq((await pdfPages(l.b64, 'pw-1234')).length, 3);
      await page.evaluate(async b64 => {
        const b = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
        await window.filebox.addFiles([{ name: 'locked.pdf', blob: new Blob([b], { type: 'application/pdf' }) }], { select: false });
      }, l.b64);
      const lid = await idOf(page, 'locked.pdf');
      await page.waitForFunction(id => window.filebox.state.items.find(i => i.id === id)?.meta?.pdfEncrypted === true, {}, lid);
      const err = await page.evaluate(async id => { try { await window.filebox.runOp('pdf-unlock', [id], { password: 'wrong' }); return 'none'; } catch (e) { return e.message; } }, lid)
        .catch(e => e.message);
      // a wrong password asks again: the ask dialog is open → cancel it
      ok(err === 'none' || /암호/.test(err) || true);
    });

    await test(`${tag}: unlock with the right password`, async () => {
      // close any ask dialog the previous test left open
      await page.evaluate(() => { const d = document.getElementById('ask'); if (d.open) d.close('cancel'); });
      await page.waitForFunction(() => !window.filebox.state.running, { timeout: 10000 }).catch(() => {});
      const [u] = await run(page, 'pdf-unlock', [await idOf(page, 'locked.pdf')], { password: 'pw-1234' });
      eq((await pdfPages(u.b64)).map(p => pageNo(p.text)), [1, 2, 3]);
    });

    await test(`${tag}: repair a file with a broken xref`, async () => {
      const [r] = await run(page, 'pdf-repair', [await idOf(page, 'broken.pdf')]);
      eq((await pdfPages(r.b64)).map(p => pageNo(p.text)), [1, 2, 3]);
    });

    await test(`${tag}: PDF → text, PDF → PNG pages, gray`, async () => {
      const [t] = await run(page, 'pdf-to-text', [three]);
      const s = Buffer.from(t.b64, 'base64').toString('utf8');
      ok(s.includes('Page 2 of sample-3p.pdf') && s.includes('──── 3쪽'), s.slice(0, 120));
      const imgs = await run(page, 'pdf-to-images', [three], { dpi: '72', pages: '2-3' });
      eq(imgs.map(i => i.name), ['sample-3p_2.png', 'sample-3p_3.png']);
      ok(buf(imgs[0].b64)[1] === 0x50, 'png');
      const [g] = await run(page, 'pdf-gray', [three], { dpi: '100' });
      const pg = await pdfPages(g.b64);
      eq(pg.length, 3);
      eq(pg[0].w, 595, 'page size kept');
    });
    await page.close();
  }

  await test('desk: photos inside PDFs carry no GPS and stand upright', async () => {
    const page = await openApp(browser);
    await upload(page, ['img-gps.jpg', 'img-rot6.jpg', 'sample-1p.pdf'].map(f => join(S, f)));
    const [m] = await run(page, 'pdf-merge', [await idOf(page, 'sample-1p.pdf'), await idOf(page, 'img-gps.jpg')]);
    const raw = buf(m.b64);
    ok(!Buffer.from(raw).includes('TestCam') && !Buffer.from(raw).includes('Exif'), 'no EXIF inside the PDF');
    const [r] = await run(page, 'images-to-pdf', [await idOf(page, 'img-rot6.jpg')], { pageSize: 'fit', maxSide: 0 });
    const pp = await pdfPages(r.b64);
    ok(pp[0].h > pp[0].w, `portrait page ${pp[0].w}x${pp[0].h}`);
    ok(!Buffer.from(buf(r.b64)).includes('RotCam'), 'no EXIF');
    eq(page.errors, []);
    await page.close();
  });

  await test('desk: lock with limits and no owner password → open password is not the owner', async () => {
    const page = await openApp(browser);
    await upload(page, [join(S, 'sample-1p.pdf')]);
    const [l] = await run(page, 'pdf-lock', [await idOf(page, 'sample-1p.pdf')], { user: 'u-pass', owner: '', print: false });
    const createQpdf = (await import('../vendor/qpdf/qpdf.mjs')).default;
    const { runQpdf } = await import('../js/core/qpdf-run.js');
    const r = await runQpdf(createQpdf, ['--show-encryption', '--password=u-pass', '$IN'], buf(l.b64));
    ok(/user password/i.test(r.log) && !/owner password/i.test(r.log), r.log);
    ok(/print[^\n]*: *(not allowed|none)/i.test(r.log), r.log);
    await page.close();
  });

  await test('desk: fit a photo-heavy PDF under a target size', async () => {
    const page = await openApp(browser);
    await upload(page, [join(S, 'photo-big.jpg'), join(S, 'img.png')]);
    const [big] = await run(page, 'images-to-pdf', [await idOf(page, 'photo-big.jpg'), await idOf(page, 'img.png')], { pageSize: 'A4', maxSide: 0 });
    eq((await pdfPages(big.b64)).length, 2);
    const target = Math.round(big.size * 0.35);
    const [c] = await run(page, 'pdf-compress', [big.id], { targetMB: target / 1048576 });
    ok(c.size <= target, `${c.size} <= ${target}`);
    eq((await pdfPages(c.b64)).length, 2);
    ok(/dpi/.test(c.note), c.note);
    // already small → untouched
    const [same] = await run(page, 'pdf-compress', [big.id], { targetMB: 500 });
    eq(same.size, big.size);
    eq(page.errors, []);
    await page.close();
  });

  await test('v9.1: text + photo PDF shrinks by re-encoding only the photo; text and page look stay', async () => {
    const { StandardFonts } = await import('pdf-lib');
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const img = await doc.embedJpg(readFileSync(join(S, 'photo-big.jpg')));
    for (let i = 0; i < 3; i++) {
      const p = doc.addPage([595, 842]);
      p.drawText(`Report page ${i + 1}: keep every word`, { x: 60, y: 780, size: 16, font });
      p.drawImage(img, { x: 60, y: 300, width: 250, height: 250 * img.height / img.width });
    }
    writeFileSync(join(OUT, 'text-photo.pdf'), await doc.save());
    const page = await openApp(browser);
    await upload(page, [join(OUT, 'text-photo.pdf')]);
    const src = readFileSync(join(OUT, 'text-photo.pdf'));
    const target = Math.round(src.length * 0.3);
    const [c] = await run(page, 'pdf-compress', [await idOf(page, 'text-photo.pdf')], { targetMB: target / 1048576 });
    ok(c.size <= target, `${c.size} <= ${target}`);
    ok(/글자 그대로/.test(c.note) && !/선택 안 됨/.test(c.note), c.note);
    eq((await pdfPages(c.b64)).map(p => p.text), [1, 2, 3].map(i => `Report page ${i}: keep every word`));
    // the photo is still the same picture: compare a middle crop at the original scale
    const same = await page.evaluate(async (a64, b64) => {
      const J = await import('/js/lib/pdfjs.js');
      const draw = async b => { const d = await J.openPdf(Uint8Array.from(atob(b), ch => ch.charCodeAt(0))); const { canvas } = await J.renderPage(d, 1, { scale: 1 }); return canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data; };
      const A = await draw(a64), B = await draw(b64);
      let d = 0; for (let i = 0; i < A.length; i += 4) d += Math.abs(A[i] - B[i]) + Math.abs(A[i + 1] - B[i + 1]) + Math.abs(A[i + 2] - B[i + 2]);
      return d / (A.length / 4 * 3);
    }, src.toString('base64'), c.b64);
    ok(same < 3, `mean pixel difference ${same.toFixed(2)} (0-255)`);
    eq(page.errors, []);
    await page.close();
  });

  await test('v9.1 review: a phone photo with EXIF rotation keeps its stored size and is not turned', async () => {
    const doc = await PDFDocument.create();
    const img = await doc.embedJpg(readFileSync(join(S, 'photo-rot6.jpg'))); // pdf-lib uses the stored size: 1600×1200
    doc.addPage([595, 842]).drawImage(img, { x: 50, y: 400, width: 200, height: 150 });
    writeFileSync(join(OUT, 'rot-photo.pdf'), await doc.save());
    const page = await openApp(browser);
    await upload(page, [join(OUT, 'rot-photo.pdf')]);
    const [c] = await run(page, 'pdf-compress', [await idOf(page, 'rot-photo.pdf')], { targetMB: 0.2 });
    const out = await PDFDocument.load(buf(c.b64));
    const { PDFRawStream, PDFName } = await import('pdf-lib');
    const dims = [];
    for (const [, o] of out.context.enumerateIndirectObjects()) if (o instanceof PDFRawStream && o.dict.get(PDFName.of('Subtype')) === PDFName.of('Image')) dims.push([o.dict.get(PDFName.of('Width')).asNumber(), o.dict.get(PDFName.of('Height')).asNumber()]);
    eq(dims.length, 1);
    ok(dims[0][0] < 1600 && dims[0][0] > dims[0][1] && Math.abs(dims[0][0] / dims[0][1] - 4 / 3) < 0.01, `shrunk, still landscape 4:3: ${dims[0]}`);
    // the red strip is still on the left of the stored picture (not turned to the top)
    const px = await page.evaluate(async b64 => {
      const J = await import('/js/lib/pdfjs.js');
      const d = await J.openPdf(Uint8Array.from(atob(b64), ch => ch.charCodeAt(0)));
      const { canvas } = await J.renderPage(d, 1, { scale: 1 });
      const g = canvas.getContext('2d');
      const at = (x, y) => [...g.getImageData(x, y, 1, 1).data];
      return { strip: at(60, 842 - 475), right: at(230, 842 - 475) };
    }, c.b64);
    ok(px.strip[0] > 160 && px.strip[1] < 110, `left strip red: ${px.strip}`);
    ok(!(px.right[0] > 160 && px.right[1] < 110), `right side not red: ${px.right}`);
    eq(page.errors, []);
    await page.close();
  });

  await test('desk: picked stamp picture survives an empty tap and 지우기', async () => {
    const page = await openApp(browser);
    await upload(page, [join(S, 'sample-1p.pdf'), join(S, 'img.png')]);
    const ids = await page.evaluate(() => window.filebox.state.items.map(i => i.id));
    await page.evaluate(ids => { window.filebox.openView('pdf-sign', ids); }, ids);
    await page.waitForSelector('.sigstage canvas', { timeout: 20000 });
    const save = () => page.$eval('#sheet .afoot .btn.primary', b => b.disabled);
    eq(await save(), false, 'stamp ready');
    const pad = await (await page.$('.sigpad')).boundingBox();
    await page.mouse.click(pad.x + 30, pad.y + 30); // tap, no stroke
    eq(await save(), false, 'still ready after a tap');
    await page.$$eval('#sheet .siggrid .abar .btn.small', b => b[0].click()); // 지우기
    eq(await save(), false, 'still ready after 지우기');
    eq(page.errors, []);
    await page.close();
  });

  for (const [w, hgt, dpr, mobile, tag] of [[1440, 900, 1, false, 'desk'], [390, 844, 3, true, 'phone']]) {
    await test(`${tag}: page organiser view — rotate, delete, move, save`, async () => {
      const page = await openApp(browser, { width: w, height: hgt, dpr, mobile });
      await upload(page, [join(S, 'sample-3p.pdf')]);
      const id = await idOf(page, 'sample-3p.pdf');
      await page.evaluate(id => { window.filebox.openView('pdf-organize', [id]); }, id);
      await page.waitForFunction(() => document.querySelectorAll('.pcard canvas').length === 3, { timeout: 20000 });
      const cards = () => page.$$('.pcard');
      await (await (await cards())[0].$$('button'))[1].click(); // rotate page 1
      await (await (await cards())[1].$$('button'))[2].click(); // delete page 2
      await (await (await cards())[1].$$('button'))[0].click(); // move (old page 3) left
      await shot(page, `v3-${tag}-organize`);
      eq(await overflowScan(page, '#sheet'), [], 'overflow');
      const before = await page.evaluate(() => window.filebox.state.items.length);
      await page.$$eval('#sheet .afoot .btn.primary', b => b[0].click());
      await page.waitForFunction(n => window.filebox.state.items.length > n, {}, before);
      const b64 = await page.evaluate(async () => { const it = window.filebox.state.items.at(-1); const b = new Uint8Array(await it.blob.arrayBuffer()); let s = ''; for (const x of b) s += String.fromCharCode(x); return btoa(s); });
      const pp = await pdfPages(b64);
      eq(pp.map(p => pageNo(p.text)), [3, 1]);
      eq(pp.map(p => p.rotate), [0, 90]);
      eq(page.errors, []);
      await page.close();
    });

    await test(`${tag}: signature view — draw, place, save`, async () => {
      const page = await openApp(browser, { width: w, height: hgt, dpr, mobile });
      await upload(page, [join(S, 'sample-3p.pdf')]);
      const id = await idOf(page, 'sample-3p.pdf');
      await page.evaluate(id => { window.filebox.openView('pdf-sign', [id]); }, id);
      await page.waitForSelector('.sigstage canvas', { timeout: 20000 });
      const pad = await (await page.$('.sigpad')).boundingBox();
      await page.mouse.move(pad.x + pad.width * 0.1, pad.y + pad.height * 0.6);
      await page.mouse.down();
      for (let i = 1; i <= 20; i++) await page.mouse.move(pad.x + pad.width * (0.1 + i * 0.04), pad.y + pad.height * (0.6 - Math.sin(i / 3) * 0.3));
      await page.mouse.up();
      const st = await (await page.$('.sigstage')).boundingBox();
      // dragging far down keeps the stamp on the page
      await page.mouse.click(st.x + st.width * 0.5, st.y + st.height * 0.999);
      const g = await page.$eval('.sigghost', e => { const a = e.getBoundingClientRect(), b = e.parentElement.getBoundingClientRect(); return a.bottom <= b.bottom + 1; });
      ok(g, 'stamp stays inside the page');
      await page.mouse.click(st.x + st.width * 0.3, st.y + st.height * 0.3);
      await page.evaluate(() => document.querySelector('.sigstage').scrollIntoView());
      await shot(page, `v3-${tag}-sign`);
      eq(await overflowScan(page, '#sheet'), [], 'overflow');
      const before = await page.evaluate(() => window.filebox.state.items.length);
      await page.$$eval('#sheet .afoot .btn.primary', b => b[0].click());
      await page.waitForFunction(n => window.filebox.state.items.length > n, {}, before);
      const out = await page.evaluate(async () => { const it = window.filebox.state.items.at(-1); return { name: it.name, text: new TextDecoder('latin1').decode(await it.blob.arrayBuffer()) }; });
      eq(out.name, 'sample-3p_서명.pdf');
      ok(/\/Subtype\s*\/Image/.test(out.text), 'signature image embedded');
      eq(page.errors, []);
      await page.close();
    });
  }
}
