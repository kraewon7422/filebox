// v6: recipes, end to end: the example recipe on a homework zip, building a recipe in the sheet, loading
// one from a file.
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
import { openApp, upload, shot, overflowScan, S, OUT } from './lib.mjs';

export default async function ({ browser, test, eq, ok }) {
  const page = await openApp(browser, { width: 1440, height: 900 });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.evaluate(() => localStorage.removeItem('filebox-recipes'));
  const pdfPages = n => page.evaluate(async n => {
    const it = [...window.filebox.state.items].reverse().find(i => i.name === n);
    const { PDFDocument } = await import('/vendor/pdf-lib/pdf-lib.esm.min.js');
    return (await PDFDocument.load(await it.blob.arrayBuffer())).getPageCount();
  }, n);

  try {
    await test('v6: the example recipe turns a homework zip into one PDF under 10 MB', async () => {
      await upload(page, [join(S, 'recipe-homework.zip')]);
      const before = await page.evaluate(() => window.filebox.state.items.length);
      const zid = await page.evaluate(() => window.filebox.state.items.find(i => i.name === 'recipe-homework.zip').id);
      const out = await page.evaluate(async id => {
        const R = await import('/js/recipes.js');
        return (await window.filebox.runRecipe(R.EXAMPLE, [id])).map(i => ({ name: i.name, ext: i.det.ext, size: i.blob.size }));
      }, zid);
      eq(out.length, 1, JSON.stringify(out));
      ok(out[0].ext === 'pdf' && out[0].size <= 10 * 2 ** 20, JSON.stringify(out));
      eq(await page.evaluate(() => window.filebox.state.items.length), before + 1, 'only the final file reaches the workbench');
      // pages in the zip's order: the HWP's pages, then the 3 PDF pages, then 1 photo page
      const r = await page.evaluate(async (id, merged) => {
        const { pdfText } = await import('/js/lib/pdfjs.js');
        const textOf = async it => pdfText(new Uint8Array(await it.blob.arrayBuffer()));
        const unpacked = await window.filebox.runOp('unpack', [id], { skipDanger: true, password: '' });
        const hwp = unpacked.find(i => i.name.endsWith('.hwp'));
        const [hpdf] = await window.filebox.runOp('hwp-to-pdf', [hwp.id], {});
        const other = unpacked.find(i => i.name.endsWith('.pdf'));
        const m = [...window.filebox.state.items].reverse().find(i => i.name === merged);
        return { merged: await textOf(m), hwp: await textOf(hpdf), other: await textOf(other) };
      }, zid, out[0].name);
      const squash = a => a.map(x => x.replace(/\s+/g, ''));
      eq(r.merged.length, r.hwp.length + 3 + 1, 'page count');
      eq(squash(r.merged.slice(0, r.hwp.length)), squash(r.hwp), 'HWP pages first');
      eq(squash(r.merged.slice(r.hwp.length, r.hwp.length + 3)), squash(r.other), 'then the PDF');
      ok(r.hwp.join('').trim().length > 0 && r.other.join('').trim().length > 0, 'both parts have text to compare');
    });

    await test('v6: the example recipe on a directly chosen HWPX: not unpacked, made into one PDF', async () => {
      await upload(page, [join(S, '..', 'public', 'hwp', 'plain.hwpx')]);
      const hid = await page.evaluate(() => [...window.filebox.state.items].reverse().find(i => i.name === 'plain.hwpx').id);
      const out = await page.evaluate(async id => {
        const R = await import('/js/recipes.js');
        return (await window.filebox.runRecipe(R.EXAMPLE, [id])).map(i => ({ name: i.name, ext: i.det.ext }));
      }, hid);
      eq(out, [{ name: 'plain.pdf', ext: 'pdf' }], 'unpack skipped, merge skipped (one PDF), compressed');
    });

    await test('v6: a step with no fitting file stops with a clear message', async () => {
      const id = await page.evaluate(() => window.filebox.state.items.find(i => i.name === 'recipe-homework.zip').id);
      const err = await page.evaluate(async id => {
        try { await window.filebox.runRecipe({ name: 't', steps: [{ op: 'make-gif', params: {} }] }, [id]); return null; } catch (e) { return e.message; }
      }, id);
      ok(err?.includes('어느 단계도'), String(err));
    });

    for (const [w, hgt, dpr, mobile, tag] of [[1440, 900, 1, false, 'desk'], [390, 844, 3, true, 'phone']]) {
      await test(`v6 sheet (${tag}): build "photo → no GPS → PDF", save, run it`, async () => {
        const p = tag === 'desk' ? page : await openApp(browser, { width: w, height: hgt, dpr, mobile });
        await p.evaluate(() => localStorage.removeItem('filebox-recipes'));
        await upload(p, [join(S, 'img-gps.jpg')]);
        const gid = await p.evaluate(() => [...window.filebox.state.items].reverse().find(i => i.name === 'img-gps.jpg').id);
        await p.evaluate(id => window.filebox.select([id]), gid);
        await p.click('#recipesBtn');
        await p.waitForSelector('#sheet[open] .recipes');
        ok((await p.$eval('#sheet .recipes', e => e.textContent)).includes('과제 제출용 PDF'), 'example listed');
        await shot(p, `v6-${tag}-list`);
        eq(await overflowScan(p), [], 'overflow (list)');
        const wide = () => p.$eval('#sheetBody', b => b.scrollWidth - b.clientWidth);
        eq(await wide(), 0, 'sheet body does not scroll sideways (list)');
        await p.$$eval('#sheet .btn', bs => bs.find(b => b.textContent === '새 레시피').click());
        await p.waitForSelector('#recipeName');
        await p.type('#recipeName', '사진 PDF');
        for (const op of ['img-strip', 'images-to-pdf']) {
          await p.select('#recipeAdd', op);
          await p.$$eval('#sheet .btn', bs => bs.find(b => b.textContent === '단계 넣기').click());
        }
        eq(await p.$$eval('.recipe-step', els => els.length), 2);
        await shot(p, `v6-${tag}-edit`);
        eq(await overflowScan(p), [], 'overflow (editor)');
        eq(await wide(), 0, 'sheet body does not scroll sideways (editor)');
        // reorder keeps focus on the moved step's button
        await p.click('#rs1-up');
        eq(await p.$$eval('.recipe-step-head b', els => els.map(e => e.textContent)), ['1. 이미지 → PDF', '2. 사진 정보 지우기']);
        eq(await p.evaluate(() => document.activeElement?.id), 'rs0-down', 'focus follows the step');
        await p.click('#rs0-down');
        await p.$$eval('#sheet .btn', bs => bs.find(b => b.textContent === '저장').click());
        await p.waitForSelector('#sheet .recipes');
        const names = await p.$$eval('.recipe-main b', els => els.map(e => e.textContent));
        eq(names, ['과제 제출용 PDF', '사진 PDF']);
        const before = await p.evaluate(() => window.filebox.state.items.length);
        await p.$$eval('.recipe', els => els[1].querySelector('.btn.primary').click());
        await p.waitForFunction(n => window.filebox.state.items.length > n && !window.filebox.state.running, { timeout: 60000 }, before);
        const res = await p.evaluate(() => { const it = window.filebox.state.items.at(-1); return { ext: it.det.ext, from: it.from }; });
        ok(res.ext === 'pdf' && res.from.includes('사진 PDF'), JSON.stringify(res));
        ok(await p.evaluate(() => !document.getElementById('sheet').open), 'sheet closed while running');
        if (p !== page) await p.close();
      });
    }

    await test('v6: load a recipe file; a wrong file is refused', async () => {
      const good = join(OUT, 'v6-good.recipe.json'), bad = join(OUT, 'v6-bad.json');
      writeFileSync(good, JSON.stringify({ format: 'filebox-recipe', version: 1, name: '불러온 레시피', steps: [{ op: 'pdf-gray', params: {} }] }));
      writeFileSync(bad, JSON.stringify({ hello: 'world' }));
      await page.evaluate(() => localStorage.removeItem('filebox-recipes'));
      await page.click('#recipesBtn');
      await page.waitForSelector('#sheet[open] .recipes');
      const input = await page.$('#sheet input[type=file]');
      await input.uploadFile(good);
      await page.waitForFunction(() => [...document.querySelectorAll('.recipe-main b')].some(b => b.textContent === '불러온 레시피'));
      await input.uploadFile(bad);
      await page.waitForFunction(() => document.querySelector('#toast .err')?.textContent.includes('레시피 파일이 아니에요'));
      eq(await page.evaluate(() => JSON.parse(localStorage.getItem('filebox-recipes')).length), 2, 'example + loaded');
      await page.keyboard.press('Escape');
    });

    await test('v6: delete asks once more; the list survives a reload', async () => {
      await page.click('#recipesBtn');
      await page.waitForSelector('#sheet[open] .recipes');
      const count = () => page.$$eval('.recipe', els => els.length);
      const before = await count();
      const del = () => page.$$eval('.recipe', els => [...els.at(-1).querySelectorAll('button')].at(-1).click());
      await del();
      eq(await count(), before, 'first press only arms');
      await del();
      eq(await count(), before - 1, 'second press deletes');
      eq(await page.evaluate(() => JSON.parse(localStorage.getItem('filebox-recipes')).length), before - 1);
      await page.keyboard.press('Escape');
      await page.reload({ waitUntil: 'networkidle0' });
      await page.waitForFunction(() => window.filebox);
      await page.click('#recipesBtn');
      await page.waitForSelector('#sheet[open] .recipes');
      eq(await count(), before - 1, 'same list after a reload');
      // an edited, unsaved recipe is not thrown away by the close button
      await page.$$eval('#sheet .btn', bs => bs.find(b => b.textContent === '새 레시피').click());
      await page.type('#recipeName', 'x');
      await page.click('#sheet [data-close]');
      ok(await page.evaluate(() => document.getElementById('sheet').open && !!document.getElementById('recipeName')), 'still open while unsaved');
      await page.$$eval('#sheet .btn', bs => bs.find(b => b.textContent === '취소').click());
      await page.click('#sheet [data-close]');
      ok(await page.evaluate(() => !document.getElementById('sheet').open), 'closes once nothing is unsaved');
    });

    await test('v6: no page errors', async () => { eq(errors, []); });
  } finally {
    await page.evaluate(() => localStorage.removeItem('filebox-recipes')).catch(() => {});
    await page.close();
  }
}
