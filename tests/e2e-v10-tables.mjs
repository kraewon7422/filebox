// v10: PDF tables → XLSX / CSV in the browser (ruled Word table, rules-only table, table without lines, none).
import { join } from 'node:path';
import { openApp, upload, shot, overflowScan, S } from './lib.mjs';

export default async function ({ browser, test, eq, ok }) {
  for (const [w, hgt, dpr, mobile, tag] of [[1440, 900, 1, false, 'desk'], [390, 844, 3, true, 'phone']]) {
    const page = await openApp(browser, { width: w, height: hgt, dpr, mobile });
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await upload(page, ['tables-word.pdf', 'tables-drawn.pdf', 'tables-none.pdf'].map(f => join(S, f)));
    const id = n => page.evaluate(n => window.filebox.state.items.find(i => i.name === n).id, n);

    await test(`${tag}: PDF table tool is offered, form fits`, async () => {
      await page.evaluate(i => window.filebox.select([i]), await id('tables-word.pdf'));
      const tools = await page.$$eval('[data-op]', els => els.map(e => e.dataset.op));
      ok(tools.includes('pdf-tables'), tools.join(','));
      await page.click('[data-op="pdf-tables"]');
      await new Promise(r => setTimeout(r, 300));
      await shot(page, `v10-${tag}-tables-form`);
      eq(await overflowScan(page), [], 'overflow');
    });
    if (tag === 'phone') { ok(errors.length === 0, errors.join('\n')); await page.close(); continue; }

    // read an XLSX result back: sheet names and each sheet's cells (numbers as numbers)
    const readXlsx = name => page.evaluate(async n => {
      const it = window.filebox.state.items.find(i => i.name === n);
      const Z = await import('/js/core/zip.js');
      const z = await Z.readZip(it.blob);
      const txt = async p => new TextDecoder().decode(await Z.extractEntry(it.blob, z.entries.find(e => e.path === p)));
      const wb = await txt('xl/workbook.xml');
      const names = [...wb.matchAll(/name="([^"]+)"/g)].map(m => m[1]);
      const sheets = [];
      for (let i = 1; i <= names.length; i++) {
        const x = new DOMParser().parseFromString(await txt(`xl/worksheets/sheet${i}.xml`), 'application/xml');
        sheets.push([...x.getElementsByTagName('row')].map(r => [...r.getElementsByTagName('c')].map(c => {
          const v = c.getElementsByTagName('v')[0];
          return v ? Number(v.textContent) : c.textContent;
        })));
      }
      return { names, sheets };
    }, name);
    const run = (op, ids, params) => page.evaluate(async (op, ids, params) => (await window.filebox.runOp(op, ids, params)).map(i => i.name), op, ids, params);

    await test('desk: Word table (borders, two-line cell, empty cell) → XLSX', async () => {
      const [name] = await run('pdf-tables', [await id('tables-word.pdf')], { format: 'xlsx', pages: '' });
      eq(name, 'tables-word.xlsx');
      const x = await readXlsx(name);
      eq(x.names, ['1쪽 표1']);
      // the empty cell is simply left out of its row in the file
      eq(x.sheets[0], [['회차', '온도', '메모'], [1, 25.5, '처음\n다시 잼'], [2, 1234], [3, 31, '끝']]);
    });

    await test('desk: rules-only table and a table without lines → two sheets', async () => {
      const [name] = await run('pdf-tables', [await id('tables-drawn.pdf')], { format: 'xlsx', pages: '1' });
      const x = await readXlsx(name);
      eq(x.names, ['1쪽 표1', '1쪽 표2']);
      eq(x.sheets[0], [['과목', '평균', '인원'], ['국어', 81.5, 30], ['수학', 77, 29], ['영어', 90, 30]]);
      eq(x.sheets[1], [['이름', '반', '번호'], ['홍 길동', 1, 7], ['김 철수', 2, 12]]);
    });

    await test('desk: CSV, one file per table, UTF-8 with BOM, quoted where needed', async () => {
      const names = await run('pdf-tables', [await id('tables-word.pdf')], { format: 'csv', pages: '' });
      eq(names, ['tables-word_1-1.csv']);
      const text = await page.evaluate(async n => new TextDecoder('utf-8', { ignoreBOM: true }).decode(await window.filebox.state.items.find(i => i.name === n).blob.arrayBuffer()), names[0]);
      eq(text, '\uFEFF회차,온도,메모\r\n1,25.5,"처음\n다시 잼"\r\n2,"1,234",\r\n3,31,끝\r\n');
    });

    await test('desk: several PDFs, one without a table: the others still come out', async () => {
      const names = await run('pdf-tables', [await id('tables-word.pdf'), await id('tables-none.pdf'), await id('tables-drawn.pdf')], { format: 'xlsx', pages: '' });
      eq(names, ['tables-word.xlsx', 'tables-drawn.xlsx']);
    });

    await test('desk: a PDF with no table says so', async () => {
      const err = await page.evaluate(async i => { try { await window.filebox.runOp('pdf-tables', [i], { format: 'xlsx', pages: '' }); return null; } catch (e) { return e.message; } }, await id('tables-none.pdf'));
      ok(err?.includes('표를 찾지 못했어요'), String(err));
    });
    ok(errors.length === 0, errors.join('\n'));
    await page.close();
  }
}
