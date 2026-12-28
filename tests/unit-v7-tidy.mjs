// v7: text difference and duplicate finding (no browser needed).
export default async function ({ test, eq, ok }) {
  const D = await import('../js/core/diff.js');
  const U = await import('../js/core/dupes.js');

  // apply an edit script: keep '=' and '+', drop '-' → must give b; keep '=' and '-' → must give a
  const sides = runs => ({
    a: runs.filter(r => r.op !== '+').flatMap(r => r.items),
    b: runs.filter(r => r.op !== '-').flatMap(r => r.items),
  });

  await test('diff: edit scripts rebuild both sides, and are minimal on small cases (random check)', async () => {
    let seed = 7;
    const rnd = n => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return seed % n; };
    // brute-force LCS length to check minimality
    const lcs = (a, b) => {
      const t = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
      for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) t[i][j] = a[i - 1] === b[j - 1] ? t[i - 1][j - 1] + 1 : Math.max(t[i - 1][j], t[i][j - 1]);
      return t[a.length][b.length];
    };
    for (let k = 0; k < 400; k++) {
      const a = Array.from({ length: rnd(14) }, () => rnd(4)), b = Array.from({ length: rnd(14) }, () => rnd(4));
      const runs = D.diffArrays(a, b);
      eq(sides(runs), { a, b }, `case ${k}: ${a} / ${b}`);
      const kept = runs.filter(r => r.op === '=').reduce((s, r) => s + r.items.length, 0);
      eq(kept, lcs(a, b), `case ${k}: minimal`);
    }
  });

  await test('diff: a too-different pair still gives a correct (if plain) script', async () => {
    const a = Array.from({ length: 300 }, (_, i) => i), b = Array.from({ length: 300 }, (_, i) => i + 1000);
    const runs = D.diffArrays(a, b, { maxD: 50 });
    eq(sides(runs), { a, b });
  });

  await test('diff: lines are paired as changes, with the changed characters marked', async () => {
    const A = '제목: 탐구 보고서\n1. 서론\n실험은 3회 반복했다.\n결론은 없다.\n';
    const B = '제목: 탐구 보고서\n1. 서론\n실험은 5회 반복했다.\n새 문단이 들어감\n결론은 없다.\n';
    const r = D.diffText(A, B);
    eq(r.stats, { same: 3, added: 1, removed: 0, changed: 1 });
    const ch = r.rows.find(x => x.type === 'change');
    eq([ch.an, ch.bn], [3, 3]);
    eq(ch.parts, [{ op: '=', text: '실험은 ' }, { op: '-', text: '3' }, { op: '+', text: '5' }, { op: '=', text: '회 반복했다.' }]);
    eq(r.rows.find(x => x.type === 'add').b, '새 문단이 들어감');
  });

  await test('diff: unlike lines are a delete plus an add; spacing can be ignored; CRLF and NFD are the same text', async () => {
    const r = D.diffText('사과\n바나나\n', '사과\n완전히 다른 문장입니다\n');
    eq(r.stats, { same: 1, added: 1, removed: 1, changed: 0 });
    eq(D.diffText('a  b\n', 'a b \n', { ignoreSpace: true }).stats.same, 1);
    eq(D.diffText('a  b\n', 'a b \n').stats.changed, 1);
    eq(D.diffText('한글\r\n두줄\r\n', '한글\n두줄\n'.normalize('NFD')).stats, { same: 2, added: 0, removed: 0, changed: 0 });
  });

  await test('diff: a line inserted right above an edit does not hide the edit', async () => {
    const r = D.diffText('a\n실험은 3회\nz\n', 'a\n새 줄\n실험은 5회\nz\n');
    eq(r.rows.filter(x => x.type !== 'same').map(x => x.type), ['add', 'change']);
    eq(r.rows.find(x => x.type === 'change').parts.filter(p => p.op !== '=').map(p => p.text), ['3', '5']);
  });

  await test('diff: CRLF and NFD do not leak into changed lines; truncation is reported', async () => {
    const r = D.diffText('가나다 1\r\n끝\r\n', '가나다 2\n끝\n'.normalize('NFD'));
    const ch = r.rows.find(x => x.type === 'change');
    ok(ch && !ch.a.includes('\r') && ch.b === '가나다 2', JSON.stringify(ch));
    eq(ch.parts.filter(p => p.op !== '=').map(p => p.text), ['1', '2']);
    const big = Array.from({ length: 12 }, (_, i) => `l${i}`).join('\n');
    const tr = D.diffText(big, big.replace('l11', 'x'), { maxLines: 10 });
    eq([tr.truncated, tr.stats.changed + tr.stats.added + tr.stats.removed], [true, 0]);
    ok(D.diffReport(tr, 'a', 'b').includes('only the first 50,000 lines'));
  });

  await test('diff: every changed block is one delete run then one add run', async () => {
    let seed = 3;
    const rnd = n => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return seed % n; };
    for (let k = 0; k < 300; k++) {
      const runs = D.diffArrays(Array.from({ length: rnd(12) }, () => rnd(3)), Array.from({ length: rnd(12) }, () => rnd(3)));
      for (let i = 1; i < runs.length; i++) {
        ok(!(runs[i].op === runs[i - 1].op), 'no two runs of a kind in a row');
        ok(!(runs[i].op === '-' && runs[i - 1].op === '+'), 'never + then -');
      }
    }
  });

  await test('diff: report lists changes with line numbers and context', async () => {
    const r = D.diffText('1\n2\n3\n4\n5\n6\n7\n8\n', '1\n2\n3\n4\n5\n6\n7\nX\n');
    const rep = D.diffReport(r, 'a.txt', 'b.txt');
    ok(rep.startsWith('--- a.txt\n+++ b.txt\n'), rep);
    ok(rep.includes('- 8     8') && rep.includes('+    8  X'), rep);
    ok(rep.includes('…') && !rep.includes('  1:1  1'), 'far lines are left out');
  });

  await test('diff: 5,000-line documents compare quickly', async () => {
    const A = Array.from({ length: 5000 }, (_, i) => `줄 ${i} 내용`).join('\n');
    const B = A.replace('줄 2500 내용', '줄 2500 고친 내용').replace('줄 10 내용\n', '');
    const t0 = performance.now();
    const r = D.diffText(A, B);
    ok(performance.now() - t0 < 2000, `${performance.now() - t0} ms`);
    eq([r.stats.changed, r.stats.removed, r.stats.added], [1, 1, 0]);
  });

  // ── duplicates ──
  const ent = (key, bytes) => { const blob = new Blob([bytes]); return { key, path: key, size: blob.size, file: async () => blob }; };
  const bytes = (n, fill, tail = null) => { const b = new Uint8Array(n).fill(fill); if (tail != null) b[n - 1] = tail; return b; };

  await test('dupes: same content found whatever the name; same size or same start is not enough', async () => {
    const big = 200 * 1024;
    const files = [
      ent('a.jpg', bytes(1000, 1)), ent('a (1).jpg', bytes(1000, 1)), ent('copy/a.jpg', bytes(1000, 1)),
      ent('b.bin', bytes(1000, 2)),                       // same size, other content
      ent('big1', bytes(big, 3, 9)), ent('big2', bytes(big, 3, 7)), // same first 64 KB, differ at the end
      ent('big3', bytes(big, 3, 9)),
      ent('empty1', new Uint8Array(0)), ent('empty2', new Uint8Array(0)),
      ent('lonely', bytes(5, 5)),
    ];
    const r = await U.findDuplicates(files);
    const keys = r.groups.map(g => g.entries.map(e => e.key).sort());
    eq(keys, [['big1', 'big3'], ['a (1).jpg', 'a.jpg', 'copy/a.jpg']], 'biggest waste first');
    eq(r.wasted, big + 2 * 1000);
  });

  await test('dupes: piece hashing over 8 MB still tells files apart by their last byte', async () => {
    const n = 8 * 1024 * 1024 + 10;
    const r = await U.findDuplicates([ent('x', bytes(n, 0, 1)), ent('y', bytes(n, 0, 2)), ent('z', bytes(n, 0, 1))]);
    eq(r.groups.map(g => g.entries.map(e => e.key)), [['x', 'z']]);
    ok(r.groups[0].hash.startsWith('p'), 'piece hash marked');
    const small = await U.contentHash(new Blob(['abc']));
    eq(small, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad', 'plain SHA-256 for small files');
  });

  await test('dupes: an unreadable file is skipped and counted, not fatal', async () => {
    const bad = { key: 'locked', path: 'locked', size: 10, file: async () => { throw new Error('locked'); } };
    const r = await U.findDuplicates([ent('a', bytes(10, 1)), ent('b', bytes(10, 1)), bad]);
    eq([r.groups.length, r.skipped], [1, 1]);
    eq([U.looksLikeCopy('x/사진 (1).jpg'), U.looksLikeCopy('x/보고서 - 복사본.hwp'), U.looksLikeCopy('a - Copy.txt'), U.looksLikeCopy('프로젝트/README.md'), U.looksLikeCopy('2024 (1)/a.txt')], [true, true, true, false, false]);
    eq(['IMG_0001.jpg', 'scan_2024.pdf', 'KakaoTalk_20241228_153000.jpg', 'copy-config.js'].map(U.looksLikeCopy), [false, false, false, false], 'ordinary names');
    const g = [{ path: 'album/IMG_0001.jpg' }, { path: 'backup/IMG_0001.jpg' }, { path: 'a/사진 (1).jpg' }, { path: 'b/사진.jpg' }, { path: 'c/보고서 - 복사본.hwp' }];
    eq(g.map(e => U.isCopyIn(e, g)), [false, false, true, false, false], 'ticked only next to its original name');
    const g2 = [{ path: 'a.txt' }, { path: 'a - Copy (2).txt' }, { path: 'b/a - 복사본 (3).txt' }];
    eq(g2.map(e => U.isCopyIn(e, g2)), [false, true, true]);
  });

  await test('dupes: stopping works; keeper prefers the plain, short, old name', async () => {
    const ctrl = new AbortController(); ctrl.abort();
    let err = null;
    try { await U.findDuplicates([ent('a', bytes(10, 1)), ent('b', bytes(10, 1))], { signal: ctrl.signal }); } catch (e) { err = e; }
    eq(err?.name, 'AbortError');
    const k = U.pickKeeper([{ path: 'x/사진 (1).jpg', lastModified: 1 }, { path: 'x/사진 - 복사본.jpg', lastModified: 0 }, { path: 'x/deep/사진.jpg', lastModified: 5 }, { path: 'x/사진.jpg', lastModified: 9 }]);
    eq(k.path, 'x/사진.jpg');
  });
}
