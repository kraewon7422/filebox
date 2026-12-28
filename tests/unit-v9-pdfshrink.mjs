// v9.1: photos-only PDF size reduction (js/core/pdfshrink.js) with a fake codec (Node has no image codecs).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';

export default async function ({ test, eq, ok, S }) {
  const X = await import('../js/core/pdfshrink.js');
  const L = await import('../vendor/pdf-lib/pdf-lib.esm.min.js');
  const { PDFDocument, StandardFonts, PDFName, PDFRawStream, PDFNumber, PDFBool } = L;
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const jpg = new Uint8Array(readFileSync(join(S, 'photo-big.jpg')));
  const enc = s => new TextEncoder().encode(s);
  const texts = async b => {
    const d = await pdfjs.getDocument({ data: b.slice(), verbosity: 0 }).promise;
    const out = [];
    for (let i = 1; i <= d.numPages; i++) out.push((await (await d.getPage(i)).getTextContent()).items.map(x => x.str).join(''));
    return out;
  };
  // fake codec: size grows with pixels and quality; remembers what it was asked
  const calls = [];
  const codec = {
    async encode(src, w, h, nw, nh, q, gray) {
      calls.push({ kind: src.jpeg ? 'jpeg' : `raw${src.channels}`, w, h, nw, nh, q, gray, rawLen: src.raw?.length });
      return new Uint8Array(Math.max(200, Math.round(nw * nh * q * 0.25))).fill(7);
    },
  };

  await test('walkContent: operators, numbers, names; strings, comments and inline images skipped', async () => {
    const ops = [];
    X.walkContent(enc('q 1 0 0 1 5 6 cm % a comment with Do\n(a (nested) \\) Do) Tj /Im#31 Do BI /W 2 /H 1 ID \x00EI\x01 EI Q <414243> Tj [1 (x) 2] TJ /F1 12 Tf -3.5 .5 Td'), (op, a) => ops.push([op, a.map(x => x?.name ?? x)]));
    eq(ops, [['q', []], ['cm', [1, 0, 0, 1, 5, 6]], ['Tj', [null]], ['Do', ['Im1']], ['BI', []], ['Q', []], ['Tj', [null]], ['TJ', [1, null, 2]], ['Tf', ['F1', 12]], ['Td', [-3.5, 0.5]]]);
  });

  await test('placements: drawn size of each image, through q/Q, cm and form XObjects', async () => {
    const doc = await PDFDocument.create();
    const img = await doc.embedJpg(jpg);
    const p = doc.addPage([600, 800]);
    p.drawImage(img, { x: 10, y: 10, width: 300, height: 200 });
    p.drawImage(img, { x: 10, y: 300, width: 100, height: 400 });
    // the same picture inside another page, embedded at half size → a form XObject
    const inner = await PDFDocument.create();
    const ip = inner.addPage([400, 400]);
    ip.drawImage(await inner.embedJpg(jpg), { x: 0, y: 0, width: 400, height: 400 });
    const [form] = await doc.embedPdf(await inner.save());
    const p2 = doc.addPage([600, 800]);
    p2.drawPage(form, { x: 0, y: 0, xScale: 0.5, yScale: 0.5 });
    const loaded = await PDFDocument.load(await doc.save());
    const sizes = [...X.placements(loaded).values()].map(s => [Math.round(s.w), Math.round(s.h)]).sort((a, b) => a[0] - b[0]);
    eq(sizes, [[200, 200], [300, 400]]);
  });

  await test('unpredict: PNG row filters 0-4 round trip', async () => {
    const w = 5, h = 5, bpp = 3, stride = w * bpp;
    const img = Uint8Array.from({ length: stride * h }, (_, i) => (i * 37 + (i >> 3) * 11) & 0xFF);
    const filtered = [];
    for (let y = 0; y < h; y++) {
      const type = y; // one of each
      filtered.push(type);
      for (let x = 0; x < stride; x++) {
        const v = img[y * stride + x];
        const a = x >= bpp ? img[y * stride + x - bpp] : 0, b = y ? img[(y - 1) * stride + x] : 0, c = x >= bpp && y ? img[(y - 1) * stride + x - bpp] : 0;
        const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
        const pred = [0, a, b, (a + b) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? b : c][type];
        filtered.push((v - pred) & 0xFF);
      }
    }
    eq([...X.unpredict(Uint8Array.from(filtered), w, h, bpp)], [...img]);
  });

  // a page with text and a 2400×1800 photo shown 3 inches wide, plus things that must be left alone
  async function sample() {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const img = await doc.embedJpg(jpg);
    const p = doc.addPage([612, 792]);
    p.drawText('Keep this text exactly', { x: 72, y: 720, size: 14, font });
    p.drawImage(img, { x: 72, y: 300, width: 216, height: 162 });
    const ctx = doc.context;
    // a 1-bit mask and an image with a Decode array: never touched
    const mask = ctx.register(PDFRawStream.of(ctx.obj({ Type: 'XObject', Subtype: 'Image', Width: 400, Height: 400, ImageMask: true, BitsPerComponent: 1, Filter: 'FlateDecode' }), deflateSync(Buffer.alloc(20000, 0x55)).length > 0 ? new Uint8Array(30000).fill(1) : null));
    const inverted = ctx.register(PDFRawStream.of(ctx.obj({ Type: 'XObject', Subtype: 'Image', Width: 300, Height: 300, ColorSpace: 'DeviceGray', BitsPerComponent: 8, Decode: [1, 0], Filter: 'DCTDecode' }), jpg));
    // a raw RGB picture with PNG predictors (FlateDecode + DecodeParms), shown full page width
    const w = 600, h = 400, row = new Uint8Array(1 + w * 3);
    const rows = [];
    for (let y = 0; y < h; y++) { row[0] = 2; for (let x = 0; x < w * 3; x++) row[1 + x] = y ? 0 : (x * 7) & 0xFF; rows.push(Buffer.from(row)); }
    const raw = ctx.register(PDFRawStream.of(ctx.obj({ Type: 'XObject', Subtype: 'Image', Width: w, Height: h, ColorSpace: 'DeviceRGB', BitsPerComponent: 8, Filter: 'FlateDecode', DecodeParms: { Predictor: 15, Colors: 3, Columns: w } }), new Uint8Array(deflateSync(Buffer.concat(rows), { level: 0 }))));
    const res = p.node.Resources();
    const xo = ctx.lookup(res.get(PDFName.of('XObject')));
    xo.set(PDFName.of('M1'), mask); xo.set(PDFName.of('I1'), inverted); xo.set(PDFName.of('R1'), raw);
    p.pushOperators(L.pushGraphicsState(), L.concatTransformationMatrix(612, 0, 0, 408, 0, 0), L.drawObject('R1'), L.popGraphicsState());
    return { bytes: await doc.save(), maskRef: mask, invRef: inverted, rawRef: raw };
  }

  await test('shrinkPdf: photos re-encoded to the shown size, text and masks untouched, target met', async () => {
    const { bytes, maskRef, invRef } = await sample();
    calls.length = 0;
    const r = await X.shrinkPdf(bytes, { target: bytes.length * 0.5, codec });
    ok(r && r.bytes.length <= bytes.length * 0.5, `${r?.bytes.length} <= ${bytes.length * 0.5}`);
    eq(r.dpi, X.LEVELS[0][0], 'the best level fits');
    eq(await texts(r.bytes), ['Keep this text exactly']);
    const doc = await PDFDocument.load(r.bytes);
    const imgs = [];
    for (const [ref, o] of doc.context.enumerateIndirectObjects()) {
      if (o instanceof PDFRawStream && o.dict.get(PDFName.of('Subtype')) === PDFName.of('Image')) imgs.push({ tag: ref.tag, w: o.dict.get(PDFName.of('Width')).asNumber(), f: o.dict.get(PDFName.of('Filter')).decodeText(), mask: o.dict.get(PDFName.of('ImageMask')) === PDFBool.True, dec: !!o.dict.get(PDFName.of('Decode')) });
    }
    // the photo: 3 in wide at 220 dpi → 660 px; the full-width raw picture: 8.5 in → 1870 px, more than it has → same size
    const jpegCall = calls.find(c => c.kind === 'jpeg');
    eq([jpegCall.nw, jpegCall.nh], [660, 495]);
    const rawCall = calls.find(c => c.kind === 'raw3');
    eq([rawCall.nw, rawCall.rawLen], [600, 600 * 400 * 3], 'never upscaled; predictors undone');
    ok(imgs.find(i => i.mask)?.f === 'FlateDecode', 'mask kept');
    ok(imgs.find(i => i.dec)?.f === 'DCTDecode' && imgs.find(i => i.dec).w === 300, 'Decode image kept');
    ok(imgs.some(i => i.w === 660 && i.f === 'DCTDecode'), 'photo replaced');
    ok(!calls.some(c => c.w === 300 || c.w === 400), 'skipped images were never decoded');
    void maskRef; void invRef;
  });

  await test('shrinkPdf: a tighter target walks down the levels; an impossible one returns the smallest', async () => {
    const { bytes } = await sample();
    const big = await X.shrinkPdf(bytes, { target: bytes.length, codec });
    const tiny = await X.shrinkPdf(bytes, { target: 10, codec });
    const goal = Math.round((big.bytes.length + tiny.bytes.length) / 2);
    const mid = await X.shrinkPdf(bytes, { target: goal, codec });
    ok(mid.bytes.length <= goal && mid.dpi < big.dpi && mid.dpi > tiny.dpi, `${mid.dpi} dpi, ${mid.bytes.length} <= ${goal}`);
    eq([tiny.dpi, tiny.quality], X.LEVELS.at(-1));
    ok(tiny.bytes.length > 10);
    eq(await texts(tiny.bytes), ['Keep this text exactly']);
  });

  await test('shrinkPdf: nothing to re-encode → null; gray is passed to the codec', async () => {
    const doc = await PDFDocument.create();
    doc.addPage().drawText('only text', { size: 20 });
    eq(await X.shrinkPdf(await doc.save(), { target: 1, codec }), null);
    const { bytes } = await sample();
    calls.length = 0;
    await X.shrinkPdf(bytes, { target: bytes.length, gray: true, codec });
    ok(calls.length && calls.every(c => c.gray), 'gray');
  });

  await test('shrinkPdf: an undecodable photo is kept as it is', async () => {
    const { bytes } = await sample();
    const bad = { encode: async () => { throw new Error('cannot decode'); } };
    const r = await X.shrinkPdf(bytes, { target: 1, codec: bad });
    eq(r.changed, 0);
    eq(await texts(r.bytes), ['Keep this text exactly']);
    void PDFNumber;
  });

  // a w×h RGBA PNG of noise (so it is big after compression)
  const { crc32 } = await import('../js/core/bytes.js');
  function png(w, h) {
    const rows = [];
    for (let y = 0; y < h; y++) { const r = Buffer.alloc(1 + w * 4); for (let x = 0; x < w * 4; x++) r[1 + x] = (x * 13 + y * 7 + ((x * y) % 17) * 9) & 0xFF; rows.push(r); }
    const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc32(td)); return Buffer.concat([len, td, c]); };
    const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
    return Buffer.concat([Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(Buffer.concat(rows))), chunk('IEND', Buffer.alloc(0))]);
  }
  const imagesOf = async bytes => {
    const doc = await PDFDocument.load(bytes);
    const out = [];
    for (const [ref, o] of doc.context.enumerateIndirectObjects()) {
      if (!(o instanceof PDFRawStream) || o.dict.get(PDFName.of('Subtype')) !== PDFName.of('Image')) continue;
      const g = k => o.dict.get(PDFName.of(k));
      out.push({ tag: ref.tag, w: g('Width').asNumber(), filter: g('Filter')?.toString?.() ?? String(g('Filter')), cs: String(g('ColorSpace')), smask: g('SMask')?.tag ?? null });
    }
    return out;
  };

  await test('review: a soft mask stays a lossless gray image; its picture may shrink', async () => {
    const doc = await PDFDocument.create();
    const im = await doc.embedPng(png(900, 600));
    doc.addPage([612, 792]).drawImage(im, { x: 50, y: 50, width: 150, height: 100 });
    const bytes = await doc.save();
    const before = await imagesOf(bytes);
    const mask = before.find(x => !x.smask && before.some(y => y.smask === x.tag));
    ok(mask, 'sample has a soft mask');
    calls.length = 0;
    const r = await X.shrinkPdf(bytes, { target: 1, codec });
    const after = await imagesOf(r.bytes);
    const m2 = after.find(x => x.tag === mask.tag);
    eq([m2.filter, m2.cs, m2.w], ['/FlateDecode', '/DeviceGray', 900]);
    eq(calls.filter(c => c.w === 900).length >= 1 && calls.every(c => c.kind !== 'raw1'), true, 'only the colour picture went to the codec');
  });

  await test('review: array DecodeParms are honoured; row-filtered data that claims no predictor is left alone; ICC kept', async () => {
    const doc = await PDFDocument.create();
    const p = doc.addPage([612, 792]);
    const ctx = doc.context;
    const w = 500, h = 300;
    const filtered = []; for (let y = 0; y < h; y++) { const r = Buffer.alloc(1 + w * 3); r[0] = 1; for (let x = 3; x < w * 3; x++) r[1 + x] = (x * 5 + y) & 7; filtered.push(r); }
    const data = new Uint8Array(deflateSync(Buffer.concat(filtered), { level: 0 }));
    const icc = ctx.register(PDFRawStream.of(ctx.obj({ N: 3 }), new Uint8Array(200)));
    const good = ctx.register(PDFRawStream.of(ctx.obj({ Type: 'XObject', Subtype: 'Image', Width: w, Height: h, ColorSpace: ['ICCBased', icc], BitsPerComponent: 8, Filter: ['FlateDecode'], DecodeParms: [{ Predictor: 15, Colors: 3, Columns: w }] }), data));
    const liar = ctx.register(PDFRawStream.of(ctx.obj({ Type: 'XObject', Subtype: 'Image', Width: w, Height: h, ColorSpace: 'DeviceRGB', BitsPerComponent: 8, Filter: 'FlateDecode' }), data.slice()));
    const ct = ctx.register(PDFRawStream.of(ctx.obj({ Type: 'XObject', Subtype: 'Image', Width: 10, Height: 10, ColorSpace: 'DeviceRGB', BitsPerComponent: 8, Filter: 'DCTDecode', DecodeParms: { ColorTransform: 0 } }), jpg));
    const res = p.node.Resources();
    res.set(PDFName.of('XObject'), ctx.obj({ G: good, L: liar, C: ct }));
    p.pushOperators(L.pushGraphicsState(), L.concatTransformationMatrix(100, 0, 0, 60, 0, 0), L.drawObject('G'), L.drawObject('L'), L.drawObject('C'), L.popGraphicsState());
    calls.length = 0;
    const r = await X.shrinkPdf(await doc.save(), { target: 1, codec });
    ok(calls.length && calls.every(c => c.kind === 'raw3' && c.rawLen === w * h * 3), 'the predictor was undone; the ColorTransform JPEG never decoded');
    const after = await imagesOf(r.bytes);
    eq(after.find(x => x.tag === liar.tag).filter, '/FlateDecode', 'the liar is left alone');
    eq(after.find(x => x.tag === ct.tag).filter, '/DCTDecode');
    const g = after.find(x => x.tag === good.tag);
    ok(g.filter === '/DCTDecode' && /ICCBased/.test(g.cs), JSON.stringify(g));
  });

  await test('review: gray always replaces a colour photo, even when it is not smaller', async () => {
    const { bytes } = await sample();
    const fat = { encode: async () => new Uint8Array(5_000_000).fill(1) };
    const r = await X.shrinkPdf(bytes, { target: 1e9, gray: true, codec: fat });
    ok(r.changed >= 1, `changed ${r.changed}`);
  });

  await test('review: withoutExif drops only the EXIF block', async () => {
    const rot = new Uint8Array(readFileSync(join(S, 'img-rot6.jpg')));
    const has = b => Buffer.from(b).includes('Exif\0\0');
    ok(has(rot), 'sample has EXIF');
    const out = X.withoutExif(rot);
    ok(!has(out) && out.length < rot.length && out[0] === 0xFF && out[1] === 0xD8, 'stripped');
    eq(Buffer.from(out.subarray(out.length - 2)).toString('hex'), 'ffd9');
    eq(X.withoutExif(out), out, 'nothing to strip → same bytes');
  });
}
