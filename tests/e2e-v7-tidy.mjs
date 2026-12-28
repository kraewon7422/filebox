// v7: duplicate finder (workbench and folder) and document compare, end to end.
// The folder picker is stood in for by a private browser folder (OPFS): same API, so the real delete code runs.
import { join } from 'node:path';
import { writeFileSync, mkdirSync } from 'node:fs';
import { openApp, upload, shot, overflowScan, S, OUT } from './lib.mjs';

export default async function ({ browser, test, eq, ok }) {
  const dir = join(OUT, 'v7-files');
  mkdirSync(dir, { recursive: true });
  const put = (name, data) => { writeFileSync(join(dir, name), data); return join(dir, name); };
  const same = 'same content, different names\n'.repeat(50);
  const files = [put('메모.txt', same), put('메모 (1).txt', same), put('memo-copy.txt', same), put('other.txt', same.replace('same', 'SAME'))];
  const v1 = put('보고서_최종.txt', '제목: 탐구 보고서\n1. 서론\n실험은 3회 반복했다.\n2. 방법\n결론은 없다.\n');
  const v2 = put('보고서_진짜최종.txt', '제목: 탐구 보고서\n1. 서론\n실험은 5회 반복했다.\n2. 방법\n새로 넣은 문단\n결론은 없다.\n');

  const page = await openApp(browser, { width: 1440, height: 900 });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  const ids = names => page.evaluate(ns => ns.map(n => [...window.filebox.state.items].reverse().find(i => i.name === n).id), names);
  const clickText = (sel, text) => page.$$eval(sel, (bs, tx) => { const b = bs.find(x => x.textContent.includes(tx)); if (!b) throw new Error(`no ${tx}`); b.click(); }, text);

  try {
    await test('v7 dupes: nothing chosen, the tool still opens (it can scan a folder)', async () => {
      await page.evaluate(() => window.filebox.select([]));
      await page.click('.tool[data-op="dupes"]');
      await page.waitForSelector('#sheet[open] #dupeFolder');
      ok(await page.$eval('#dupeWork', b => b.disabled), 'no workbench files yet');
      await page.keyboard.press('Escape');
    });

    await test('v7 dupes on the workbench: 3 copies found, the plain name kept, 2 removed from the list', async () => {
      await upload(page, files);
      await page.evaluate(ids => window.filebox.select(ids), await ids(files.map(f => f.split(/[\\/]/).pop())));
      await page.click('.tool[data-op="dupes"]');
      await page.waitForSelector('#dupeWork:not([disabled])');
      await page.click('#dupeWork');
      await page.waitForSelector('.dupe-group');
      const g = await page.$$eval('.dupe-group li', lis => lis.map(li => [li.querySelector('.dupe-path').textContent, li.querySelector('input').checked]));
      eq(g.sort(), [['memo-copy.txt', true], ['메모 (1).txt', true], ['메모.txt', false]]);
      ok(await page.$eval('#progress', e => e.hidden), 'no bar left under the sheet');
      await shot(page, 'v7-desk-dupes');
      eq(await overflowScan(page), []);
      const before = await page.evaluate(() => window.filebox.state.items.length);
      await page.click('#dupeAct');
      eq(await page.evaluate(() => window.filebox.state.items.length), before - 2);
      ok(await page.evaluate(() => window.filebox.state.items.some(i => i.name === '메모.txt') && window.filebox.state.items.some(i => i.name === 'other.txt')));
    });

    const left = async () => page.evaluate(async () => {
      const out = [];
      const walk = async (d, p) => { for await (const [n, h] of d.entries()) { if (h.kind === 'directory') await walk(h, `${p}${n}/`); else out.push(p + n); } };
      await walk(await (await navigator.storage.getDirectory()).getDirectoryHandle('pick'), '');
      return out.sort();
    });
    const makeFolder = () => page.evaluate(async () => {
      const root = await navigator.storage.getDirectory();
      for await (const [n] of root.entries()) await root.removeEntry(n, { recursive: true });
      const dir = await root.getDirectoryHandle('pick', { create: true });
      const sub = await dir.getDirectoryHandle('다운로드', { create: true });
      const a = await dir.getDirectoryHandle('과목A', { create: true }), b = await dir.getDirectoryHandle('과목B', { create: true });
      const git = await dir.getDirectoryHandle('.git', { create: true });
      const write = async (d, n, s) => { const w = await (await d.getFileHandle(n, { create: true })).createWritable(); await w.write(s); await w.close(); };
      const big = 'x'.repeat(100_000);
      await write(dir, 'report.pdf', big); await write(sub, 'report (1).pdf', big); await write(sub, 'report - 복사본.pdf', big);
      await write(dir, 'keep.txt', 'unique'); await write(sub, 'near.pdf', big.slice(0, -1) + 'y');
      await write(a, 'notes.txt', 'same notes'); await write(b, 'notes.txt', 'same notes'); // same name on purpose in two folders
      await write(git, 'HEAD', big); // never looked at
      window.showDirectoryPicker = async () => dir;
      window.__write = async (path, s) => { const parts = path.split('/'); let d = dir; for (const p of parts.slice(0, -1)) d = await d.getDirectoryHandle(p); await write(d, parts.at(-1), s); };
    });
    const openFolder = async () => {
      await page.click('.tool[data-op="dupes"]');
      await page.waitForSelector('#sheet[open] #dupeFolder');
      await page.click('#dupeFolder');
      await page.waitForSelector('.dupe-group');
    };
    const ticks = () => page.$$eval('.dupe-group li', lis => Object.fromEntries(lis.map(li => [li.querySelector('.dupe-path').textContent, li.querySelector('input').checked]).sort((x, y) => (x[0] < y[0] ? -1 : 1))));
    const deleted = () => page.waitForFunction(() => [...document.querySelectorAll('#logList li')].some(li => /중복 찾기: \d+개 지움/.test(li.textContent)), { timeout: 30000 });
    const pause = ms => new Promise(r => setTimeout(r, ms));

    await test('v7 dupes in a folder: finds copies, skips .git, ticks only names that look like copies', async () => {
      await makeFolder();
      await openFolder();
      eq(await ticks(), { 'report.pdf': false, '과목A/notes.txt': false, '과목B/notes.txt': false, '다운로드/report (1).pdf': true, '다운로드/report - 복사본.pdf': true });
      ok(!(await page.$$eval('.dupe-path', els => els.some(e => e.textContent.startsWith('.git')))), '.git skipped');
      // ticking every copy of a group is refused
      await page.$$eval('.dupe-group li', lis => lis.filter(li => li.textContent.includes('report')).forEach(li => { const i = li.querySelector('input'); if (!i.checked) i.click(); }));
      await page.click('#dupeAct');
      ok(await page.$eval('#sheet .flag.danger', e => !e.hidden && e.textContent.includes('하나는')), 'keep-one rule');
      await page.$$eval('.dupe-group li', lis => lis.find(li => li.querySelector('.dupe-path').textContent === 'report.pdf').querySelector('input').click());
    });

    await test('v7 dupes in a folder: a double click does not delete; a second deliberate press does; other ticks stay as they were', async () => {
      // refresh() disarms the button: toggling a checkbox twice does that
      const disarm = () => page.$$eval('.dupe-group li', lis => { const i = lis.find(li => li.textContent.includes('notes.txt')).querySelector('input'); i.click(); i.click(); });
      await page.click('#dupeAct', { count: 2 });
      await pause(700);
      eq((await left()).length, 8, 'double click: nothing deleted');
      await disarm();
      ok(await page.$eval('#dupeAct', b => !b.classList.contains('armed')), 'disarmed');
      await page.click('#dupeAct'); await page.click('#dupeAct'); // two quick separate clicks
      await pause(700);
      eq((await left()).length, 8, 'fast second click: nothing deleted');
      await disarm();
      await page.click('#dupeAct');
      await pause(700);
      await shot(page, 'v7-desk-dupes-folder');
      await page.click('#dupeAct');
      await deleted();
      eq(await left(), ['.git/HEAD', 'keep.txt', 'report.pdf', '과목A/notes.txt', '과목B/notes.txt', '다운로드/near.pdf']);
      const listed = await page.evaluate(async () => { const it = window.filebox.state.items.find(i => i.name.startsWith('지운파일목록_')); return it ? (await it.blob.text()).replace('\uFEFF', '').trim().split('\r\n').sort() : null; });
      eq(listed, ['다운로드/report (1).pdf', '다운로드/report - 복사본.pdf'], 'deleted list kept as a file');
      eq(await ticks(), { '과목A/notes.txt': false, '과목B/notes.txt': false }, 'nothing newly ticked');
      ok(!(await page.$eval('#sheet', s => /\bnull\b|undefined/.test(s.textContent))), 'no stray null');
      await page.keyboard.press('Escape');
    });

    await test('v7 dupes in a folder: if the kept copy changed after the scan, its group is not touched', async () => {
      await makeFolder();
      await openFolder();
      await page.evaluate(() => window.__write('report.pdf', 'edited after the scan'));
      await page.click('#dupeAct'); await pause(700); await page.click('#dupeAct');
      await page.waitForFunction(() => [...document.querySelectorAll('#logList li')].filter(li => /중복 찾기: \d+개 지움/.test(li.textContent)).length >= 2, { timeout: 30000 });
      eq((await left()).length, 8, 'nothing deleted');
      ok(await page.evaluate(() => [...document.querySelectorAll('#logList li')].some(li => li.textContent.includes('남길 파일이 바뀌었거나'))), 'reason logged');
      await page.keyboard.press('Escape');
    });

    await test('v7 dupes in a folder: with more than 500 groups, only the shown ones are ticked', async () => {
      await page.evaluate(async () => {
        const root = await navigator.storage.getDirectory();
        for await (const [n] of root.entries()) await root.removeEntry(n, { recursive: true });
        const dir = await root.getDirectoryHandle('pick', { create: true });
        const write = async (n, s) => { const w = await (await dir.getFileHandle(n, { create: true })).createWritable(); await w.write(s); await w.close(); };
        for (let i = 0; i < 503; i++) { const body = `file ${String(i).padStart(4, '0')}`; await write(`f${i}.txt`, body); await write(`f${i} (1).txt`, body); }
        window.showDirectoryPicker = async () => dir;
      });
      await openFolder();
      eq(await page.$$eval('.dupe-group', g => g.length), 500);
      ok(await page.$eval('#dupeAct', b => b.textContent.includes('500')), await page.$eval('#dupeAct', b => b.textContent));
      ok(await page.$eval('.dupe-sum', p => p.textContent.includes('고른 500개')), 'summary counts only what is shown');
      await page.keyboard.press('Escape');
    });

    await test('v7 compare (text): the changed number and the new paragraph are shown, report saved', async () => {
      await upload(page, [v1, v2]);
      await page.evaluate(ids => window.filebox.select(ids), await ids(['보고서_최종.txt', '보고서_진짜최종.txt']));
      await page.click('.tool[data-op="doc-diff"]');
      await page.waitForSelector('#sheet[open] .drow');
      eq(await page.$$eval('.diff-stats .dchip', cs => cs.map(c => c.textContent)), ['바뀜 1', '빠짐 0', '추가 1', '같음 4']);
      ok(await page.$eval('#progress', e => e.hidden), 'no bar left under the sheet');
      eq(await page.$$eval('.drow.change del, .drow.change ins', els => els.map(e => `${e.tagName}:${e.textContent}`)), ['DEL:3', 'INS:5']);
      ok(await page.$eval('.drow.add', r => r.textContent.includes('새로 넣은 문단')));
      await page.click('#diffNext');
      ok(await page.$eval('.drow.here', r => r.classList.contains('change')), 'next jumps to the first change');
      await shot(page, 'v7-desk-diff');
      eq(await overflowScan(page), []);
      await page.click('#diffSave');
      await page.waitForFunction(() => window.filebox.state.items.some(i => i.name === '비교_보고서_최종_보고서_진짜최종.txt'));
      const rep = await page.evaluate(() => window.filebox.state.items.find(i => i.name === '비교_보고서_최종_보고서_진짜최종.txt').blob.text());
      ok(rep.includes('- 3     실험은 3회 반복했다.') && rep.includes('+    3  실험은 5회 반복했다.'), rep);
      await page.keyboard.press('Escape');
    });

    await test('v7 compare (PDF vs PDF, HWP vs HWPX)', async () => {
      const pdfs = await page.evaluate(async ids => { const out = []; for (const id of ids) out.push(...await window.filebox.runOp('text-to-pdf', [id], {})); return out.map(i => i.id); }, await ids(['보고서_최종.txt', '보고서_진짜최종.txt']));
      await page.evaluate(async ids => { window.filebox.select(ids); await window.filebox.openView('doc-diff', ids); }, pdfs);
      await page.waitForSelector('#sheet[open] .drow.change');
      ok(await page.$$eval('.drow.change del', els => els.some(e => e.textContent.includes('3'))), 'PDF text compared');
      await page.keyboard.press('Escape');
      const H = join(S, '..', 'public', 'hwp');
      await upload(page, [join(H, 'plain.hwp'), join(H, 'plain.hwpx')]);
      const hw = await ids(['plain.hwp', 'plain.hwpx']);
      await page.evaluate(async ids => { window.filebox.select(ids); await window.filebox.openView('doc-diff', ids); }, hw);
      await page.waitForSelector('#sheet[open] .diff-stats .dchip');
      const same = await page.$$eval('.diff-stats .dchip', cs => +cs[3].textContent.replace(/\D/g, ''));
      ok(same > 0, `HWP and HWPX of the same document share lines: ${same}`);
      await page.keyboard.press('Escape');
    });

    await test('v7 compare in English: document text is shown as written, not translated', async () => {
      const k1 = put('ko1.txt', '저장\n닫기\n바뀜 3\n'), k2 = put('ko2.txt', '저장\n닫기\n바뀜 4\n');
      await upload(page, [k1, k2]);
      await page.$eval('[data-lang=en]', b => b.click());
      try {
        await page.evaluate(async ids => { window.filebox.select(ids); await window.filebox.openView('doc-diff', ids); }, await ids(['ko1.txt', 'ko2.txt']));
        await page.waitForSelector('#sheet[open] .drow');
        await page.$eval('#ddOnly', c => c.click());
        const cells = await page.$$eval('.drow .dt.a', els => els.map(e => e.textContent));
        eq(cells, ['저장', '닫기', '바뀜 3']);
        await page.keyboard.press('Escape');
      } finally { await page.$eval('[data-lang=ko]', b => b.click()); }
    });

    await test('v7 phone: compare shows one column; dupes list fits', async () => {
      const p = await openApp(browser, { width: 390, height: 844, dpr: 3, mobile: true });
      await upload(p, [v1, v2, ...files]);
      const pid = names => p.evaluate(ns => ns.map(n => window.filebox.state.items.find(i => i.name === n).id), names);
      await p.evaluate(async ids => { window.filebox.select(ids); await window.filebox.openView('doc-diff', ids); }, await pid(['보고서_최종.txt', '보고서_진짜최종.txt']));
      await p.waitForSelector('#sheet[open] .drow.change');
      eq(await p.$eval('.drow.same .b', e => getComputedStyle(e).display), 'none', 'one column');
      await shot(p, 'v7-phone-diff');
      eq(await overflowScan(p), []);
      eq(await p.$eval('#sheetBody', b => b.scrollWidth - b.clientWidth), 0);
      await p.keyboard.press('Escape');
      await p.evaluate(async ids => { window.filebox.select(ids); await window.filebox.openView('dupes', ids); }, await pid(files.map(f => f.split(/[\\/]/).pop())));
      await p.click('#dupeWork');
      await p.waitForSelector('.dupe-group');
      await shot(p, 'v7-phone-dupes');
      eq(await overflowScan(p), []);
      eq(await p.$eval('#sheetBody', b => b.scrollWidth - b.clientWidth), 0);
      await p.close();
    });

    await test('v7: no page errors', async () => { eq(errors, []); });
  } finally {
    await page.evaluate(async () => { const r = await navigator.storage.getDirectory(); for await (const [n] of r.entries()) await r.removeEntry(n, { recursive: true }); }).catch(() => {});
    await page.close();
  }
}
