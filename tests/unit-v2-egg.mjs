// v2: ALZip formats (.egg / .alz) and their codecs, against the upstream sample archives
// (alkegi/unegg, alkegi/unalz, alkegi/libazo — expected sizes/CRCs copied from their tests).
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

export default async function ({ test, eq, ok, throws, root }) {
  const { openEgg } = await import('../js/core/egg.js');
  const { openAlz } = await import('../js/core/alz.js');
  const { azoDecompress, x86Filter } = await import('../js/core/azo.js');
  const { bunzip2, unalzBzip2 } = await import('../js/core/bzip2.js');
  const { lzmaDecode } = await import('../js/core/lzma.js');
  const { leaRoundKeys, leaEncryptBlock } = await import('../js/core/lea.js');
  const { aesExpandKey, aesEncryptBlock } = await import('../js/core/aes.js');
  const { PasswordError } = await import('../js/core/zip.js');
  const { crc32 } = await import('../js/core/bytes.js');

  const EGG = join(root, 'samples', 'public', 'egg');
  const ALZ = join(root, 'samples', 'public', 'alz');
  const AZO = join(EGG, 'libazo');
  const file = (dir, f) => new Blob([readFileSync(join(dir, f))]);
  const PW = 'test1234';
  const hex = s => Uint8Array.from(s.match(/../g).map(x => parseInt(x, 16)));
  const toHex = b => [...b].map(x => x.toString(16).padStart(2, '0')).join('');

  /** Throws unless fn rejects with PasswordError whose message matches re. */
  const pwFails = async (fn, re) => {
    try { await fn(); } catch (e) {
      if (!(e instanceof PasswordError)) throw new Error(`not a PasswordError: ${e.message}`);
      if (!re.test(e.message)) throw new Error(`wrong message: ${e.message}`);
      return;
    }
    throw new Error('expected a PasswordError');
  };

  /** Extract everything and compare [path, len, crc] for every file entry (exact set). */
  async function verifyAll(a, expected, password) {
    const files = a.entries.filter(e => !e.isDir);
    eq(files.map(e => e.path).sort(), expected.map(x => x[0]).sort(), 'paths');
    const m = await a.extractMany(a.entries, { password });
    for (const [path, len, crc] of expected) {
      const e = files.find(x => x.path === path);
      const d = m.get(e);
      eq([path, d.length, crc32(d)], [path, len, crc], 'content');
      eq(e.usize, len, `${path} usize`);
    }
  }

  /* ───────────── upstream expectations ───────────── */
  // unegg tests/extract.rs SOURCE (minus the split-only 10 MB file) — same as unalz tests/data.rs.
  const SOURCE = [
    ['hello.txt', 131, 0x1b239eb9], ['repeated.txt', 720, 0x33ab076a], ['binary.bin', 1024, 0xb70b4c26],
    ['empty.txt', 0, 0x00000000], ['euckr_content.txt', 71, 0x3e3e0f3f], ['large.txt', 131364, 0xfe5598ec],
    ['subdir/inner.txt', 28, 0xda872f18], ['subdir/nested/deep.txt', 20, 0xaab59c3d],
    ['뷁테스트.txt', 72, 0x64205eb3], ['한글파일.txt', 56, 0xf223d6ec],
  ];
  const FIVE = [
    ['empty.txt', 0, 0x00000000], ['precompressed.gz', 95, 0x6a94d1bc], ['prog.sys', 2060, 0xb54ccab2],
    ['random.bin', 4096, 0x1bb92dfc], ['text.txt', 3150, 0x7a553a9d],
  ];
  const AB = [['a.txt', 3150, 0x7a553a9d], ['b.bin', 512, 0x7735137b]];
  const PARTS = [['part0.bin', 40000, 0xcee0afee], ['part1.bin', 40000, 0x00bd73ad], ['part2.bin', 40000, 0x18b848e0], ['part3.bin', 40000, 0xd0333732]];
  const FIX = [['fix.txt', 44, 0x71fdb873]];

  // [archive, password, expected files, method of a sample entry (path → method)]
  const EGG_CASES = [
    ['store.egg', null, SOURCE, ['large.txt', 'Store']],
    ['optimal.egg', null, SOURCE, ['large.txt', 'Bzip2']],
    ['max.egg', null, SOURCE, ['large.txt', 'LZMA']],
    ['normal.egg', null, SOURCE, ['large.txt', 'Deflate']],
    ['low.egg', null, SOURCE, ['large.txt', 'Deflate']],
    ['zip20.egg', PW, SOURCE, ['large.txt', 'Deflate']],
    ['aes128.egg', PW, SOURCE, ['hello.txt', 'Deflate']],
    ['aes256.egg', PW, SOURCE, ['hello.txt', 'Deflate']],
    ['lea128.egg', PW, SOURCE, ['hello.txt', 'Deflate']],
    ['lea256.egg', PW, SOURCE, ['hello.txt', 'Deflate']],
    ['azo.egg', null, [['azo_fix.sys', 1602, 0x4a2ab0d2]], ['azo_fix.sys', 'AZO']],
    ['azo_pe.egg', null, [['hello.sys', 148781, 0xb9a7aa7c]], ['hello.sys', 'AZO']],
    ['bzip2_big.egg', null, [['huge.txt', 8100000, 0xf4710e9f]], ['huge.txt', 'Bzip2']],
    ['deflate5.egg', null, FIVE, ['text.txt', 'Deflate']],
    ['empty_noblock.egg', null, [['empty.txt', 0, 0]], null],
    ['enc_aes128.egg', PW, AB, ['a.txt', 'Bzip2']],
    ['enc_aes256.egg', PW, AB, ['b.bin', 'Deflate']],
    ['enc_aes256_bzip2.egg', PW, [['text.txt', 9000, 0x1859c604]], ['text.txt', 'Bzip2']],
    ['enc_zip20.egg', PW, AB, ['a.txt', 'Bzip2']],
    ['enc_zip20_bzip2.egg', PW, [['text.txt', 9000, 0x1859c604]], ['text.txt', 'Bzip2']],
    ['enc_lea_bzip2.egg', PW, [['text.txt', 3600, 0x2c19aec0]], ['text.txt', 'Bzip2']],
    ['lzma5.egg', null, FIVE, ['text.txt', 'LZMA']],
    ['mixed_store_deflate5.egg', null, FIVE, ['precompressed.gz', 'Store']],
    ['optimal5.egg', null, FIVE, ['prog.sys', 'AZO']],
    ['store5.egg', null, FIVE, ['text.txt', 'Store']],
    // Encrypt sub-header declares 7 bytes too many: upstream expects these to extract fine.
    ['oversized_encrypt_zip20.egg', PW, FIX, null],
    ['oversized_encrypt_aes128.egg', PW, FIX, null],
    ['oversized_encrypt_aes256.egg', PW, FIX, null],
    ['posix.egg', null, [['hello.txt', 25, 0x6c7b95e7], ['notes.txt', 54, 0x96e10d03], ['mydir/inner.txt', 19, 0xb3010a13]], null],
    ['solid.egg', null, [['a', 1, 0xe8b7be43], ['empty.txt', 0, 0], ['hello.txt', 45, 0xeb50cc6a], ['lorem.txt', 2200, 0xcc0c6d8d], ['random.bin', 4096, 0xb4c1d904]], null],
  ];
  const eggVolumes = first => {
    const stem = first.replace(/\.vol1\.egg$/, '');
    return readdirSync(EGG).filter(f => f.startsWith(`${stem}.vol`) && f !== first).sort().map(f => file(EGG, f));
  };

  /* ───────────── EGG: every upstream sample ───────────── */
  for (const [arc, pw, expected, method] of EGG_CASES) {
    await test(`egg: ${arc} lists + extracts with upstream sizes/CRCs`, async () => {
      const a = await openEgg(file(EGG, arc), { name: arc });
      eq(a.type, 'egg');
      eq(a.encrypted, !!pw, 'encrypted flag');
      await verifyAll(a, expected, pw ?? undefined);
      if (method) eq(a.entries.find(e => e.path === method[0]).method, method[1], 'method');
    });
  }
  for (const [arc, pw] of EGG_CASES.filter(c => c[1])) {
    await test(`egg: ${arc} password missing / wrong → PasswordError`, async () => {
      const a = await openEgg(file(EGG, arc), { name: arc });
      const e = a.entries.find(x => x.encrypted && x.usize > 0);
      ok(e, 'has an encrypted entry');
      await pwFails(() => a.extract(e), /암호가 필요해요/);
      await pwFails(() => a.extract(e, { password: 'wrong' }), /암호가 틀렸어요/);
      await pwFails(() => a.extractMany(a.entries, { password: '0000' }), /암호가 틀렸어요/);
      eq(crc32(await a.extract(e, { password: pw })), crc32(await a.extract(e, { password: pw })), 'stable');
    });
  }
  await test('egg: ciphers reported per entry', async () => {
    const names = { 'zip20.egg': 'ZipCrypto', 'aes128.egg': 'AES-128', 'aes256.egg': 'AES-256', 'lea128.egg': 'LEA-128', 'lea256.egg': 'LEA-256' };
    for (const [arc, c] of Object.entries(names)) {
      const a = await openEgg(file(EGG, arc));
      eq(a.entries.find(e => e.path === 'hello.txt').cipher, c, arc);
      eq(a.entries.find(e => e.path === 'empty.txt').encrypted, false, `${arc} empty.txt stays plain`);
    }
  });
  await test('egg: Korean names (CP949 incl. UHC 뷁) decoded, paths use /', async () => {
    const a = await openEgg(file(EGG, 'store.egg'));
    ok(a.entries.some(e => e.path === '뷁테스트.txt'), '뷁');
    ok(a.entries.every(e => !e.path.includes('\\')), 'no backslashes');
    ok(a.entries.some(e => e.path === 'subdir/nested/deep.txt'), 'nested path');
  });
  await test('egg: posix header → mtime, not a directory', async () => {
    const a = await openEgg(file(EGG, 'posix.egg'));
    for (const e of a.entries) {
      eq(e.mtime.getTime(), 1785088885 * 1000, e.path);
      eq(e.isDir, false);
    }
  });
  await test('egg: solid archive flagged, single extract == extractMany', async () => {
    const a = await openEgg(file(EGG, 'solid.egg'));
    ok(a.solid, 'solid');
    const e = a.entries.find(x => x.path === 'lorem.txt');
    eq(crc32(await a.extract(e)), 0xcc0c6d8d);
    eq((await a.extract(a.entries.find(x => x.path === 'a'))).length, 1);
  });
  await test('egg: split_store (3 volumes) extracts, volume order does not matter', async () => {
    const vols = eggVolumes('split_store.vol1.egg');
    eq(vols.length, 2);
    const a = await openEgg(file(EGG, 'split_store.vol1.egg'), { name: 'split_store.vol1.egg', volumes: vols.reverse() });
    eq(a.volumeCount, 3);
    await verifyAll(a, PARTS);
  });
  await test('egg: split (8 volumes, 10 MB deflate) extracts', async () => {
    const vols = eggVolumes('split.vol1.egg');
    eq(vols.length, 7);
    const a = await openEgg(file(EGG, 'split.vol1.egg'), { name: 'split.vol1.egg', volumes: vols });
    await verifyAll(a, [['large_10M.txt', 10485774, 0xdee4d582]]);
  });
  await test('egg: split with a missing part → names the part to add', async () => {
    await throws(() => openEgg(file(EGG, 'split.vol1.egg'), { name: 'split.vol1.egg' }), /다음 조각\(split\.vol2\.egg\)이 필요해요/);
    const some = ['split.vol2.egg', 'split.vol3.egg'].map(f => file(EGG, f));
    await throws(() => openEgg(file(EGG, 'split.vol1.egg'), { name: 'split.vol1.egg', volumes: some }), /split\.vol4\.egg/);
    await throws(() => openEgg(file(EGG, 'split_store.vol2.egg'), { name: 'split_store.vol2.egg' }), /첫 번째 조각\(split_store\.vol1\.egg\)/);
  });
  await test('egg: not an egg / truncated → plain Korean errors', async () => {
    await throws(() => openEgg(new Blob([new TextEncoder().encode('not an egg archive')])), /EGG 파일이 아니에요/);
    const bytes = readFileSync(join(EGG, 'normal.egg'));
    await throws(async () => {
      const a = await openEgg(new Blob([bytes.subarray(0, 2000)]));
      await a.extractMany(a.entries);
    }, /손상/);
  });
  await test('egg: lying sizes stop safely (Deflate/Bzip2/LZMA/AZO, plain and solid)', async () => {
    const cases = [['normal.egg', 'large.txt'], ['optimal.egg', 'large.txt'], ['max.egg', 'large.txt'], ['azo_pe.egg', 'hello.sys'], ['bzip2_big.egg', 'huge.txt']];
    for (const [arc, path] of cases) {
      const a = await openEgg(file(EGG, arc));
      const e = a.entries.find(x => x.path === path);
      e.usize = 1000; e._blocks = [{ ...e._blocks[0], usize: 1000 }, ...e._blocks.slice(1).map(b => ({ ...b, usize: 0 }))];
      await throws(() => a.extract(e), /폭탄|크기|CRC|손상/);
      const b = await openEgg(file(EGG, arc));
      const f = b.entries.find(x => x.path === path);
      f._blocks = [{ ...f._blocks[0], usize: f._blocks[0].usize - 1 }, ...f._blocks.slice(1)];
      await throws(() => b.extract(f), /크기가 맞지 않아요/); // block sizes no longer add up
    }
    const s = await openEgg(file(EGG, 'solid.egg'));
    const r = s.entries.find(x => x.path === 'random.bin');
    r.usize = 10; r._blocks = [{ ...r._blocks[0], usize: r._blocks[0].usize - 4086 }];
    await throws(() => s.extract(r), /폭탄|크기|CRC|손상/);
  });
  await test('egg: forged 4 GB declared size does not allocate it (LZMA/AZO grow lazily)', async () => {
    for (const [arc, path] of [['max.egg', 'large.txt'], ['azo_pe.egg', 'hello.sys']]) {
      const a = await openEgg(file(EGG, arc));
      const e = a.entries.find(x => x.path === path);
      e.usize = 0xFFFFFFFF; e._blocks = [{ ...e._blocks[0], usize: 0xFFFFFFFF }];
      await throws(() => a.extract(e), /LZMA|AZO|폭탄|크기|손상|잘렸/);
    }
  });

  /* Synthetic EGG builder (like unegg's tests/acceptance.rs make_egg). */
  const synth = (entries, { solid = false } = {}) => {
    const b = [];
    const u32 = v => b.push(v & 0xFF, (v >>> 8) & 0xFF, (v >>> 16) & 0xFF, v >>> 24);
    const u16 = v => b.push(v & 0xFF, v >>> 8);
    u32(0x41474745); u16(0x100); u32(0x4444_0001 >>> 0); u32(0);
    if (solid) { u32(0x24E5A060); b.push(0); u16(0); }
    u32(0x08E28222);
    entries.forEach((e, i) => {
      const name = new TextEncoder().encode(e.name);
      u32(0x0A8590E3); u32(e.id ?? i); u32(e.blocks.reduce((n, x) => n + x.length, 0)); u32(0);
      u32(0x0A8591AC);
      if (e.parent != null) { b.push(0x10); u16(name.length + 4); u32(e.parent); } else { b.push(0); u16(name.length); }
      b.push(...name);
      if (e.dir) { u32(0x2C86950B); b.push(0); u16(9); u32(0); u32(0); b.push(0x80); }
      u32(0x08E28222);
      for (const blk of e.blocks) {
        u32(0x02B50C13); b.push(e.method ?? 0, 0); u32(blk.length); u32(blk.length); u32(crc32(blk)); u32(0x08E28222);
        b.push(...blk);
      }
    });
    u32(0x08E28222);
    return new Blob([Uint8Array.from(b)]);
  };
  await test('egg: synthetic multi-block entry, relative paths, unsupported method', async () => {
    const enc = s => new TextEncoder().encode(s);
    const a = await openEgg(synth([
      { name: 'docs', dir: true, blocks: [], id: 7 },
      { name: 'a.txt', parent: 7, blocks: [enc('hello '), enc('world')] },
      { name: 'odd.bin', method: 9, blocks: [enc('x')] },
    ]));
    eq(a.entries.map(e => e.path), ['docs', 'docs/a.txt', 'odd.bin']);
    eq(new TextDecoder().decode(await a.extract(a.entries[1])), 'hello world');
    await throws(() => a.extract(a.entries[2]), /지원하지 않는 EGG 압축 방식/);
    const s2 = await openEgg(synth([{ name: 'a', blocks: [enc('ab'), enc('cd')] }, { name: 'b', blocks: [enc('ef')] }], { solid: true }));
    eq(new TextDecoder().decode(await s2.extract(s2.entries[1])), 'ef');
  });
  await test('egg: slash-heavy parent names stay fast (no regex backtracking)', async () => {
    const t = Date.now();
    const kids = Array.from({ length: 200 }, (_, i) => ({ name: `k${i}`, id: 100 + i, parent: 1, blocks: [] }));
    const a = await openEgg(synth([{ name: '/'.repeat(30000) + 'x' + '/'.repeat(2000), id: 1, dir: true, blocks: [] }, ...kids]));
    ok(a.entries[1].path.endsWith('x/k0'), `joined: ${a.entries[1].path.slice(-20)} ${a.entries.length}`);
    ok(Date.now() - t < 3000, 'fast');
  });
  await test('egg/alz: password given at open is used by extract()', async () => {
    const a = await openEgg(file(EGG, 'aes128.egg'), { password: PW });
    eq(crc32(await a.extract(a.entries.find(e => e.path === 'hello.txt'))), 0x1b239eb9);
    const z = await openAlz(file(ALZ, 'zip20.alz'), { password: PW });
    eq(crc32(await z.extract(z.entries.find(e => e.path === 'hello.txt'))), 0x1b239eb9);
  });

  /* ───────────── ALZ: every upstream sample ───────────── */
  const ALZ_CASES = [
    ['store.alz', null, SOURCE, ['large.txt', 'Store']],
    ['normal.alz', null, SOURCE, ['large.txt', 'Deflate']],
    ['low.alz', null, SOURCE, ['binary.bin', 'Deflate']],
    ['zip20.alz', PW, SOURCE, ['subdir/nested/deep.txt', 'Deflate']],
    ['bzip2.alz', null, [['a.txt', 2340, 0xcf5af352], ['b.txt', 2160, 0x7b6217fe]], ['a.txt', 'Bzip2']],
    ['bzip2_dlz.alz', null, [['text.txt', 3600, 0x2c19aec0]], ['text.txt', 'Bzip2']],
    ['deflate_empty.alz', null, FIVE, ['text.txt', 'Deflate']],
    ['deflate_pure.alz', null, [['text.txt', 9000, 0x1859c604]], ['text.txt', 'Deflate']],
    ['enc_deflate.alz', PW, AB, ['a.txt', 'Deflate']],
    ['enc_store.alz', PW, [['text.txt', 3600, 0x2c19aec0]], ['text.txt', 'Store']],
    ['store_empty.alz', null, FIVE, ['text.txt', 'Store']],
    ['store_old.alz', null, [['text.txt', 3600, 0x2c19aec0]], ['text.txt', 'Store']],
    ['dir_tree.alz', null, [
      ['work/tree/top.txt', 10, 0xfb2ea7cf], ['work/tree/sub/one.txt', 8, 0xd874ffc9],
      ['work/tree/sub/deeper/two.txt', 8, 0xf359ac0a], ['work/tree/sub/deeper/deepest/three.txt', 16, 0x75ec5dfb],
    ], null],
  ];
  const alzVolumes = main => {
    const stem = main.replace(/\.alz$/, '');
    return readdirSync(ALZ).filter(f => new RegExp(`^${stem}\\.a\\d\\d$`).test(f)).sort().map(f => file(ALZ, f));
  };
  for (const [arc, pw, expected, method] of ALZ_CASES) {
    await test(`alz: ${arc} lists + extracts with upstream sizes/CRCs`, async () => {
      const a = await openAlz(file(ALZ, arc), { name: arc });
      eq(a.type, 'alz');
      eq(a.encrypted, !!pw, 'encrypted flag');
      await verifyAll(a, expected, pw ?? undefined);
      if (method) eq(a.entries.find(e => e.path === method[0]).method, method[1], 'method');
    });
  }
  for (const [arc] of ALZ_CASES.filter(c => c[1])) {
    await test(`alz: ${arc} password missing / wrong → PasswordError`, async () => {
      const a = await openAlz(file(ALZ, arc), { name: arc });
      const e = a.entries.find(x => x.encrypted && x.usize > 0);
      await pwFails(() => a.extract(e), /암호가 필요해요/);
      await pwFails(() => a.extract(e, { password: 'wrong' }), /암호가 틀렸어요/);
      await pwFails(() => a.extractMany(a.entries, { password: '0000' }), /암호가 틀렸어요/);
    });
  }
  await test('alz: standalone directory entry listed as a directory', async () => {
    const a = await openAlz(file(ALZ, 'dir_tree.alz'));
    const d = a.entries.find(e => e.path === 'work/tree/empty_folder');
    ok(d && d.isDir, 'dir entry');
    eq((await a.extract(d)).length, 0);
  });
  await test('alz: Korean names incl. UHC 뷁, DOS mtime parsed', async () => {
    const a = await openAlz(file(ALZ, 'store.alz'));
    ok(a.entries.some(e => e.path === '뷁테스트.txt' && e.encoding === 'cp949'), '뷁 via CP949');
    ok(a.entries.every(e => e.mtime instanceof Date && e.mtime.getFullYear() >= 2000), 'mtime');
  });
  await test('alz: split_store (.alz + .a00 + .a01) and split (.a00–.a06, 10 MB)', async () => {
    const s = await openAlz(file(ALZ, 'split_store.alz'), { name: 'split_store.alz', volumes: alzVolumes('split_store.alz') });
    await verifyAll(s, PARTS);
    const v = alzVolumes('split.alz');
    eq(v.length, 7);
    const a = await openAlz(file(ALZ, 'split.alz'), { name: 'split.alz', volumes: v });
    eq(a.entries.length, 10);
    const expected = SOURCE.filter(x => x[0] !== 'large.txt').concat([['large.txt', 10_485_774, 0xdee4d582]]);
    await verifyAll(a, expected);
  });
  await test('alz: split with a missing part → names the part to add', async () => {
    await throws(() => openAlz(file(ALZ, 'split.alz'), { name: 'split.alz' }), /다음 조각\(split\.a00\)이 필요해요/);
    const some = alzVolumes('split.alz').slice(0, 2);
    await throws(() => openAlz(file(ALZ, 'split.alz'), { name: 'split.alz', volumes: some }), /split\.a02/);
  });
  await test('alz: not an alz / truncated → plain Korean errors', async () => {
    await throws(() => openAlz(new Blob([new TextEncoder().encode('not an alz archive')])), /ALZ 파일이 아니에요/);
    const bytes = readFileSync(join(ALZ, 'normal.alz'));
    await throws(() => openAlz(new Blob([bytes.subarray(0, 3000)]), { name: 'cut.alz' }), /잘렸|손상/);
  });
  await test('alz: lying sizes stop safely (Store/Deflate/ALZ-bzip2)', async () => {
    for (const [arc, path] of [['normal.alz', 'large.txt'], ['bzip2.alz', 'a.txt'], ['store.alz', 'large.txt']]) {
      const a = await openAlz(file(ALZ, arc));
      const e = a.entries.find(x => x.path === path);
      e.usize = 100;
      await throws(() => a.extract(e), /폭탄|크기|CRC/);
    }
  });

  /* ───────────── codecs on their own ───────────── */
  await test('azo: libazo samples (aaa, GPL text, bandizip32.exe with x86 filter)', async () => {
    const aaa = azoDecompress(readFileSync(join(AZO, 'aaa.txt.azo')), 100);
    eq([aaa.length, crc32(aaa), aaa.every(b => b === 0x61)], [100, 0xAF707A64, true]);
    const gpl = azoDecompress(readFileSync(join(AZO, 'gpl.txt.azo')));
    eq([gpl.length, crc32(gpl)], [36388, 0xA2930E54]);
    ok(new TextDecoder().decode(gpl).startsWith('                    GNU GENERAL PUBLIC LICENSE'), 'GPL text');
    const exe = readFileSync(join(AZO, 'bandizip32.exe.azo'));
    eq(exe[1] & 1, 1, 'x86 filter flag set');
    const out = azoDecompress(exe, 2242424);
    eq([out.length, crc32(out), out[0], out[1]], [2242424, 0x6F342184, 0x4D, 0x5A]);
  });
  await test('azo: limits and malformed streams (libazo decompress.rs cases)', async () => {
    await throws(async () => azoDecompress(readFileSync(join(AZO, 'gpl.txt.azo')), 36387), /폭탄/);
    await throws(async () => azoDecompress(new Uint8Array(0)), /짧아요/);
    await throws(async () => azoDecompress(Uint8Array.of(0x32, 0, ...new Array(12).fill(0))), /버전/);
    await throws(async () => azoDecompress(Uint8Array.of(0x31, 0, 0, 0, 0, 0)), /잘렸/);
    eq(azoDecompress(Uint8Array.of(0x31, 0, ...new Array(12).fill(0))).length, 0);
    await throws(async () => azoDecompress(Uint8Array.of(0x31, 0, 0, 0, 0, 100, 0, 0, 0, 50, 0, 0, 0, 0)), /검사값/);
    // Trailing garbage inside a block must be rejected (libazo decode.rs).
    const g = readFileSync(join(AZO, 'gpl.txt.azo'));
    const bs = g.readUInt32BE(2), cs = g.readUInt32BE(6);
    const pad = Buffer.alloc(14 + cs + 8 + 12);
    pad[0] = 0x31; pad.writeUInt32BE(bs, 2); pad.writeUInt32BE(cs + 8, 6); pad.writeUInt32BE((bs ^ (cs + 8)) >>> 0, 10);
    g.copy(pad, 14, 14, 14 + cs);
    await throws(async () => azoDecompress(pad), /남는 데이터|손상/);
    // Every truncation of aaa.txt.azo fails cleanly, never hangs.
    const aaa = readFileSync(join(AZO, 'aaa.txt.azo'));
    for (let cut = 0; cut < aaa.length; cut++) await throws(async () => azoDecompress(aaa.subarray(0, cut)));
    const buf = Uint8Array.of(0xE8, 0x10, 0, 0, 0);
    x86Filter(buf);
    eq([...buf], [0xE8, 0x10, 0, 0, 0], 'x86 filter at offset 0');
  });
  await test('bzip2: ALZ DLZ framing (unalz unit vector) + limit', async () => {
    const alz = Uint8Array.of(0x44, 0x4c, 0x5a, 0x01, 0x00, 0x00, 0x03, 0x23, 0x00, 0x80, 0x00, 0x0c, 0x89, 0x21, 0x00, 0x40, 0x00, 0x44, 0x06, 0x69, 0x08, 0x60, 0x43, 0x6d, 0x02, 0xa8, 0x4f, 0x44, 0x4c, 0x5a, 0x02);
    eq(new TextDecoder().decode(unalzBzip2(alz)), 'hello world');
    await throws(async () => unalzBzip2(alz, 5), /폭탄/);
    await throws(async () => unalzBzip2(alz.subarray(0, 20)), /잘렸|손상/);
  });
  await test('bzip2: standard stream from an EGG block decodes; corrupt bytes fail CRC', async () => {
    const a = await openEgg(file(EGG, 'bzip2_big.egg'));
    const b = a.entries[0]._blocks[0];
    const raw = new Uint8Array(readFileSync(join(EGG, 'bzip2_big.egg'))).slice(b.pos, b.pos + b.csize);
    eq(String.fromCharCode(...raw.subarray(0, 3)), 'BZh');
    eq(crc32(bunzip2(raw, b.usize)), b.crc);
    await throws(async () => bunzip2(raw, b.usize - 1), /폭탄/);
    const bad = raw.slice(); bad[bad.length >> 1] ^= 0x55;
    await throws(async () => bunzip2(bad, b.usize));
    await throws(async () => bunzip2(new TextEncoder().encode('not bzip2')), /bzip2 형식이 아니에요/);
  });
  await test('lzma: EGG block decodes via raw decoder; size mismatch detected', async () => {
    const a = await openEgg(file(EGG, 'max.egg'));
    const e = a.entries.find(x => x.path === 'large.txt');
    const b = e._blocks[0];
    const raw = new Uint8Array(readFileSync(join(EGG, 'max.egg'))).slice(b.pos, b.pos + b.csize);
    eq(crc32(lzmaDecode(raw.subarray(4, 9), raw, b.usize, 9)), b.crc);
    await throws(async () => lzmaDecode(raw.subarray(4, 9), raw.subarray(0, 200), b.usize, 9), /LZMA/);
  });
  await test('lea: KS X 3246 test vectors (128/192/256)', async () => {
    const k = '0f1e2d3c4b5a69788796a5b4c3d2e1f0';
    const enc = (key, pt) => toHex(leaEncryptBlock(leaRoundKeys(hex(key)), hex(pt), new Uint8Array(16)));
    eq(enc(k, '101112131415161718191a1b1c1d1e1f'), '9fc84e3528c6c6185532c7a704648bfd');
    eq(enc(k + 'f0e1d2c3b4a59687', '202122232425262728292a2b2c2d2e2f'), '6fb95e325aad1b878cdcf5357674c6f2');
    eq(enc(k + 'f0e1d2c3b4a5968778695a4b3c2d1e0f', '303132333435363738393a3b3c3d3e3f'), 'd651aff647b189c13a8900ca27f9e197');
  });
  await test('aes: FIPS-197 vectors + agrees with WebCrypto AES-CTR keystream', async () => {
    const pt = '00112233445566778899aabbccddeeff';
    eq(toHex(aesEncryptBlock(aesExpandKey(hex('000102030405060708090a0b0c0d0e0f')), hex(pt), new Uint8Array(16))), '69c4e0d86a7b0430d8cdb78070b4c55a');
    const k256 = hex('000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f');
    eq(toHex(aesEncryptBlock(aesExpandKey(k256), hex(pt), new Uint8Array(16))), '8ea2b7ca516745bfeafc49904b496089');
    const ck = await crypto.subtle.importKey('raw', k256, 'AES-CTR', false, ['encrypt']);
    const counter = hex('0100000000000000000000000000ff00');
    const ks = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-CTR', counter, length: 64 }, ck, new Uint8Array(16)));
    eq(toHex(aesEncryptBlock(aesExpandKey(k256), counter, new Uint8Array(16))), toHex(ks));
  });
}
