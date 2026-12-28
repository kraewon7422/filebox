// Node unit tests for js/core (no browser). Run: npm test   (needs `npm run samples` first)
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const S = join(root, 'samples', 'generated');
if (!existsSync(S)) { console.error('Run `npm run samples` first.'); process.exit(1); }
const blobOf = name => new Blob([readFileSync(join(S, name))]);

let pass = 0, fail = 0;
const failures = [];
async function test(name, fn) {
  try { await fn(); pass++; } catch (e) { fail++; failures.push(`✗ ${name}: ${e.message}`); }
}
function eq(a, b, msg = '') {
  const A = JSON.stringify(a), B = JSON.stringify(b);
  if (A !== B) throw new Error(`${msg} expected ${B}, got ${A}`);
}
function ok(v, msg = 'expected truthy') { if (!v) throw new Error(msg); }
async function throws(fn, re) {
  try { await fn(); } catch (e) { if (re && !re.test(e.message)) throw new Error(`wrong error: ${e.message}`); return; }
  throw new Error('expected an error');
}

const { detect, extMismatch } = await import('../js/core/detect.js');
const names = await import('../js/core/names.js');
const zip = await import('../js/core/zip.js');
const tar = await import('../js/core/tar.js');
const { scanEntries } = await import('../js/core/risk.js');
const bytes = await import('../js/core/bytes.js');

// Register suites from later versions (each file exports async function(t) {…}).
const suites = readdirSync(join(root, 'tests')).filter(f => /^unit-.+\.mjs$/.test(f)).sort();

/* ───────────── v0: detection ───────────── */
const EXPECT = {
  'zip-utf8.zip': 'zip', 'sample.7z': '7z', 'sig.7z': '7z', 'sample-rar4.rar': 'rar', 'sample-rar5.rar': 'rar',
  'sig.alz': 'alz', 'sig.egg': 'egg', 'sample.tar': 'tar', 'sample.tar.gz': 'gz', '메모.txt.gz': 'gz', 'sig.bz2': 'bz2',
  'sig.xz': 'xz', 'sig.zst': 'zst', 'sig.cab': 'cab', 'sample-1p.pdf': 'pdf', 'noext': 'pdf', 'sig.hwp3': 'hwp',
  'sig.rtf': 'rtf', 'img.png': 'png', 'img.jpg': 'jpg', 'img-gps.jpg': 'jpg', 'really-png.jpg': 'png', 'img.gif': 'gif',
  'img.webp': 'webp', 'img.bmp': 'bmp', 'img.tiff': 'tiff', 'img.ico': 'ico', 'sig.psd': 'psd', 'sig.heic': 'heic',
  'sig.avif': 'avif', 'img.avif': 'avif', 'sig.mp4': 'mp4', 'sig.mov': 'mov', 'sig.m4a': 'm4a', 'sig.mkv': 'webm',
  'sig.flac': 'flac', 'sig.ogg': 'opus', 'sig.mp3': 'mp3', 'sig.mid': 'mid', 'sig.exe': 'exe', 'invoice.pdf': 'exe',
  'sig.elf': 'elf', 'sig.class': 'class', 'module.wasm': 'wasm', 'sig.lnk': 'lnk', 'sig.sqlite': 'sqlite',
  'sig.woff2': 'woff2', 'font.ttf': 'ttf', 'data.json': 'json', 'table.csv': 'csv', 'page.html': 'html',
  'pic.svg': 'svg', 'cp949.txt': 'txt', 'sub.srt': 'srt', 'utf16.txt': 'txt', 'empty.bin': '',
};
for (const [file, ext] of Object.entries(EXPECT)) {
  await test(`detect ${file} → ${ext}`, async () => {
    if (!existsSync(join(S, file))) throw new Error('sample missing');
    const d = await detect(blobOf(file), file);
    eq(d.ext, ext, file);
  });
}
await test('detect: hwp/hwpx from hwp-mcp public samples', async () => {
  const dir = 'samples/public/hwp';
  if (!existsSync(dir)) return; // optional on other machines
  eq((await detect(new Blob([readFileSync(join(dir, 'plain.hwp'))]))).ext, 'hwp');
  eq((await detect(new Blob([readFileSync(join(dir, 'plain.hwpx'))]))).ext, 'hwpx');
  const dist = await detect(new Blob([readFileSync(join(dir, 'dist.hwp'))]));
  eq([dist.ext, dist.detail], ['hwp', 'distribution']);
});
await test('extMismatch: exe named .pdf is flagged', async () => {
  const d = await detect(blobOf('invoice.pdf'), 'invoice.pdf');
  eq(extMismatch('invoice.pdf', d), { expected: 'exe', actual: 'pdf' });
});
await test('extMismatch: png named .jpg flagged, jpeg alias not', async () => {
  const d = await detect(blobOf('really-png.jpg'));
  eq(extMismatch('really-png.jpg', d).expected, 'png');
  eq(extMismatch('a.jpeg', await detect(blobOf('img.jpg'))), null);
});
await test('extMismatch: tar.gz and .txt code files are fine', async () => {
  eq(extMismatch('x.tar.gz', await detect(blobOf('sample.tar.gz'))), null);
  eq(extMismatch('main.py', { ext: 'txt', kind: 'text', label: '' }), null);
});

