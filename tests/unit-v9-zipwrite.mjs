// v9.3: ZIP writing stores data that will not shrink (known formats, random-looking data) and compresses the rest.
export default async function ({ test, eq, ok }) {
  const zip = await import('../js/core/zip.js');
  const rnd = n => { const u = new Uint8Array(n); for (let i = 0; i < n; i += 65536) crypto.getRandomValues(u.subarray(i, Math.min(n, i + 65536))); return u; };
  const text = n => new TextEncoder().encode('가나다 hello 123,456\n'.repeat(Math.ceil(n / 25))).subarray(0, n);

  await test('zip v9.3: compressed formats are recognised by their first bytes', () => {
    const head = (...b) => { const u = new Uint8Array(64); u.set(b); return u; };
    ok(zip.looksCompressed(head(0xff, 0xd8, 0xff, 0xe0)), 'jpeg');
    ok(zip.looksCompressed(head(0x89, 0x50, 0x4e, 0x47)), 'png');
    ok(zip.looksCompressed(head(0, 0, 0, 0x20, 0x66, 0x74, 0x79, 0x70)), 'mp4/heic');
    ok(zip.looksCompressed(head(0x50, 0x4b, 0x03, 0x04)), 'zip');
    ok(!zip.looksCompressed(text(64)), 'text');
    ok(!zip.looksCompressed(head(0x25, 0x50, 0x44, 0x46)), 'pdf is tried');
  });

  await test('zip v9.3: a trial on large random data says "do not deflate"; text and small files are deflated', async () => {
    eq(await zip.worthDeflating(rnd(2 << 20)), false);
    eq(await zip.worthDeflating(text(2 << 20)), true);
    eq(await zip.worthDeflating(rnd(1000)), true, 'small: just try');
  });

  await test('zip v9.3: entropy alone is not trusted: a repeated random block is still compressed', async () => {
    const block = rnd(8192), rep = new Uint8Array(1 << 20);
    for (let i = 0; i < rep.length; i += block.length) rep.set(block.subarray(0, Math.min(block.length, rep.length - i)), i);
    ok(zip.sampleEntropy(rep) > 7.9, 'looks random byte by byte');
    eq(await zip.worthDeflating(rep), true);
    ok(zip.sampleEntropy(text(1 << 20)) < 6, 'text is low');
  });

  await test('zip v9.3: mixed files round-trip; random and JPEG stored (method 0), text deflated (method 8)', async () => {
    const jpg = rnd(300000); jpg.set([0xff, 0xd8, 0xff, 0xe0]);
    const files = [
      { path: 'a.txt', data: text(500000) }, { path: 'r.bin', data: rnd(1 << 20) }, { path: '사진.jpg', data: jpg },
      ...Array.from({ length: 20 }, (_, i) => ({ path: `t/${i}.csv`, data: text(20000 + i) })),
    ];
    const z = await zip.writeZip(files);
    const r = await zip.readZip(new Blob([z]));
    eq(r.entries.length, files.length);
    const by = Object.fromEntries(r.entries.map(e => [e.path, e]));
    eq(by['r.bin'].method, 0); eq(by['사진.jpg'].method, 0); eq(by['a.txt'].method, 8);
    for (const f of files) {
      const got = await zip.extractEntry(new Blob([z]), by[f.path]);
      ok(got.length === f.data.length && got.every((v, i) => v === f.data[i]), f.path);
    }
  });
}
