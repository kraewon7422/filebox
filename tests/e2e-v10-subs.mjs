// v10 subtitles: SMI (CP949, two languages) ↔ SRT ↔ VTT, timing shift, in the real browser.
import { join } from 'node:path';
import { openApp, upload, shot, overflowScan, S } from './lib.mjs';

const idOf = (page, name) => page.evaluate(n => window.filebox.state.items.find(i => i.name === n)?.id, name);
const run = (page, id, ids, params = {}) => page.evaluate(async (id, ids, params) => {
  const out = await window.filebox.runOp(id, ids, params);
  return Promise.all(out.map(async i => ({ name: i.name, type: i.blob.type, text: new TextDecoder('utf-8', { ignoreBOM: true }).decode(await i.blob.arrayBuffer()) })));
}, id, ids, params);

export default async function ({ browser, test, eq, ok }) {
  for (const [w, hgt, dpr, mobile, tag] of [[1440, 900, 1, false, 'desk'], [390, 844, 3, true, 'phone']]) {
    const page = await openApp(browser, { width: w, height: hgt, dpr, mobile });
    await upload(page, [join(S, 'subs-cp949.smi'), join(S, 'subs.srt')]);

    await test(`${tag}: subtitle files get the subtitle tool`, async () => {
      await page.evaluate(id => window.filebox.select([id]), await idOf(page, 'subs-cp949.smi'));
      const tools = await page.$$eval('[data-op]', els => els.map(e => e.dataset.op));
      ok(tools.includes('subs-convert'), tools.join(','));
      await page.click('[data-op="subs-convert"]');
      await new Promise(r => setTimeout(r, 300));
      await shot(page, `v10-${tag}-subs-form`);
      eq(await overflowScan(page), [], 'overflow');
    });

    if (tag === 'phone') { await page.close(); continue; }

    await test('desk: CP949 SMI with two languages → one UTF-8 SRT per language', async () => {
      const r = await run(page, 'subs-convert', [await idOf(page, 'subs-cp949.smi')], { to: 'srt' });
      eq(r.map(x => x.name), ['subs-cp949_한국어.srt', 'subs-cp949_English.srt']);
      eq(r[0].text, '\uFEFF1\n00:00:01,000 --> 00:00:03,500\n안녕하세요\n반가워요\n\n2\n00:00:04,000 --> 00:00:06,000\n두 번째 자막\n');
      eq(r[1].text, '\uFEFF1\n00:00:01,000 --> 00:00:03,500\nHello\n');
    });

    await test('desk: SRT → SMI and → VTT, 1.5 s later', async () => {
      const id = await idOf(page, 'subs.srt');
      const [smi] = await run(page, 'subs-convert', [id], { to: 'smi', shift: 1.5 });
      eq(smi.name, 'subs.smi');
      ok(smi.text.includes('<SYNC Start=2500><P Class=KRCC>안녕하세요') && smi.text.includes('<SYNC Start=5000><P Class=KRCC>&nbsp;'), smi.text);
      const [vtt] = await run(page, 'subs-convert', [id], { to: 'vtt', shift: -0.5 });
      eq(vtt.text, 'WEBVTT\n\n00:00:00.500 --> 00:00:03.000\n안녕하세요\n\n00:00:03.500 --> 00:00:05.500\n두 번째 자막\n');
      const [same] = await run(page, 'subs-convert', [id], { to: 'srt', shift: 2 });
      eq(same.name, 'subs_싱크.srt');
    });
    ok(page.errors.length === 0, page.errors.join('\n'));
    await page.close();
  }
}
