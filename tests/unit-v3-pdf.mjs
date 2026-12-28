// v3: PDF page operations (pdfops.js) and qpdf (lock / unlock / repair).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export default async function ({ test, eq, ok, throws, S, root }) {
  const P = await import('../js/core/pdfops.js');
  const Q = await import('../js/core/qpdf-run.js');
  const createQpdf = (await import('../vendor/qpdf/qpdf.mjs')).default;
  const { PDFDocument } = await import('../vendor/pdf-lib/pdf-lib.esm.min.js');
  const fontkit = (await import('../vendor/pdf-lib/fontkit.mjs')).default;
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const f = n => new Uint8Array(readFileSync(join(S, n)));
  const three = f('sample-3p.pdf'), one = f('sample-1p.pdf');
  const texts = async b => {
    const d = await pdfjs.getDocument({ data: b.slice(), verbosity: 0 }).promise;
    const out = [];
    for (let i = 1; i <= d.numPages; i++) out.push((await (await d.getPage(i)).getTextContent()).items.map(x => x.str).join(''));
    return out;
  };
  const pageOf = s => Number(/Page (\d)/.exec(s)?.[1]);

  await test('parsePages: ranges, open ends, 끝, reverse, errors', async () => {
    eq(P.parsePages('1-3, 5', 9), [0, 1, 2, 4]);
    eq(P.parsePages('8-', 9), [7, 8]);
    eq(P.parsePages('-2', 9), [0, 1]);
    eq(P.parsePages('3-끝', 4), [2, 3]);
    eq(P.parsePages('3-1', 4), [2, 1, 0]);
    eq(P.parsePages('2~3', 4), [1, 2]);
    await throws(() => P.parsePages('0', 3), /3쪽까지/);
    await throws(() => P.parsePages('a', 3), /읽을 수 없어요/);
    await throws(() => P.parsePages('', 3), /적어 주세요/);
  });
  await test('parsePages: spaces around a dash keep the range; a bare dash is an error', async () => {
    eq(P.parsePages('1 - 3', 9), [0, 1, 2]);
    eq(P.parsePages('2 ~ 4, 9', 9), [1, 2, 3, 8]);
    eq(P.parsePages('7 -', 9), [6, 7, 8]);
    await throws(() => P.parsePages('-', 9), /쪽 번호를 적어/);
    eq(P.splitGroups(9, { mode: 'ranges', ranges: '1 - 2; 3 - 4' }), [[0, 1], [2, 3]]);
  });
  await test('stamp / page numbers land inside a CropBox that does not start at 0,0', async () => {
    const d = await PDFDocument.create();
    const pg = d.addPage([600, 800]);
    pg.setCropBox(100, 200, 300, 400); // visible area x 100-400, y 200-600
    const src = await d.save();
    const png = f('img.png');
    const out = await P.stamp(src, png, { pages: [0], box: { x: 0, y: 0, w: 0.5 } });
    // the image is placed by "1 0 0 1 x y cm" then scaled by "w 0 0 h 0 0 cm"
    const { inflateSync } = await import('node:zlib');
    const doc = await PDFDocument.load(out);
    const c = doc.getPage(0).node.Contents();
    const st = (c.asArray ? c.asArray() : [c]).map(r => { let b = doc.context.lookup(r).contents; try { b = inflateSync(b); } catch { /* raw */ } return Buffer.from(b).toString('latin1'); }).join('\n');
    const t = /1 0 0 1 ([\d.]+) ([\d.]+) cm/.exec(st), sc = /([\d.]+) 0 0 ([\d.]+) 0 0 cm/.exec(st.replace(/1 0 0 1 0 0 cm/g, ''));
    ok(t && sc, st);
    const [x, y] = t.slice(1).map(Number), [w, h] = sc.slice(1).map(Number);
    eq(Math.round(w), 150); eq(Math.round(x), 100);
    eq(Math.round(y + h), 600, 'top edge at the crop top');
  });
  await test('splitGroups: each / every n / ranges', async () => {
    eq(P.splitGroups(5, { mode: 'each' }).length, 5);
    eq(P.splitGroups(5, { mode: 'every', every: 2 }), [[0, 1], [2, 3], [4]]);
    eq(P.splitGroups(9, { mode: 'ranges', ranges: '1-3; 4-6, 7-끝' }), [[0, 1, 2], [3, 4, 5], [6, 7, 8]]);
  });
  await test('merge PDFs + image, split, organize (reorder/delete/rotate)', async () => {
    const png = f('img.png');
    const m = await P.merge([{ pdf: three }, { image: png, type: 'png' }, { pdf: one }]);
    const d = await PDFDocument.load(m);
    eq(d.getPageCount(), 5);
    const t = await texts(m);
    eq([pageOf(t[0]), pageOf(t[2]), t[3], pageOf(t[4])], [1, 3, '', 1]);
    const parts = await P.split(three, P.splitGroups(3, { mode: 'each' }));
    eq(parts.length, 3);
    eq(pageOf((await texts(parts[2].bytes))[0]), 3);
    const o = await P.organize(three, [{ from: 2, rotate: 90 }, { from: 0 }]);
    const od = await PDFDocument.load(o);
    eq(od.getPageCount(), 2);
    eq(od.getPage(0).getRotation().angle, 90);
    eq((await texts(o)).map(pageOf), [3, 1]);
    await throws(() => P.organize(three, []), /한 쪽은/);
  });
  await test('page numbers and Korean watermark (Pretendard) are real text', async () => {
    const fontBytes = new Uint8Array(readFileSync(join(root, 'vendor/fonts/Pretendard-Regular.ttf')));
    const n = await P.pageNumbers(three, { format: '{n} / {total}', fontBytes, fontkit });
    const t = await texts(n);
    ok(t[0].includes('1 / 3') && t[2].includes('3 / 3'), t.join('|'));
    const sk = await texts(await P.pageNumbers(three, { format: '{n}쪽', skipFirst: true, fontBytes, fontkit }));
    ok(!sk[0].includes('쪽') && sk[1].includes('1쪽') && sk[2].includes('2쪽'), sk.join('|'));
    const w = await texts(await P.watermark(three, { text: '대외비 사본', fontBytes, fontkit, tile: true }));
    ok(w.every(s => s.includes('대외비사본') || s.includes('대외비 사본')), w[0].slice(0, 80));
    await throws(() => P.watermark(three, { text: ' ' }), /글자를/);
    // rotated page: numbers still land inside the page box
    const r = await P.pageNumbers(await P.organize(one, [{ from: 0, rotate: 90 }]), { fontBytes, fontkit });
    ok((await texts(r))[0].includes('1 / 1'));
  });
  await test('images → PDF (A4 picks orientation) and signature stamp', async () => {
    const pdf = await P.imagesToPdf([{ image: f('img.jpg'), type: 'jpg' }, { image: f('img.png'), type: 'png' }], { pageSize: 'A4', margin: 20 });
    const d = await PDFDocument.load(pdf);
    eq(d.getPageCount(), 2);
    ok(d.getPage(0).getWidth() > d.getPage(0).getHeight(), 'landscape image → landscape page');
    const st = await P.stamp(three, f('img.png'), { pages: [0, 2], box: { x: 0.5, y: 0.7, w: 0.3 } });
    eq((await PDFDocument.load(st)).getPageCount(), 3);
    ok(st.length > three.length + 500, 'image embedded');
  });
  await test('qpdf: lock → info → wrong / right password → unlock; repair a broken file', async () => {
    const locked = await Q.lockPdf(createQpdf, three, { user: '비번1234', print: false });
    const inf = await Q.encryptionInfo(createQpdf, locked);
    ok(inf.encrypted && inf.needsPassword, JSON.stringify(inf).slice(0, 120));
    await throws(() => P.load(locked), /암호가 걸린 PDF/);
    await throws(() => Q.unlockPdf(createQpdf, locked, 'nope'), /암호가 틀렸어요/);
    const open = await Q.unlockPdf(createQpdf, locked, '비번1234');
    eq((await texts(open)).map(pageOf), [1, 2, 3]);
    eq((await Q.encryptionInfo(createQpdf, open)).encrypted, false);
    // owner-only lock: opens without a password, but is encrypted
    const perm = await Q.lockPdf(createQpdf, three, { owner: 'owner', copy: false });
    eq((await Q.encryptionInfo(createQpdf, perm)).needsPassword, false);
    // damage: wrong xref offset + garbage over the xref table (a typical half-downloaded / badly edited file)
    // classic xref table with every offset shifted: readers that trust the table find garbage
    const classic = await (await PDFDocument.load(three)).save({ useObjectStreams: false });
    // (Buffer 'latin1' keeps bytes exact; TextDecoder('latin1') is really windows-1252 and mangles them)
    const s = Buffer.from(classic).toString('latin1');
    const B = v => new Uint8Array(Buffer.from(v, 'latin1'));
    for (const [what, bad] of [
      ['shifted offsets', s.replace(/(\d{10}) (\d{5}) n/g, (m, off, gen) => `${String(Number(off) + 3).padStart(10, '0')} ${gen} n`)],
      ['xref + trailer cut off', s.slice(0, s.lastIndexOf('xref'))],
      ['wrong startxref', s.replace(/startxref\s+\d+/, 'startxref\n5')],
    ]) {
      const fixed = await P.repair(B(bad));
      eq((await texts(fixed.bytes)).map(pageOf), [1, 2, 3], what);
      eq((await Q.encryptionInfo(createQpdf, fixed.bytes)).encrypted, false, `${what}: qpdf reads the repaired file`);
    }
    await throws(() => P.repair(B('%PDF-1.7\nnothing here\n')), /고칠 수 없|찾지 못했/);
  });
}
