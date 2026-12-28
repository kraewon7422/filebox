// v10: PDF → Word/HWPX and HWP → Word/HWPX in the browser. Results are read back by the app itself:
// HWPX by its own HWP reader, DOCX through the Office engine (DOCX → PDF → text).
import { join } from 'node:path';
import { openApp, upload, shot, overflowScan, S, root as R } from './lib.mjs';

export default async function ({ browser, test, eq, ok }) {
  for (const [w, hgt, dpr, mobile, tag] of [[1440, 900, 1, false, 'desk'], [390, 844, 3, true, 'phone']]) {
    const page = await openApp(browser, { width: w, height: hgt, dpr, mobile });
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await upload(page, [join(S, 'doc-report.pdf'), join(S, 'doc-2col.pdf'), join(S, 'notes.hwpx'), join(R, 'samples', 'public', 'hwp', 'plain.hwp')]);
    const id = n => page.evaluate(n => [...window.filebox.state.items].reverse().find(i => i.name === n).id, n);
    const run = (op, ids, params) => page.evaluate(async (op, ids, params) => (await window.filebox.runOp(op, ids, params)).map(i => ({ name: i.name, note: i.note })), op, ids, params);
    const textOf = n => page.evaluate(async n => new TextDecoder().decode(await [...window.filebox.state.items].reverse().find(i => i.name === n).blob.arrayBuffer()), n);

    await test(`${tag}: both tools are offered and their forms fit`, async () => {
      for (const [file, op] of [['doc-report.pdf', 'pdf-to-word'], ['plain.hwp', 'hwp-to-word']]) {
        await page.evaluate(i => window.filebox.select([i]), await id(file));
        const tools = await page.$$eval('[data-op]', els => els.map(e => e.dataset.op));
        ok(tools.includes(op), `${op} not in ${tools.join(',')}`);
        await page.click(`[data-op="${op}"]`);
        await new Promise(r => setTimeout(r, 300));
        await shot(page, `v10-${tag}-${op}-form`);
        eq(await overflowScan(page), [], `overflow in ${op}`);
        await page.keyboard.press('Escape');
      }
    });
    if (tag === 'phone') { ok(errors.length === 0, errors.join('\n')); await page.close(); continue; }

    await test('desk: PDF → HWPX, read back by the app: headings, paragraphs and the table, in order', async () => {
      const [r] = await run('pdf-to-word', [await id('doc-report.pdf')], { format: 'hwpx', pages: '', breaks: true });
      eq(r.name, 'doc-report.hwpx');
      ok(/2쪽 · 문단 \d+개 · 표 1개/.test(r.note), r.note);
      const [md] = await run('hwp-to-text', [await id('doc-report.hwpx')], { format: 'md', headers: false });
      const text = await textOf(md.name);
      const order = ['화학 수행평가 보고서', '실험 목적', '반응 속도는 온도에 따라', '두 번째 문단은 짧다.', '| 온도 | 첫째 | 둘째 | 평균 |', '| 상온 | 42 | 40 | 41 |', '결론', '온도가 높을수록 빨랐다.'];
      let at = -1;
      for (const s of order) { const k = text.indexOf(s); ok(k > at, `"${s}" missing or out of order in:\n${text}`); at = k; }
    });

    await test('desk: PDF → DOCX opens in the Office engine and prints the same text', async () => {
      const [r] = await run('pdf-to-word', [await id('doc-report.pdf')], { format: 'docx', pages: '', breaks: true });
      const [pdf] = await run('office-to-pdf', [await id(r.name)], { pdfa: false, password: '' });
      const [txt] = await run('pdf-to-text', [await id(pdf.name)], {});
      const text = (await textOf(txt.name)).replace(/\s+/g, ' ');
      for (const s of ['화학 수행평가 보고서', '두 번째 문단은 짧다.', '상온', '온도가 높을수록 빨랐다.']) ok(text.includes(s), `missing ${s}`);
      ok(/──── 2쪽 ────/.test(await textOf(txt.name)), 'page break kept');
    });

    await test('desk: HWP → DOCX and → HWPX keep every paragraph and the table', async () => {
      const hwp = await id('plain.hwp');
      const [orig] = await run('hwp-to-text', [hwp], { format: 'md', headers: false });
      const want = await textOf(orig.name);
      const [x] = await run('hwp-to-word', [hwp], { format: 'hwpx' });
      eq(x.name, 'plain.hwpx');
      const [back] = await run('hwp-to-text', [await id('plain.hwpx')], { format: 'md', headers: false });
      eq((await textOf(back.name)).trim(), want.trim());
      const [d] = await run('hwp-to-word', [hwp], { format: 'docx' });
      // the DOCX's own text (paragraphs and cells), and it opens in the Office engine
      const docText = await page.evaluate(async n => {
        const it = [...window.filebox.state.items].reverse().find(i => i.name === n);
        const Z = await import('/js/core/zip.js');
        const z = await Z.readZip(it.blob);
        const xml = new TextDecoder().decode(await Z.extractEntry(it.blob, z.entries.find(e => e.path === 'word/document.xml')));
        const doc = new DOMParser().parseFromString(xml, 'application/xml');
        return [...doc.getElementsByTagName('w:t')].map(t => t.textContent).join('');
      }, d.name);
      const got = docText.replace(/\s+/g, '');
      for (const line of want.split('\n').filter(l => l.trim() && !l.startsWith('|---'))) {
        const plain = line.replace(/\\\|/g, '|').replace(/[|\s]/g, '');
        ok(got.includes(plain), `missing "${line}"`);
      }
      const [pdf] = await run('office-to-pdf', [await id(d.name)], { pdfa: false, password: '' });
      const [txt] = await run('pdf-to-text', [await id(pdf.name)], {});
      ok((await textOf(txt.name)).includes('배포용 시험 문서입니다'), 'Office engine opened the DOCX');
    });
    await test('desk: a two-column PDF is read down the left column, then the right', async () => {
      const [r] = await run('pdf-to-word', [await id('doc-2col.pdf')], { format: 'hwpx', pages: '', breaks: true });
      ok(/표 0개/.test(r.note), 'prose in two columns is not a table: ' + r.note);
      const [md] = await run('hwp-to-text', [await id(r.name)], { format: 'md', headers: false });
      const text = await textOf(md.name);
      const nums = [...text.matchAll(/\[(\d\d)\]/g)].map(m => +m[1]);
      eq(nums, Array.from({ length: 40 }, (_, i) => i + 1), 'sentences 01–40 in order');
      ok(text.startsWith('두 단 시험 문서'), 'title first');
      eq(text.split('\n\n').filter(x => x.trim()).length, 4, 'title + 3 paragraphs');
    });

    await test('desk: HWP → Word keeps footnotes (at the end) and, if asked, the header', async () => {
      const src = await id('notes.hwpx');
      const [a] = await run('hwp-to-word', [src], { format: 'docx', headers: false });
      const docText = await page.evaluate(async n => {
        const it = [...window.filebox.state.items].reverse().find(i => i.name === n);
        const Z = await import('/js/core/zip.js');
        const z = await Z.readZip(it.blob);
        const xml = new TextDecoder().decode(await Z.extractEntry(it.blob, z.entries.find(e => e.path === 'word/document.xml')));
        return [...new DOMParser().parseFromString(xml, 'application/xml').getElementsByTagName('w:p')].map(p => p.textContent).filter(Boolean);
      }, a.name);
      eq(docText, ['각주가 붙은 문장[1]', '둘째 문단', '[1] 각주 내용입니다.']);
      const [b] = await run('hwp-to-word', [src], { format: 'hwpx', headers: true });
      const [md] = await run('hwp-to-text', [await id(b.name)], { format: 'txt', headers: false });
      eq((await textOf(md.name)).trim().split('\n'), ['시험 머리말', '각주가 붙은 문장[1]', '둘째 문단', '[1] 각주 내용입니다.']);
    });
    ok(errors.length === 0, errors.join('\n'));
    await page.close();
  }
}
