// v1: every archive type through the one openArchive() interface (7-Zip WASM in MEMFS for Node).
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

export async function nodeSevenZip(root) {
  const { default: SevenZip } = await import('file:///' + join(root, 'node_modules/7z-wasm/7zz.es6.js').replace(/\\/g, '/'));
  const { createEngine } = await import('../js/core/sevenzip-engine.js');
  const lines = [];
  let sz, engine;
  const fresh = async () => {
    sz = await SevenZip({ print: s => lines.push(s), printErr: s => lines.push('ERR:' + s) });
    sz.FS.mkdir('/in');
    engine = createEngine(sz, lines);
  };
  await fresh();
  const put = async (blob, name) => {
    if (engine.state.crashed) await fresh();
    const p = `/in/${name.split('/').pop()}`;
    sz.FS.writeFile(p, new Uint8Array(await blob.arrayBuffer()));
    return p;
  };
  return {
    async list(blob, name, pw) { return engine.list(await put(blob, name), pw); },
    async extract(blob, name, pw, paths) { return engine.extract(await put(blob, name), pw, paths); },
  };
}

export default async function ({ test, eq, ok, throws, blobOf, root }) {
  const A = await import('../js/core/archive.js');
  const { detect } = await import('../js/core/detect.js');
  A.setSevenZip(await nodeSevenZip(root));
  const open = async (file, opt = {}) => A.openArchive(blobOf(file), await detect(blobOf(file), file), { name: file, ...opt });
  const txt = d => new TextDecoder().decode(d);

  await test('archive: 7z list + extract all (Hangul path)', async () => {
    const a = await open('sample.7z');
    eq(a.entries.filter(e => !e.isDir).map(e => e.path).sort(), ['x.txt', '폴더/한글.txt']);
    const m = await a.extractMany(a.entries);
    const e = a.entries.find(x => x.path === '폴더/한글.txt');
    ok(txt(m.get(e)).startsWith('안녕하세요'), 'content');
  });
  await test('archive: 7z extract a single entry', async () => {
    const a = await open('sample.7z');
    eq(txt(await a.extract(a.entries.find(x => x.path === 'x.txt'))), 'x');
  });
  await test('archive: rar4 / rar5 / unicode rar', async () => {
    eq((await open('sample-rar4.rar')).entries.filter(e => !e.isDir).map(e => e.path).sort(), ['test.txt', 'testdir/test.txt', 'testlink']);
    const r5 = await open('sample-rar5.rar');
    eq((await r5.extract(r5.entries[0])).length, 1200);
    const u = await open('sample-rar-unicode.rar');
    ok(u.entries.some(e => e.path.includes('漢字長いファイル名')), 'unicode names');
  });
  await test('archive: encrypted 7z needs password, wrong fails, right works', async () => {
    const a = await open('sample-7z-encrypted-12345678.7z');
    ok(a.encrypted, 'encrypted flag');
    await throws(() => a.extract(a.entries[0]), /암호/);
    await throws(() => a.extract(a.entries[0], { password: 'nope' }), /암호/);
    eq((await a.extract(a.entries[0], { password: '12345678' })).length, 4);
  });
  await test('archive: header-encrypted 7z asks for password before listing', async () => {
    await throws(() => open('sample-7z-enc-header-12345678.7z'), /암호/);
    await throws(() => open('sample-7z-enc-header-12345678.7z', { password: 'wrong' }), /암호/);
    const a = await open('sample-7z-enc-header-12345678.7z', { password: '12345678' });
    ok(a.entries.length > 0, 'listed with password');
  });
  await test('archive: AES-256 zip goes through 7-Zip (password)', async () => {
    const a = await open('sample-zip-aes256-password.zip');
    const e = a.entries.find(x => !x.isDir);
    ok(e.aes, 'aes detected');
    await throws(() => a.extract(e), /암호/);
    ok((await a.extract(e, { password: 'password' })).length > 0, 'decrypted');
  });
  await test('archive: bzip2-method zip via 7-Zip', async () => {
    if (!existsSync(join(root, 'samples/generated/sample-zip-bzip2.zip'))) throw new Error('missing sample');
    const a = await open('sample-zip-bzip2.zip');
    const files = a.entries.filter(e => !e.isDir);
    const m = await a.extractMany(files);
    ok(files.every(e => m.get(e).length === e.usize), 'all sizes match');
  });
  await test('archive: tar.gz / tar.bz2 / tar.xz all open as tar', async () => {
    for (const f of ['sample.tar.gz', 'sample.tar.bz2', 'sample.tar.xz']) {
      const a = await open(f);
      ok(a.type.startsWith('tar'), `${f} type ${a.type}`);
      ok(a.entries.some(e => e.path.endsWith('.txt')), `${f} entries`);
    }
  });
  await test('archive: single .gz keeps original name', async () => {
    const a = await open('메모.txt.gz');
    eq(a.entries[0].path, '메모.txt');
    ok(txt(await a.extract(a.entries[0])).startsWith('안녕하세요'));
  });
  await test('archive: single .bz2 (7-Zip)', async () => {
    const a = await open('single.txt.bz2');
    eq(a.entries.length, 1);
    ok(txt(await a.extract(a.entries[0])).startsWith('압축 테스트'));
  });
  await test('archive: cab', async () => {
    const a = await open('sample.cab');
    ok(a.entries.some(e => e.path === 'dir1/file1'), 'cab entries');
  });
  await test('archive: CP949 zip through openArchive keeps repaired names', async () => {
    const a = await open('zip-cp949.zip');
    eq(a.entries.map(e => e.path), ['수행평가.txt', '사진/졸업앨범.txt', '뷁똠.txt']);
  });
  await test('archive: garbage named .7z → clear error', async () => {
    await throws(() => A.openArchive(blobOf('img.png'), { ext: '7z' }, { name: 'x.7z' }), /열 수 없|손상|못/);
  });
}
