// v4: OCR and personal-information redaction, end to end in Chrome (all personal data is made up).
import { join } from 'node:path';
import { openApp, upload, shot, overflowScan, S } from './lib.mjs';

const VALUES = ['홍길동', '900101-1234568', '010-1234-5678', 'hong.gildong@example.com', '꿈나무로 12-3', '1234-5678-9012-3456'];
const PLAIN = '평범한';
const squash = s => s.replace(/[\s\-]/g, '');

export default async function ({ browser, test, eq, ok }) {
  const page = await openApp(browser, { width: 1440, height: 900 });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await upload(page, ['pii-doc.png', 'pii-doc.txt', 'pii-text.pdf', 'pii-scan.pdf', 'pii-form.pdf', 'pii-picture.pdf', '홍길동_신청서.pdf'].map(f => join(S, f)));
  const id = name => page.evaluate(n => window.filebox.state.items.find(i => i.name === n).id, name);
  // text of a result item: PDFs through pdf.js, pictures through OCR, text as is
  const textOf = name => page.evaluate(async n => {
    const it = window.filebox.state.items.find(i => i.name === n);
    if (it.det.ext === 'pdf') { const J = await import('/js/lib/pdfjs.js'); return (await J.pdfText(new Uint8Array(await it.blob.arrayBuffer()))).join('\n'); }
    if (it.det.kind === 'image') {
      const I = await import('/js/lib/images.js'); const O = await import('/js/lib/ocr.js');
      return (await O.recognize(await I.decodeImage(it.blob, it.det.ext))).text;
    }
    return it.blob.text();
  }, name);

  await test('v4: text file is flagged with its personal-info count', async () => {
    await page.waitForFunction(() => window.filebox.state.items.every(i => !i.annotating));
    const flags = await page.evaluate(() => (window.filebox.state.items.find(i => i.name === 'pii-doc.txt').flags || []).map(f => f[1]));
    ok(flags.includes('개인정보 6건'), flags.join(','));
  });

  await test('v4 OCR: photo → TXT has the Korean text and numbers', async () => {
    const out = await page.evaluate(async id => (await window.filebox.runOp('ocr', [id], { output: 'txt', pages: '' })).map(i => i.name), await id('pii-doc.png'));
    eq(out, ['pii-doc.txt'.replace('.txt', '.txt')].map(() => 'pii-doc.txt'), 'named after the photo');
    const all = await page.evaluate(() => Promise.all(window.filebox.state.items.filter(i => i.name === 'pii-doc.txt').map(i => i.blob.text())));
    const ocrText = all.find(x => x.includes('개인정보 시험'));
    ok(ocrText && squash(ocrText).includes('01012345678') && ocrText.includes('홍길동') && ocrText.includes(PLAIN), ocrText);
  });

  await test('v4 OCR: scanned PDF → searchable PDF whose text can be found', async () => {
    const [name] = await page.evaluate(async id => (await window.filebox.runOp('ocr', [id], { output: 'pdf', pages: '' })).map(i => i.name), await id('pii-scan.pdf'));
    eq(name, 'pii-scan_OCR.pdf');
    const txt = await textOf(name);
    ok(squash(txt).includes('9001011234568') && txt.includes(PLAIN), txt.slice(0, 200));
  });

  for (const src of ['pii-text.pdf', 'pii-scan.pdf', 'pii-doc.png', 'pii-doc.txt']) {
    await test(`v4 redact: ${src} → none of the 6 values left, ordinary text kept`, async () => {
      const [name] = await page.evaluate(async id => (await window.filebox.runOp('redact', [id], { scope: 'all', pages: '' })).map(i => i.name), await id(src));
      ok(name.includes('_가림.'), name);
      const txt = await textOf(name);
      const left = VALUES.filter(v => squash(txt).includes(squash(v)));
      eq(left, [], `values still readable in ${name}`);
      ok(txt.includes(PLAIN), `ordinary sentence kept: ${txt.slice(0, 160)}`);
      if (name.endsWith('.png')) {
        const meta = await page.evaluate(async n => { const it = window.filebox.state.items.find(i => i.name === n); const M = await import('/js/core/imgmeta.js'); return M.metaInfo(new Uint8Array(await it.blob.arrayBuffer()), 'png').exif; }, name);
        eq(meta, null, 'no EXIF in the redacted picture');
      }
    });
  }

  const redact = async src => {
    const [name] = await page.evaluate(async id => (await window.filebox.runOp('redact', [id], { scope: 'all', pages: '' })).map(i => i.name), await id(src));
    return { name, txt: await textOf(name) };
  };
  await test('v4 redact: values that exist only in filled form fields are covered', async () => {
    const { name, txt } = await redact('pii-form.pdf');
    eq(VALUES.filter(v => squash(txt).includes(squash(v))), [], name);
    ok(txt.includes(PLAIN), txt.slice(0, 200));
    // and the picture itself: read the result again with OCR
    const seen = await page.evaluate(async n => {
      const it = [...window.filebox.state.items].reverse().find(i => i.name === n);
      const J = await import('/js/lib/pdfjs.js'); const O = await import('/js/lib/ocr.js');
      const doc = await J.openPdf(new Uint8Array(await it.blob.arrayBuffer()));
      const { canvas } = await J.renderPage(doc, 1, { scale: 3 }); J.closePdf(doc);
      return (await O.recognize(canvas)).text;
    }, name);
    ok(!squash(seen).includes('9001011234568') && !squash(seen).includes('01012345678'), seen.slice(0, 200));
  });
  await test('v4 redact: a picture pasted into a text PDF is read and covered', async () => {
    const { name, txt } = await redact('pii-picture.pdf');
    eq(VALUES.filter(v => squash(txt).includes(squash(v))), [], name);
    ok(txt.includes('첨부'), 'own text kept');
  });
  await test('v4 redact: every copy of a value is covered; file name and title carry no name', async () => {
    const { name, txt } = await redact('홍길동_신청서.pdf');
    ok(!name.includes('홍길동') && name.endsWith('_신청서_가림.pdf'), name);
    eq(['홍길동', '01012345678', '9001011234568'].filter(v => squash(txt).includes(v)), [], txt);
    ok(squash(txt).includes('신청합니다') && squash(txt).includes(PLAIN), txt);
    const title = await page.evaluate(async n => { const it = [...window.filebox.state.items].reverse().find(i => i.name === n); const { PDFDocument } = await import('/vendor/pdf-lib/pdf-lib.esm.min.js'); return (await PDFDocument.load(await it.blob.arrayBuffer())).getTitle() ?? null; }, name);
    eq(title, null, 'no title');
  });
  await test('v4 redact: a file with nothing to cover is refused, not saved as "redacted"', async () => {
    const err = await page.evaluate(async () => {
      const f = new File(['그냥 평범한 메모입니다. 내일 3시 회의.'], 'memo.txt', { type: 'text/plain' });
      await window.filebox.addFiles([f]);
      const it = window.filebox.state.items.find(i => i.name === 'memo.txt');
      try { await window.filebox.runOp('redact', [it.id], { scope: 'all', pages: '' }); return null; } catch (e) { return e.message; }
    });
    ok(err && err.includes('찾지 못해'), String(err));
  });

  await test('v4 redact "numbers only" leaves the name and address alone', async () => {
    const [name] = await page.evaluate(async id => (await window.filebox.runOp('redact', [id], { scope: 'numbers', pages: '' })).map(i => i.name), await id('pii-doc.txt'));
    const txt = await page.evaluate(n => [...window.filebox.state.items].reverse().find(i => i.name === n).blob.text(), name);
    ok(txt.includes('홍길동') && txt.includes('꿈나무로') && !txt.includes('1234568'), txt);
  });

  for (const [w, hgt, dpr, mobile, tag] of [[1440, 900, 1, false, 'desk'], [390, 844, 3, true, 'phone']]) {
    await test(`v4 review (${tag}): untick e-mail, draw a box over the plain line, save`, async () => {
      const p = tag === 'desk' ? page : await openApp(browser, { width: w, height: hgt, dpr, mobile });
      if (p !== page) await upload(p, [join(S, 'pii-text.pdf')]);
      const pid = await p.evaluate(() => window.filebox.state.items.find(i => i.name === 'pii-text.pdf').id);
      await p.evaluate(id => window.filebox.openView('redact', [id]), pid);
      await p.waitForSelector('#sheet[open] .piisvg rect.piibox.on', { timeout: 60000 });
      const found = await p.$$eval('.piilist li', els => els.map(e => e.textContent));
      eq(found.length, 6, found.join(' | '));
      ok(found.some(x => x.includes('hong.gildong@example.com')) && found.some(x => x.includes('900101-1234568')), 'values listed');
      ok(found.some(x => /이름\s*홍길동$/.test(x.trim())), `name alone: ${found[0]}`);
      // the name box starts at 홍, not one letter later: its left edge is right of '이름: ' and left of the middle of the name
      const nameBox = await p.evaluate(() => { const r = document.querySelector('.piisvg rect.piibox.on'); return [+r.getAttribute('x'), +r.getAttribute('width')]; });
      ok(nameBox[0] > 60 && nameBox[0] < 160 && nameBox[1] > 50, JSON.stringify(nameBox));
      await shot(p, `v4-${tag}-review`);
      eq(await overflowScan(p), [], 'overflow');
      // untick the e-mail
      await p.$$eval('.piilist li', els => { const li = els.find(e => e.textContent.includes('@')); const cb = li.querySelector('input'); cb.click(); });
      // drag a box over the last line (plain sentence): find its y in the PDF's text layer
      const svg = await p.$('.piisvg');
      await svg.scrollIntoView();
      const box = await svg.boundingBox();
      // page 595×842, last line baseline at y = 760 - 7·34 = 522 → 38% from the top
      const y = box.y + box.height * (1 - 522 / 842) - box.height * 0.012;
      await p.mouse.move(box.x + box.width * 0.08, y - box.height * 0.012);
      await p.mouse.down();
      await p.mouse.move(box.x + box.width * 0.9, y + box.height * 0.018, { steps: 6 });
      await p.mouse.up();
      ok(await p.$('.piibox.manual'), 'drawn box shown');
      eq(await p.$eval('.piihead .btn', b => b.getAttribute('aria-pressed')), 'false', 'touch drawing is off until asked for');
      await shot(p, `v4-${tag}-review-drawn`);
      const before = await p.evaluate(() => window.filebox.state.items.length);
      await p.$eval('.afoot .btn.primary', b => b.click());
      await p.waitForFunction(n => window.filebox.state.items.length > n, { timeout: 60000 }, before);
      const out = await p.evaluate(() => window.filebox.state.items.at(-1).name);
      const txt = await p.evaluate(async n => { const it = [...window.filebox.state.items].reverse().find(i => i.name === n); const J = await import('/js/lib/pdfjs.js'); return (await J.pdfText(new Uint8Array(await it.blob.arrayBuffer()))).join('\n'); }, out);
      ok(txt.includes('hong.gildong@example.com'), 'unticked e-mail kept');
      ok(!txt.includes(PLAIN), 'drawn box removed the plain sentence from the text layer');
      ok(!squash(txt).includes('01012345678'), 'phone still covered');
      if (p !== page) await p.close();
    });
  }

  await test('v4: no page errors', async () => { eq(errors, []); });
  await page.close();
}
