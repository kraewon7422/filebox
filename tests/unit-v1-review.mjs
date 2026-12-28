// Regression tests for the v0+v1 review findings.
export default async function ({ test, eq, ok, throws }) {
  const { scanEntries } = await import('../js/core/risk.js');
  const { safePath } = await import('../js/core/names.js');
  const { writeZip, readZip, extractEntry } = await import('../js/core/zip.js');
  const { readTar } = await import('../js/core/tar.js');
  const { extMismatch } = await import('../js/core/detect.js');
  const { concat } = await import('../js/core/bytes.js');

  await test('review#9: trailing dot/space cannot hide .exe', async () => {
    const r = scanEntries([{ path: '사진.jpg.exe.', usize: 1, csize: 1 }, { path: 'a.exe ', usize: 1, csize: 1 }]);
    eq(r.perEntry.get('사진.jpg.exe.').level, 'danger');
    eq(r.perEntry.get('a.exe ').level, 'warn');
    eq(safePath('dir/사진.jpg.exe. '), 'dir/사진.jpg.exe');
  });
  await test('review#5: docm/xlsm/ppsx/wma/deb/ai/war are not "disguised"', async () => {
    for (const [name, ext] of [['a.docm', 'docx'], ['a.xlsm', 'xlsx'], ['a.ppsx', 'pptx'], ['a.wma', 'wmv'], ['a.deb', 'ar'], ['a.ai', 'pdf'], ['a.war', 'jar']]) {
      eq(extMismatch(name, { ext, kind: 'document', label: '' }), null, name);
    }
  });
  await test('review#8: writeZip refuses >65535 entries', async () => {
    const files = Array.from({ length: 65536 }, (_, i) => ({ path: `${i}`, data: new Uint8Array(0), store: true }));
    await throws(() => writeZip(files), /65,535/);
  });
  await test('review#13: negative tar size → error, no hang', async () => {
    const h = new Uint8Array(1024);
    h.set(new TextEncoder().encode('evil.txt'));
    h[124] = 0x80; h[125] = 0xFF; // base-256 flag with huge value is fine; now a negative octal:
    h.set(new TextEncoder().encode('-0000001000\0'), 124);
    h.set(new TextEncoder().encode('ustar\0'), 257);
    await throws(() => readTar(new Blob([h, new Uint8Array(1024)])), /손상/);
  });
  await test('review#11: corrupt deflate → Korean ZipError, not raw TypeError', async () => {
    const z = await writeZip([{ path: 'a.txt', data: new TextEncoder().encode('hello hello hello hello hello') }]);
    const zz = z.slice();
    zz[30 + 5] ^= 0xFF; zz[30 + 6] ^= 0xFF; // damage the deflate stream
    const b = new Blob([zz]);
    const { entries } = await readZip(b);
    await throws(() => extractEntry(b, entries[0]), /손상|CRC/);
  });
}