/* ───────────── v1: names ───────────── */
await test('cp949: 8822 extension syllables, 0x8141=갂, all 11172 round-trip', async () => {
  eq(names.cp949ExtCount(), 8822);
  eq(names.decodeCp949(Uint8Array.of(0x81, 0x41)), '갂');
  eq(names.decodeCp949(Uint8Array.of(0xC6, 0x52)), '힣');
  eq(names.decodeCp949(Uint8Array.of(0xA2, 0xE6)), '€');
  let all = '';
  for (let c = 0xAC00; c <= 0xD7A3; c++) all += String.fromCharCode(c);
  eq(names.decodeCp949(names.encodeCp949(all)), all);
  eq(names.decodeCp949(Uint8Array.of(0xC7, 0x41)), null); // invalid: lead C7 has no ext trails
});
await test('decodeName: CP949 bytes → Hangul, marked repaired', async () => {
  const b = Uint8Array.of(0xBC, 0xF6, 0xC7, 0xE0, 0x2E, 0x74, 0x78, 0x74); // 수행.txt
  const r = names.decodeName(b, false);
  eq([r.name, r.encoding, r.repaired], ['수행.txt', 'cp949', true]);
});
await test('decodeName: UTF-8 without flag stays UTF-8', async () => {
  const r = names.decodeName(new TextEncoder().encode('한글.txt'), false);
  eq([r.name, r.encoding], ['한글.txt', 'utf-8']);
});
await test('decodeName: NFD Hangul is composed', async () => {
  const r = names.decodeName(new TextEncoder().encode('한글'.normalize('NFD')), true);
  eq([r.name, r.repaired], ['한글', true]);
});
await test('decodeName: Japanese Shift-JIS still decodes as Japanese', async () => {
  const sj = Uint8Array.of(0x83, 0x65, 0x83, 0x58, 0x83, 0x67); // テスト
  eq(names.decodeName(sj, false).name, 'テスト');
});
await test('fixMojibake: Latin-1 mojibake of CP949 → Hangul', async () => {
  const bytesK = Uint8Array.of(0xC7, 0xD1, 0xB1, 0xDB); // 한글
  const latin = String.fromCharCode(...bytesK);
  eq(names.fixMojibake(latin + '.txt'), '한글.txt');
  eq(names.fixMojibake('résumé.txt'), 'résumé.txt');
});
await test('safePath strips traversal, drives, bidi chars', async () => {
  eq(names.safePath('../../etc/passwd'), 'etc/passwd');
  eq(names.safePath('C:\\Windows\\x.dll'), 'Windows/x.dll');
  eq(names.safePath('photo\u202Egpj.exe'), 'photogpj.exe');
});

