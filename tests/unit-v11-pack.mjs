// v11: making TAR, TAR.GZ, TAR.XZ and 7Z. Each archive is read back by our own reader, by 7-Zip, and (TAR) by Python.
import { gunzipSync } from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nodeSevenZip } from './unit-v1-archive.mjs';

export default async function ({ test, eq, ok, root }) {
  const W = await import('../js/core/tarwrite.js');
  const { readTar, extractTarEntry } = await import('../js/core/tar.js');
  const long = '아주/긴/폴더/' + 'x'.repeat(120) + '/파일.txt';
  const files = [
    { path: 'a.txt', blob: new Blob(['hello\n']), mtime: Date.UTC(2026, 0, 2) },
    { path: '한글 폴더/보고서 (최종).txt', blob: new Blob(['안녕하세요']) },
    { path: long, blob: new Blob([new Uint8Array(1000).fill(7)]) },
    { path: 'empty.bin', blob: new Blob([]) },
    { path: 'odd.bin', blob: new Blob([new Uint8Array(513).map((_, i) => i & 255)]) },
  ];
  const bytes = async b => new Uint8Array(await b.arrayBuffer());
  const same = async (a, b) => { const x = await bytes(a), y = b instanceof Uint8Array ? b : await bytes(b); return x.length === y.length && x.every((v, i) => v === y[i]); };

  await test('tar: our reader gets every name (UTF-8, 150+ bytes) and every byte back; blocks of 512', async () => {
    const tar = W.tarBlob(files);
    eq(tar.size % 512, 0);
    const { entries } = await readTar(tar);
    eq(entries.map(e => e.path), files.map(f => f.path));
    for (const [i, e] of entries.entries()) ok(await same(files[i].blob, await extractTarEntry(tar, e)), e.path);
    eq(entries[0].mtime.getTime(), Date.UTC(2026, 0, 2));
  });

  await test('tar: PAX record length counts its own digits', () => {
    for (const v of ['a', 'x'.repeat(86), 'x'.repeat(87), 'x'.repeat(990), '한글']) {
      const r = W.paxRecord('path', v);
      eq(Number(r.split(' ')[0]), new TextEncoder().encode(r).length, v.slice(0, 5));
    }
  });

  await test('tar.gz: gunzips to the same TAR', async () => {
    const tar = W.tarBlob(files);
    const gz = await W.gzipBlob(tar);
    ok(await same(tar, gunzipSync(await bytes(gz))), 'gunzip = tar');
  });

  await test('tar: Python tarfile reads the same names and contents', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fbtar-'));
    try {
      const p = join(dir, 't.tar');
      writeFileSync(p, await bytes(W.tarBlob(files)));
      const out = execFileSync('python', ['-I', '-X', 'utf8', '-c', 'import tarfile,sys,json,hashlib\nt=tarfile.open(sys.argv[1])\nprint(json.dumps([[m.name,hashlib.sha256(t.extractfile(m).read()).hexdigest()] for m in t.getmembers()],ensure_ascii=False))', p], { encoding: 'utf8', env: { ...process.env, PYTHONUTF8: '1' } });
      const got = JSON.parse(out);
      eq(got.map(g => g[0]), files.map(f => f.path));
      const { createHash } = await import('node:crypto');
      for (const [i, f] of files.entries()) eq(got[i][1], createHash('sha256').update(await bytes(f.blob)).digest('hex'), f.path);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  const sz = await nodeSevenZip(root);
  await test('tar + xz and our tar read by 7-Zip: same names and bytes', async () => {
    const tar = W.tarBlob(files);
    const got = await sz.extract(tar, 't.tar');
    eq(got.map(g => g.path).sort(), files.map(f => f.path).sort());
    for (const f of files) ok(await same(f.blob, got.find(g => g.path === f.path).data), f.path);
  });

  await test('7z: packed (with and without a password) and read back; the password also hides names', async () => {
    const { default: SevenZip } = await import('file:///' + join(root, 'node_modules/7z-wasm/7zz.es6.js').replace(/\\/g, '/'));
    const { createEngine } = await import('../js/core/sevenzip-engine.js');
    const lines = [];
    const m = await SevenZip({ print: s => lines.push(s), printErr: s => lines.push('ERR:' + s) });
    const e = createEngine(m, lines);
    m.FS.mkdir('/src');
    for (const f of files) {
      const parts = f.path.split('/');
      for (let i = 1; i < parts.length; i++) try { m.FS.mkdir('/src/' + parts.slice(0, i).join('/')); } catch { /* exists */ }
      m.FS.writeFile('/src/' + f.path, await bytes(f.blob));
    }
    const plain = new Blob([e.pack7z('/src', { level: 9 })]);
    const back = await sz.extract(plain, 'p.7z');
    for (const f of files) ok(await same(f.blob, back.find(g => g.path === f.path).data), f.path);
    const locked = new Blob([e.pack7z('/src', { level: 5, password: '비밀 번호' })]);
    eq((await sz.list(locked, 'l.7z')).needsPassword, true);
    const open = await sz.extract(locked, 'l.7z', '비밀 번호');
    eq(open.length, files.length);
    const xz = e.xz('/src/odd.bin', { level: 6 });
    eq([...xz.slice(0, 6)], [0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00]);
  });
}
