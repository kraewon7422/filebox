// v11: 7Z / TAR.GZ / TAR.XZ / TAR made in the browser, then opened again with the app's own unpack tool.
import { join } from 'node:path';
import { openApp, upload, shot, overflowScan, S } from './lib.mjs';

export default async function ({ browser, test, eq, ok }) {
  for (const [w, hgt, dpr, mobile, tag] of [[1440, 900, 1, false, 'desk'], [390, 844, 3, true, 'phone']]) {
    const page = await openApp(browser, { width: w, height: hgt, dpr, mobile });
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    const inputs = ['cp949.txt', 'img.png', 'office.docx', 'notes.hwpx'];
    await upload(page, inputs.map(n => join(S, n)));
    const ids = await page.evaluate(ns => ns.map(n => [...window.filebox.state.items].find(i => i.name === n).id), inputs);

    await test(`${tag}: the form fits`, async () => {
      await page.evaluate(ids => window.filebox.select(ids), ids);
      await page.click('[data-op="pack-archive"]');
      await new Promise(r => setTimeout(r, 300));
      await shot(page, `v11-${tag}-pack-form`);
      eq(await overflowScan(page), [], 'overflow');
      await page.keyboard.press('Escape');
    });

    if (tag === 'desk') {
      for (const [format, password] of [['7z', ''], ['7z', '비밀 1234'], ['tar.gz', ''], ['tar.xz', ''], ['tar', '']]) {
        await test(`desk: ${format}${password ? ' with a password' : ''} → unpack gives the same files`, async () => {
          const r = await page.evaluate(async (ids, format, password, inputs) => {
            const F = window.filebox;
            const [a] = await F.runOp('pack-archive', ids, { format, level: '5', name: '시험 묶음', password });
            const packed = [...F.state.items].reverse().find(i => i.name === a.name);
            const out = await F.runOp('unpack', [packed.id], { password, skipDanger: true });
            const hash = async b => [...new Uint8Array(await crypto.subtle.digest('SHA-256', await b.arrayBuffer()))].map(x => x.toString(16).padStart(2, '0')).join('');
            const res = {};
            for (const n of inputs) {
              const src = F.state.items.find(i => i.name === n);
              const got = [...F.state.items].reverse().find(i => i.name === n && i !== src);
              res[n] = got ? (await hash(src.blob)) === (await hash(got.blob)) : 'missing';
            }
            return { name: a.name, note: a.note, out: out.map(o => o.name), res };
          }, ids, format, password, inputs);
          eq(r.name, `시험 묶음.${format}`);
          for (const n of inputs) eq(r.res[n], true, `${n} in ${format}`);
        });
      }
      await test('desk: a password on TAR is refused with a clear message', async () => {
        const msg = await page.evaluate(ids => window.filebox.runOp('pack-archive', ids, { format: 'tar.gz', level: '5', name: 'x', password: '1' }).then(() => 'no error', e => e.message), ids);
        ok(/7Z/.test(msg), msg);
      });
    }
    if (tag === 'desk') {
      await test('desk: 7z keeps file dates; a file and a folder of one name, and A/a, all survive', async () => {
        const r = await page.evaluate(async () => {
          const F = window.filebox, when = Date.UTC(2020, 0, 2, 3, 4, 6);
          const mk = n => ({ name: n, blob: new File([n + ' 내용'], n.split('/').pop(), { lastModified: when }) });
          const added = await F.addFiles([mk('docs'), mk('docs/a.txt'), mk('A.txt'), mk('a.txt')], { from: 'test' });
          const [o] = await F.runOp('pack-archive', added.map(i => i.id), { format: '7z', level: '5', name: 'dates', password: '' });
          const { sevenZipClient } = await import('/js/lib/sevenzip-client.js');
          const { entries } = await sevenZipClient.list(o.blob, o.name, '');
          return entries.filter(e => !e.isDir).map(e => [e.path, e.mtime && new Date(e.mtime).getUTCFullYear()]).sort();
        });
        eq(r.map(x => x[0]), ['A.txt', 'a (2).txt', 'docs (2)', 'docs/a.txt']);
        ok(r.every(x => x[1] === 2020), 'dates ' + JSON.stringify(r));
      });
      await test('desk: a name over 255 bytes is refused for 7z (it would be dropped), allowed for TAR.GZ', async () => {
        const r = await page.evaluate(async () => {
          const F = window.filebox, long = '가'.repeat(90) + '.txt';
          const [it] = await F.addFiles([{ name: long, blob: new Blob(['x']) }], { from: 'test' });
          let msg = '';
          try { await F.runOp('pack-archive', [it.id], { format: '7z', level: '1', name: 'long', password: '' }); } catch (e) { msg = e.message; }
          const [tgz] = await F.runOp('pack-archive', [it.id], { format: 'tar.gz', level: '5', name: 'long', password: '' });
          return { msg, tgz: tgz.blob.size };
        });
        ok(/너무 긴/.test(r.msg), r.msg);
        ok(r.tgz > 0);
      });
    }
    ok(errors.length === 0, errors.join('\n'));
    await page.close();
  }
}