/* ───────────── v1: zip ───────────── */
await test('zip: utf8 list + extract + crc', async () => {
  const b = blobOf('zip-utf8.zip');
  const z = await zip.readZip(b);
  eq(z.entries.map(e => e.path), ['보고서/최종보고서.txt', 'readme.txt']);
  const t = new TextDecoder().decode(await zip.extractEntry(b, z.entries[0]));
  ok(t.startsWith('안녕하세요'), 'content');
});
await test('zip: CP949 names repaired (incl. UHC 뷁똠)', async () => {
  const z = await zip.readZip(blobOf('zip-cp949.zip'));
  eq(z.entries.map(e => [e.path, e.encoding]), [['수행평가.txt', 'cp949'], ['사진/졸업앨범.txt', 'cp949'], ['뷁똠.txt', 'cp949']]);
});
await test('zip: NFD name composed', async () => {
  const z = await zip.readZip(blobOf('zip-nfd.zip'));
  eq([z.entries[0].path, z.entries[0].repaired], ['한글파일.txt', true]);
});
await test('zip: ZipCrypto password right/wrong/missing', async () => {
  const b = blobOf('zip-password-1234.zip');
  const z = await zip.readZip(b);
  const enc = z.entries.find(e => e.encrypted);
  ok(enc && enc.path === '비밀.txt', 'encrypted entry flagged');
  await throws(() => zip.extractEntry(b, enc), /암호가 필요/);
  await throws(() => zip.extractEntry(b, enc, { password: '0000' }), /암호가 틀렸/);
  const t = new TextDecoder().decode(await zip.extractEntry(b, enc, { password: '1234' }));
  ok(t.startsWith('안녕하세요'), 'decrypted');
  eq(new TextDecoder().decode(await zip.extractEntry(b, z.entries[1])), 'not encrypted');
});
await test('zip: overlap detected', async () => {
  const z = await zip.readZip(blobOf('zip-overlap.zip'));
  eq(z.overlaps, 1);
});
await test('zip: truncated file → clear error', async () => {
  await throws(() => zip.readZip(blobOf('zip-truncated.zip')), /EOCD|잘렸/);
});
await test('zip: inflate limit stops lying entries', async () => {
  const b = blobOf('zip-bomb-ratio.zip');
  const z = await zip.readZip(b);
  const e = { ...z.entries[0], usize: 1000 }; // pretend it declared 1000 bytes
  await throws(() => zip.extractEntry(b, e), /압축 폭탄/);
});
await test('zip: writer round-trip (UTF-8 flag set for Hangul)', async () => {
  const data = await zip.writeZip([{ path: '가/나.txt', data: new TextEncoder().encode('다') }]);
  const z = await zip.readZip(new Blob([data]));
  eq([z.entries[0].path, z.entries[0].encoding], ['가/나.txt', 'utf-8']);
});

/* ───────────── v1: tar ───────────── */
await test('tar: list + extract', async () => {
  const b = blobOf('sample.tar');
  ok(await tar.isTar(b), 'isTar');
  const t = await tar.readTar(b);
  eq(t.entries.map(e => e.path), ['문서/노트.txt', 'b.txt']);
  eq(new TextDecoder().decode(await tar.extractTarEntry(b, t.entries[1])), 'bee');
});
await test('tar: CP949 names repaired (libarchive garbles these)', async () => {
  const t = await tar.readTar(blobOf('sample-cp949.tar'));
  eq(t.entries[0].path, '한글이름.txt');
});

/* ───────────── v1: risk ───────────── */
await test('risk: danger zip flags slip, double ext, RLO, bat, nested', async () => {
  const z = await zip.readZip(blobOf('zip-danger.zip'));
  const r = scanEntries(z.entries, { overlaps: z.overlaps });
  eq(r.level, 'danger');
  eq(r.perEntry.get('../../evil.txt').level, 'danger');
  eq(r.perEntry.get('과제.pdf.exe').level, 'danger');
  eq(r.perEntry.get('photo\u202Egpj.exe').level, 'danger');
  eq(r.perEntry.get('run.bat').level, 'warn');
  eq(r.totals.nested, 1);
});
await test('risk: ratio bomb flagged, clean zip ok', async () => {
  const z = await zip.readZip(blobOf('zip-bomb-ratio.zip'));
  eq(scanEntries(z.entries).level, 'danger');
  const c = await zip.readZip(blobOf('zip-utf8.zip'));
  eq(scanEntries(c.entries).level, 'ok');
});
await test('risk: overlap → danger summary', async () => {
  const z = await zip.readZip(blobOf('zip-overlap.zip'));
  eq(scanEntries(z.entries, { overlaps: z.overlaps }).level, 'danger');
});

/* ───────────── misc ───────────── */
await test('bytes: crc32 known value', async () => {
  eq(bytes.crc32(new TextEncoder().encode('123456789')), 0xCBF43926);
});
await test('bytes: splitName double ext', async () => {
  eq(bytes.splitName('a/b/c.tar.gz'), { dir: 'a/b/', base: 'c.tar.gz', stem: 'c', ext: 'tar.gz' });
  eq(bytes.splitName('.gitignore').ext, '');
});

for (const f of suites) {
  const mod = await import(`./${f}`);
  await mod.default({ test, eq, ok, throws, blobOf, S, root });
}

console.log(failures.join('\n'));
console.log(`\n${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
