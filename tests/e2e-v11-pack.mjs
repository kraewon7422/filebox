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
    ok(errors.length === 0, errors.join('\n'));
    await page.close();
  }
}
