// Builds test fixtures into samples/generated/ (gitignored). Run: npm run samples
// Everything here is synthetic or from public test suites; no personal files.
import { mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { writeZip } from '../js/core/zip.js';
import { concat, crc32 } from '../js/core/bytes.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'samples', 'generated');
const cache = join(root, 'samples', 'public');
mkdirSync(out, { recursive: true });
mkdirSync(cache, { recursive: true });
const put = (name, data) => writeFileSync(join(out, name), data);
const enc = s => new TextEncoder().encode(s);

import { encodeCp949 as cp949 } from '../js/core/names.js';

const text = enc('안녕하세요 파일상자 테스트입니다.\n'.repeat(50));

// ── ZIPs ──
put('zip-utf8.zip', await writeZip([
  { path: '보고서/최종보고서.txt', data: text },
  { path: 'readme.txt', data: enc('hello') },
]));
put('zip-cp949.zip', await writeZip([
  { path: '수행평가.txt', rawName: cp949('수행평가.txt'), data: text },
  { path: '사진/졸업앨범.txt', rawName: cp949('사진/졸업앨범.txt'), data: enc('사진') },
  { path: '뷁똠.txt', rawName: cp949('뷁똠.txt'), data: enc('UHC extension syllables') },
]));
put('zip-nfd.zip', await writeZip([{ path: '한글파일.txt'.normalize('NFD'), data: text }]));
put('zip-password-1234.zip', await writeZip([
  { path: '비밀.txt', data: text, password: '1234' },
  { path: 'open.txt', data: enc('not encrypted') },
]));
put('zip-danger.zip', await writeZip([
  { path: '../../evil.txt', data: enc('zip slip') },
  { path: '과제.pdf.exe', data: enc('MZ fake') },
  { path: 'photo\u202Egpj.exe', data: enc('MZ fake') },
  { path: 'run.bat', data: enc('echo hi') },
  { path: 'inner.zip', data: await writeZip([{ path: 'a.txt', data: enc('a') }]) },
]));
// High-ratio entry: 120 MB of zeros (ratio ~1000x).
put('zip-bomb-ratio.zip', await writeZip([{ path: 'zeros.bin', data: new Uint8Array(120 * 2 ** 20) }]));
// Overlapping entries: two central records pointing at the same local entry.
{
  const z = await writeZip([{ path: 'a.bin', data: new Uint8Array(1000) }]);
  // Duplicate the single central dir record and patch EOCD counts.
  const eocdAt = z.length - 22;
  const dv = new DataView(z.buffer);
  const cdSize = dv.getUint32(eocdAt + 12, true), cdOff = dv.getUint32(eocdAt + 16, true);
  const cd = z.slice(cdOff, cdOff + cdSize);
  const cd2 = cd.slice(); cd2[46] = 'b'.charCodeAt(0); // rename copy to b.bin (same length)
  const eocd = z.slice(eocdAt);
  const ev = new DataView(eocd.buffer);
  ev.setUint16(8, 2, true); ev.setUint16(10, 2, true); ev.setUint32(12, cdSize * 2, true);
  put('zip-overlap.zip', concat([z.slice(0, cdOff), cd, cd2, eocd]));
}
put('zip-truncated.zip', (await writeZip([{ path: 'x.txt', data: text }])).slice(0, 60));

// ── TAR / TGZ ──
function tar(files) {
  const blocks = [];
  for (const f of files) {
    const h = new Uint8Array(512);
    const nb = f.rawName || enc(f.path);
    h.set(nb.subarray(0, 100), 0);
    h.set(enc('0000644\0'), 100); h.set(enc('0000000\0'), 108); h.set(enc('0000000\0'), 116);
    h.set(enc(f.data.length.toString(8).padStart(11, '0') + '\0'), 124);
    h.set(enc('00000000000\0'), 136);
    h.set(enc('        '), 148); h[156] = '0'.charCodeAt(0);
    h.set(enc('ustar\0'), 257); h.set(enc('00'), 263);
    let sum = 0; for (const b of h) sum += b;
    h.set(enc(sum.toString(8).padStart(6, '0') + '\0 '), 148);
    blocks.push(h, f.data, new Uint8Array((512 - (f.data.length % 512)) % 512));
  }
  blocks.push(new Uint8Array(1024));
  return concat(blocks);
}
const tarBytes = tar([{ path: '문서/노트.txt', data: text }, { path: 'b.txt', data: enc('bee') }]);
put('sample.tar', tarBytes);
put('sample-cp949.tar', tar([{ path: '한글이름.txt', rawName: cp949('한글이름.txt'), data: text }]));
async function stream(kind, bytes, Ctor) {
  const cs = new Ctor(kind);
  const w = cs.writable.getWriter(); w.write(bytes); w.close();
  const chunks = []; const r = cs.readable.getReader();
  for (;;) { const { value, done } = await r.read(); if (done) break; chunks.push(value); }
  return concat(chunks);
}
put('sample.tar.gz', await stream('gzip', tarBytes, CompressionStream));
put('메모.txt.gz', await stream('gzip', text, CompressionStream));

// ── 7z: tiny own writer (Copy method, no compression). libarchive's node writer returns 0 bytes here. ──
function sevenZip(files) {
  const num = v => {
    let first = 0, mask = 0x80, i;
    for (i = 0; i < 8; i++) { if (v < 2 ** (7 * (i + 1))) { first |= Math.floor(v / 2 ** (8 * i)); break; } first |= mask; mask >>= 1; }
    const b = [first];
    for (let j = 0; j < i; j++) b.push(Math.floor(v / 2 ** (8 * j)) & 0xFF);
    return b;
  };
  const packed = concat(files.map(f => f.data));
  const names = [];
  for (const f of files) { for (const c of f.path) names.push(c.charCodeAt(0) & 0xFF, c.charCodeAt(0) >> 8); names.push(0, 0); }
  const h = [0x01,
    0x04, 0x06, ...num(0), ...num(1), 0x09, ...num(packed.length), 0x00,
    0x07, 0x0B, ...num(1), 0x00, ...num(1), 0x01, 0x00, 0x0C, ...num(packed.length), 0x00,
    0x08, 0x0D, ...num(files.length), 0x09, ...files.slice(0, -1).flatMap(f => num(f.data.length)), 0x00,
    0x00,
    0x05, ...num(files.length), 0x11, ...num(names.length + 1), 0x00, ...names, 0x00,
    0x00];
  const header = Uint8Array.from(h);
  const sig = new Uint8Array(32);
  sig.set([0x37, 0x7A, 0xBC, 0xAF, 0x27, 0x1C, 0, 4]);
  const dv = new DataView(sig.buffer);
  dv.setUint32(12, packed.length, true); // NextHeaderOffset (low 32 bits)
  dv.setUint32(20, header.length, true);
  dv.setUint32(28, crc32(header), true);
  dv.setUint32(8, crc32(sig.subarray(12, 32)), true);
  return concat([sig, packed, header]);
}
put('sample.7z', sevenZip([{ path: '폴더/한글.txt', data: text }, { path: 'x.txt', data: enc('x') }]));

// (kept for reference: libarchive node writer — returns 0 bytes on Windows as of 2.0.2)
if (process.env.TRY_LIBARCHIVE_WRITE) try {
  // The node build joins URL.pathname ("/C:/…") into a path, which breaks on Windows. Patch a copy.
  const dist = join(root, 'node_modules/libarchive.js/dist');
  const src = readFileSync(join(dist, 'libarchive-node.mjs'), 'utf8')
    .replace('new e(`${C}/worker-bundle-node.mjs`)', 'new e(new URL("./worker-bundle-node.mjs",import.meta.url))');
  writeFileSync(join(dist, 'libarchive-node-win.mjs'), src);
  const { Archive, ArchiveFormat, ArchiveCompression } = await import('../node_modules/libarchive.js/dist/libarchive-node-win.mjs');
  const f = await Archive.write({
    files: [{ file: new Blob([text]), pathname: '폴더/한글.txt' }, { file: new Blob([enc('x')]), pathname: 'x.txt' }],
    outputFileName: 'sample.7z', format: ArchiveFormat.SEVEN_ZIP, compression: ArchiveCompression.NONE, passphrase: null,
  });
  put('sample-libarchive.7z', new Uint8Array(await f.arrayBuffer()));
} catch (e) { console.warn('7z sample skipped:', e.message); }

// ── RAR from libarchive's public test suite (uuencoded) ──
function uudecode(s) {
  const out = [];
  for (const line of s.split(/\r?\n/)) {
    if (!line || line.startsWith('begin') || line === 'end' || line === '`') continue;
    const n = (line.charCodeAt(0) - 32) & 63;
    if (!n) continue;
    const bytes = [];
    for (let i = 1; i < line.length; i += 4) {
      const c = [0, 1, 2, 3].map(k => ((line.charCodeAt(i + k) || 32) - 32) & 63);
      bytes.push((c[0] << 2) | (c[1] >> 4), ((c[1] & 15) << 4) | (c[2] >> 2), ((c[2] & 3) << 6) | c[3]);
    }
    out.push(...bytes.slice(0, n));
  }
  return Uint8Array.from(out);
}
for (const [file, as] of [['test_read_format_rar.rar.uu', 'sample-rar4.rar'], ['test_read_format_rar5_compressed.rar.uu', 'sample-rar5.rar'], ['test_read_format_rar_unicode.rar.uu', 'sample-rar-unicode.rar'],
  ['test_read_format_7zip_encryption.7z.uu', 'sample-7z-encrypted-12345678.7z'], ['test_read_format_7zip_encryption_header.7z.uu', 'sample-7z-enc-header-12345678.7z'], ['test_read_format_zip_winzip_aes256.zip.uu', 'sample-zip-aes256-password.zip'],
  ['test_read_format_zip_bzip2.zipx.uu', 'sample-zip-bzip2.zip'], ['test_read_format_cab_1.cab.uu', 'sample.cab']]) {
  const cached = join(cache, file);
  try {
    if (!existsSync(cached)) {
      const res = await fetch(`https://raw.githubusercontent.com/libarchive/libarchive/master/libarchive/test/${file}`);
      if (!res.ok) throw new Error(res.status);
      writeFileSync(cached, await res.text());
    }
    put(as, uudecode(readFileSync(cached, 'utf8')));
  } catch (e) { console.warn(`rar sample ${file} skipped:`, e.message); }
}

// ── A real HEIC photo (libheif's example image), cached outside git: only used locally in tests ──
{
  const heicCache = join(root, 'samples', '.cache');
  mkdirSync(heicCache, { recursive: true });
  const cached = join(heicCache, 'example.heic');
  try {
    if (!existsSync(cached)) {
      const res = await fetch('https://raw.githubusercontent.com/strukturag/libheif/master/examples/example.heic');
      if (!res.ok) throw new Error(res.status);
      writeFileSync(cached, new Uint8Array(await res.arrayBuffer()));
    }
    put('photo.heic', new Uint8Array(readFileSync(cached)));
  } catch (e) { console.warn('heic sample skipped:', e.message); }
}

// ── PDF via pdf-lib ──
{
  const { PDFDocument, StandardFonts } = await import('../node_modules/pdf-lib/dist/pdf-lib.esm.js');
  for (const [name, pages] of [['sample-3p.pdf', 3], ['sample-1p.pdf', 1]]) {
    const d = await PDFDocument.create();
    const font = await d.embedFont(StandardFonts.Helvetica);
    for (let i = 1; i <= pages; i++) d.addPage([595, 842]).drawText(`Page ${i} of ${name}`, { x: 60, y: 760, size: 24, font });
    put(name, await d.save());
  }
}

// ── Header-only signature fixtures (detection tests only) ──
const sig = (name, bytes) => put(name, concat([Uint8Array.from(bytes), new Uint8Array(600)]));
sig('sig.7z', [0x37, 0x7A, 0xBC, 0xAF, 0x27, 0x1C, 0, 4]);
sig('sig.alz', [...enc('ALZ\x01'), 10, 0]);
sig('sig.egg', [...enc('EGGA'), 0, 1]);
sig('sig.bz2', [...enc('BZh9'), 0x31, 0x41, 0x59]);
sig('sig.xz', [0xFD, 0x37, 0x7A, 0x58, 0x5A, 0]);
sig('sig.zst', [0x28, 0xB5, 0x2F, 0xFD]);
sig('sig.cab', [...enc('MSCF'), 0, 0, 0, 0]);
sig('sig.flac', [...enc('fLaC')]);
sig('sig.ogg', [...enc('OggS'), 0, 2, ...new Array(20).fill(0), ...enc('OpusHead')]);
sig('sig.mp3', [...enc('ID3'), 3, 0]);
sig('sig.mid', [...enc('MThd'), 0, 0, 0, 6]);
sig('sig.mkv', [0x1A, 0x45, 0xDF, 0xA3, 0x9F, 0x42, 0x86, 0x81, 1, 0x42, 0x82, 0x84, ...enc('webm')]);
sig('sig.mp4', [0, 0, 0, 0x20, ...enc('ftypisom'), 0, 0, 2, 0, ...enc('isomiso2avc1mp41')]);
sig('sig.mov', [0, 0, 0, 0x14, ...enc('ftypqt  '), 0, 0, 2, 0, ...enc('qt  ')]);
sig('sig.heic', [0, 0, 0, 0x18, ...enc('ftypheic'), 0, 0, 0, 0, ...enc('mif1heic')]);
sig('sig.avif', [0, 0, 0, 0x1C, ...enc('ftypavif'), 0, 0, 0, 0, ...enc('avifmif1miaf')]);
sig('sig.m4a', [0, 0, 0, 0x1C, ...enc('ftypM4A '), 0, 0, 0, 0, ...enc('M4A mp42isom')]);
sig('sig.psd', [...enc('8BPS'), 0, 1]);
sig('sig.elf', [0x7F, 0x45, 0x4C, 0x46, 2, 1, 1]);
sig('sig.class', [0xCA, 0xFE, 0xBA, 0xBE, 0, 0, 0, 52]);
sig('sig.sqlite', [...enc('SQLite format 3\0')]);
sig('sig.woff2', [...enc('wOF2'), 0, 1, 0, 0]);
sig('sig.rtf', [...enc('{\\rtf1\\ansi')]);
sig('sig.lnk', [0x4C, 0, 0, 0, 1, 0x14, 2, 0, 0, 0, 0, 0, 0xC0, 0, 0, 0, 0, 0, 0, 0x46]);
sig('sig.hwp3', [...enc('HWP Document File V3.00 \x1a\x01\x02\x03\x04\x05')]);
{ // minimal PE
  const pe = new Uint8Array(1024); pe.set(enc('MZ')); pe[0x3C] = 0x80; pe.set(enc('PE\0\0'), 0x80); put('sig.exe', pe);
}
// a PE disguised as a PDF (extension mismatch test)
{ const pe = new Uint8Array(1024); pe.set(enc('MZ')); pe[0x3C] = 0x80; pe.set(enc('PE\0\0'), 0x80); put('invoice.pdf', pe); }
put('noext', readFileSync(join(out, 'sample-1p.pdf')));
// text family
put('data.json', enc('{"name":"파일상자","v":1}'));
put('table.csv', enc('이름,점수\n가,1\n나,2\n'));
put('page.html', enc('<!doctype html><html><body>hi</body></html>'));
put('pic.svg', enc('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>'));
put('cp949.txt', cp949('안녕하세요 한글 텍스트'));
put('sub.srt', enc('1\n00:00:01,000 --> 00:00:02,000\n안녕\n'));
put('utf16.txt', concat([Uint8Array.of(0xFF, 0xFE), new Uint8Array(new Uint16Array([...'한글 UTF-16'].map(c => c.charCodeAt(0))).buffer)]));
put('empty.bin', new Uint8Array(0));
// real binaries we already have
put('font.ttf', readFileSync(join(root, 'vendor/fonts/Pretendard-Regular.ttf')).subarray(0, 20000));
put('module.wasm', readFileSync(join(root, 'vendor/qpdf/qpdf.wasm')).subarray(0, 4096));

// ── tar.bz2 / tar.xz / single bz2 via Python's stdlib ──
execFileSync('python', ['-c', `
import tarfile, io, bz2, sys
out = sys.argv[1]
data = '압축 테스트 '.encode() * 100
for mode, name in (('w:bz2', 'sample.tar.bz2'), ('w:xz', 'sample.tar.xz')):
    with tarfile.open(out + '/' + name, mode, format=tarfile.PAX_FORMAT) as t:
        ti = tarfile.TarInfo('폴더/안.txt'); ti.size = len(data); t.addfile(ti, io.BytesIO(data))
open(out + '/single.txt.bz2', 'wb').write(bz2.compress(data))
`, out], { stdio: 'inherit' });

// ── images (Pillow) ──
execFileSync('python', [join(root, 'scripts', 'make_images.py'), out], { stdio: 'inherit' });
execFileSync('python', [join(root, 'scripts', 'make_media.py'), out], { stdio: 'inherit' }); // needs opencv-python

// ── v4: made-up personal information as a text PDF and as an image-only "scan" ──
{
  const { PDFDocument } = await import('../vendor/pdf-lib/pdf-lib.esm.min.js');
  const { default: fontkit } = await import('../vendor/pdf-lib/fontkit.mjs');
  const lines = readFileSync(join(out, 'pii-doc.txt'), 'utf8').split('\n');
  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit);
  const font = await doc.embedFont(readFileSync(join(root, 'vendor', 'fonts', 'Pretendard-Regular.ttf')), { subset: true });
  const page = doc.addPage([595, 842]);
  lines.forEach((l, i) => page.drawText(l, { x: 60, y: 760 - i * 34, size: 15, font }));
  put('pii-text.pdf', await doc.save());
  const scan = await PDFDocument.create();
  const png = await scan.embedPng(readFileSync(join(out, 'pii-doc.png')));
  scan.addPage([png.width * 0.48, png.height * 0.48]).drawImage(png, { x: 0, y: 0, width: png.width * 0.48, height: png.height * 0.48 });
  put('pii-scan.pdf', await scan.save());

  const pretendard = readFileSync(join(root, 'vendor', 'fonts', 'Pretendard-Regular.ttf'));
  const textPage = async (doc, rows) => {
    const f = await doc.embedFont(pretendard, { subset: true });
    const pg = doc.addPage([595, 842]);
    rows.forEach((l, i) => pg.drawText(l, { x: 60, y: 760 - i * 34, size: 15, font: f }));
    return { pg, f };
  };
  // a filled-in form: the values live only in form fields, not in the page text
  {
    const d = await PDFDocument.create(); d.registerFontkit(fontkit);
    const { pg, f } = await textPage(d, ['신청서 (모두 지어낸 정보)', '', '', '', '이 줄은 지우면 안 되는 평범한 문장입니다.']);
    const form = d.getForm();
    [['rrn', '900101-1234568', 690], ['phone', '010-1234-5678', 650]].forEach(([n, v, y]) => {
      const fld = form.createTextField(n); fld.setText(v);
      fld.addToPage(pg, { x: 60, y, width: 300, height: 28, font: f, borderWidth: 0 });
    });
    form.updateFieldAppearances(f);
    put('pii-form.pdf', await d.save());
  }
  // a text page with a pasted picture (the picture holds the personal information)
  {
    const d = await PDFDocument.create(); d.registerFontkit(fontkit);
    const { pg } = await textPage(d, ['첨부 사본 (모두 지어낸 정보)', '아래 그림을 확인해 주세요.']);
    const img = await d.embedPng(readFileSync(join(out, 'pii-doc.png')));
    pg.drawImage(img, { x: 40, y: 120, width: 515, height: 515 * img.height / img.width });
    put('pii-picture.pdf', await d.save());
  }
  // the same values written twice and spelled differently; the file name holds the name too
  {
    const d = await PDFDocument.create(); d.registerFontkit(fontkit);
    await textPage(d, ['성명: 홍길동', '연락처 010 - 1234 - 5678', '주민등록번호 9001011234568', '', '위와 같이 신청합니다.', '신청인 홍길동 (인)', '확인 전화 010.1234.5678', '이 줄은 지우면 안 되는 평범한 문장입니다.']);
    put('홍길동_신청서.pdf', await d.save());
  }
}
// ── v6: a homework bundle for the recipe test: an HWP, a PDF and a photo in one zip ──
put('recipe-homework.zip', await writeZip([
  { path: '과제/1_보고서.hwp', data: readFileSync(join(root, 'samples', 'public', 'hwp', 'plain.hwp')) },
  { path: '과제/2_자료.pdf', data: readFileSync(join(out, 'sample-3p.pdf')) },
  { path: '과제/3_사진.jpg', data: readFileSync(join(out, 'img.jpg')) },
]));
console.log('samples written to', out);
