// v3: photo metadata removal (imgmeta.js) and document scan (scan.js).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export default async function ({ test, eq, ok, throws, S }) {
  const M = await import('../js/core/imgmeta.js');
  const C = await import('../js/core/scan.js');
  const f = n => new Uint8Array(readFileSync(join(S, n)));
  const has = (b, s) => Buffer.from(b).includes(Buffer.from(s));

  await test('imgmeta: JPEG GPS/Make found, stripped losslessly (scan data identical)', async () => {
    const b = f('img-gps.jpg');
    const info = M.metaInfo(b, 'jpg');
    ok(info.exif.gps && Math.abs(info.exif.gps.lat - 37.5664) < 0.001 && Math.abs(info.exif.gps.lon - 126.9781) < 0.001, JSON.stringify(info.exif.gps));
    eq(info.exif.make, 'TestCam');
    ok(M.describeMeta(info).includes('위치'), M.describeMeta(info));
    const s = M.stripMeta(b, 'jpg');
    ok(!has(s, 'TestCam') && !has(s, 'Exif'), 'exif gone');
    eq(M.metaInfo(s, 'jpg').exif, null);
    const sos = x => Buffer.from(x).subarray(Buffer.from(x).indexOf(Buffer.from([0xFF, 0xDA])));
    ok(sos(s).equals(sos(b)), 'image data bit-identical');
  });
  await test('imgmeta: orientation is kept as a tiny EXIF', async () => {
    // patch an Orientation=6 EXIF into a clean JPEG
    const clean = f('img.jpg');
    const ex = [0x4D, 0x4D, 0, 0x2A, 0, 0, 0, 8, 0, 2, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, 6, 0, 0, 0x01, 0x0F, 0, 2, 0, 0, 0, 4, 0x41, 0x42, 0x43, 0, 0, 0, 0, 0];
    const seg = [0xFF, 0xE1, 0, 2 + 6 + ex.length, 0x45, 0x78, 0x69, 0x66, 0, 0, ...ex];
    const withO = new Uint8Array([...clean.subarray(0, 2), ...seg, ...clean.subarray(2)]);
    eq(M.metaInfo(withO, 'jpg').exif.orientation, 6);
    eq(M.metaInfo(withO, 'jpg').exif.make, 'ABC');
    const s = M.stripMeta(withO, 'jpg');
    eq(M.metaInfo(s, 'jpg').exif.orientation, 6);
    eq(M.metaInfo(s, 'jpg').exif.make, '');
  });
  await test('imgmeta: data after EOI (MPF / motion photo) and APPn/COM between scans are removed', async () => {
    const gps = f('img-gps.jpg');
    const eoi = Buffer.from(gps).lastIndexOf(Buffer.from([0xFF, 0xD9]));
    // a second full JPEG (with its own GPS EXIF) appended like a phone's depth map, plus a COM before EOI
    const com = [0xFF, 0xFE, 0, 10, ...Buffer.from('secret!!')];
    const evil = new Uint8Array([...gps.subarray(0, eoi), ...com, 0xFF, 0xD9, ...gps]);
    const info = M.metaInfo(evil, 'jpg');
    ok(info.found.some(x => /뒤에 붙은/.test(x)), JSON.stringify(info.found));
    ok(info.found.includes('설명(comment)'), 'comment between scan and EOI seen');
    const s = M.stripMeta(evil, 'jpg');
    ok(!has(s, 'TestCam') && !has(s, 'secret!!') && !has(s, 'Exif'), 'nothing left');
    eq([...s.subarray(-2)], [0xFF, 0xD9], 'ends at EOI');
    eq(M.metaInfo(s, 'jpg').found, []);
    // JFXX thumbnail (APP0 that is not JFIF) is dropped too
    const jfxx = [0xFF, 0xE0, 0, 13, ...Buffer.from('JFXX\0'), 0x10, 1, 2, 3, 4, 5];
    const withT = new Uint8Array([...gps.subarray(0, 2), ...jfxx, ...gps.subarray(2)]);
    ok(!has(M.stripMeta(withT, 'jpg'), 'JFXX'));
  });
  await test('imgmeta: PNG / WebP keep orientation as a tiny EXIF; PNG C2PA chunk dropped', async () => {
    const pngChunk = (type, data) => { const c = Buffer.alloc(12 + data.length); c.writeUInt32BE(data.length); c.write(type, 4, 'latin1'); Buffer.from(data).copy(c, 8); const { crc32 } = M; return c; };
    const p = Buffer.from(f('img.png'));
    const idat = p.indexOf('IDAT') - 4;
    const ex = [0x4D, 0x4D, 0, 0x2A, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, 8, 0, 0, 0, 0, 0, 0];
    const crc = (await import('../js/core/bytes.js')).crc32;
    const mk = (type, data) => { const c = pngChunk(type, data); c.writeUInt32BE(crc(c.subarray(4, 8 + data.length)) >>> 0, 8 + data.length); return c; };
    const rich = new Uint8Array(Buffer.concat([p.subarray(0, idat), mk('eXIf', ex), mk('caBX', Buffer.from('who-made-it')), p.subarray(idat)]));
    eq(M.metaInfo(rich, 'png').exif.orientation, 8);
    const s = M.stripMeta(rich, 'png');
    ok(!has(s, 'who-made-it'), 'caBX gone');
    eq(M.metaInfo(s, 'png').exif.orientation, 8, 'orientation kept');
    eq(M.metaInfo(s, 'png').exif.make, '');
    // every chunk CRC still valid
    for (let q = 8; q < s.length;) { const len = Buffer.from(s).readUInt32BE(q); eq(crc(s.subarray(q + 4, q + 8 + len)) >>> 0, Buffer.from(s).readUInt32BE(q + 8 + len), 'crc'); q += 12 + len; }
  });
  await test('imgmeta: PNG text + eXIf and WebP EXIF removed; others refused', async () => {
    const p = f('img-meta.png');
    ok(has(p, 'secret-author'));
    const ps = M.stripMeta(p, 'png');
    ok(!has(ps, 'secret-author') && !has(ps, 'eXIf'));
    ok(has(ps, 'IDAT') && has(ps, 'IEND'));
    const w = f('img-gps.webp');
    ok(M.metaInfo(w, 'webp').exif?.gps, 'webp gps found');
    const ws = M.stripMeta(w, 'webp');
    eq(M.metaInfo(ws, 'webp').found, []);
    eq(Buffer.from(ws).readUInt32LE(4), ws.length - 8, 'RIFF size fixed');
    await throws(() => M.stripMeta(f('img.gif'), 'gif'), /무손실/);
  });

  const raw = f('doc-photo.rgba');
  const img = { data: raw, width: 1200, height: 1600 };
  const truth = readFileSync(join(S, 'doc-photo.quad.txt'), 'utf8').trim().split(' ').map(p => p.split(',').map(Number));
  await test('scan: finds the tilted sheet corners (within 14 px)', async () => {
    const q = C.detectQuad(img);
    ok(q, 'found');
    q.forEach((p, i) => ok(Math.hypot(p[0] - truth[i][0], p[1] - truth[i][1]) < 14, `corner ${i}: ${p.map(Math.round)} vs ${truth[i]}`));
    eq(C.detectQuad({ data: new Uint8Array(400 * 300 * 4).fill(128), width: 400, height: 300 }), null, 'flat grey → null');
  });
  await test('scan: straighten + black&white gives white paper and 19 text bars', async () => {
    const q = C.detectQuad(img);
    const size = C.outputSize(q, 1000);
    ok(Math.abs(size.width / size.height - 850 / 1100) < 0.04, `aspect ${size.width}x${size.height}`);
    const flat = C.enhance(C.warp(img, q, size), 'bw');
    const { width: W, height: H, data } = flat;
    // count dark horizontal bars down the left part of the page
    let runs = 0, inBar = false;
    for (let y = Math.round(H * 0.02); y < H * 0.98; y++) {
      let dark = 0;
      for (let x = Math.round(W * 0.12); x < W * 0.3; x++) if (data[(y * W + x) * 4] < 128) dark++;
      const bar = dark > (W * 0.18) * 0.6;
      if (bar && !inBar) runs++;
      inBar = bar;
    }
    eq(runs, 19, 'red header + 18 lines');
    // margin area is clean white
    let white = 0, n = 0;
    for (let y = Math.round(H * 0.93); y < H * 0.98; y++) for (let x = Math.round(W * 0.05); x < W * 0.95; x++) { n++; if (data[(y * W + x) * 4] === 255) white++; }
    ok(white / n > 0.97, `bottom margin white ${(white / n).toFixed(3)}`);
  });
  await test('scan: colour mode keeps the red header red', async () => {
    const q = C.detectQuad(img);
    const out = C.enhance(C.warp(img, q, C.outputSize(q, 800)), 'color');
    const { width: W, height: H, data } = out;
    let red = 0;
    for (let y = Math.round(H * 0.03); y < H * 0.07; y++) for (let x = Math.round(W * 0.12); x < W * 0.5; x++) {
      const i = (y * W + x) * 4;
      if (data[i] > 110 && data[i + 1] < 70 && data[i + 2] < 70) red++;
    }
    ok(red > 200, `red pixels ${red}`);
    // paper between lines is neutral white, not cream
    let cream = 0, n = 0;
    for (let y = Math.round(H * 0.93); y < H * 0.98; y++) for (let x = Math.round(W * 0.1); x < W * 0.9; x++) {
      const i = (y * W + x) * 4; n++;
      if (data[i] - data[i + 2] > 6) cream++;
    }
    ok(cream / n < 0.02, `cream ${(cream / n).toFixed(3)}`);
  });
}
