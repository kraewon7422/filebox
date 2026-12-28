// v10 trim: cut a part of a video (fast stream copy, and exact) and of a sound file; results checked by playing them.
import { openApp, shot, overflowScan } from './lib.mjs';

export default async function ({ browser, test, eq, ok }) {
  const page = await openApp(browser, { width: 1440, height: 900 });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  const id = n => page.evaluate(n => [...window.filebox.state.items].reverse().find(i => i.name === n).id, n);
  const run = (op, idv, params) => page.evaluate(async (op, id, params) => (await window.filebox.runOp(op, [id], params)).map(i => i.name), op, idv, params);
  const runErr = (op, idv, params) => page.evaluate(async (op, id, params) => { try { await window.filebox.runOp(op, [id], params); return null; } catch (e) { return e.message; } }, op, idv, params);
  const playInfo = n => page.evaluate(n => new Promise((res, rej) => {
    const it = [...window.filebox.state.items].reverse().find(i => i.name === n);
    const el = document.createElement(it.det.kind === 'audio' ? 'audio' : 'video');
    el.muted = true; el.preload = 'auto';
    el.onloadeddata = () => res({ duration: el.duration, w: el.videoWidth || 0, kind: it.det.kind, ext: it.det.ext, size: it.blob.size });
    el.onerror = () => rej(new Error(`cannot play ${n}`));
    el.src = URL.createObjectURL(it.blob);
  }), n);

  await test('trim setup: a 10 s H.264 + AAC clip with a keyframe every second, and a 10 s MP3', async () => {
    const r = await page.evaluate(async () => {
      const F = await import('/js/lib/ffmpeg.js');
      const out = await F.session([], async ({ exec, read }) => {
        await exec(['-f', 'lavfi', '-i', 'testsrc=duration=10:size=320x240:rate=25', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=10',
          '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '25', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', '-y', 'ten.mp4']);
        await exec(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=10', '-c:a', 'libmp3lame', '-b:a', '128k', '-y', 'ten.mp3']);
        return { mp4: await read('ten.mp4'), mp3: await read('ten.mp3') };
      });
      await window.filebox.addFiles([new File([out.mp4], 'ten.mp4', { type: 'video/mp4' }), new File([out.mp3], 'ten.mp3', { type: 'audio/mpeg' })]);
      return [out.mp4.length, out.mp3.length];
    });
    ok(r[0] > 10000 && r[1] > 10000, JSON.stringify(r));
    const p = await playInfo('ten.mp4');
    ok(Math.abs(p.duration - 10) < 0.3, JSON.stringify(p));
  });

  await test('trim: the tool is offered for video and sound, and its form fits', async () => {
    await page.evaluate(i => window.filebox.select([i]), await id('ten.mp4'));
    const tools = await page.$$eval('[data-op]', els => els.map(e => e.dataset.op));
    ok(tools.includes('media-trim'), tools.join(','));
    await page.click('[data-op="media-trim"]');
    await new Promise(r => setTimeout(r, 300));
    await shot(page, 'v10-desk-trim-form');
    eq(await overflowScan(page), [], 'overflow');
    await page.keyboard.press('Escape');
  });

  await test('trim fast (stream copy): 0:02–0:05 → about 3 s, same picture size, MP4', async () => {
    const t0 = Date.now();
    const [name] = await run('media-trim', await id('ten.mp4'), { start: '0:02', end: '5', mode: 'copy' });
    const ms = Date.now() - t0;
    eq(name, 'ten_0.02-0.05.mp4');
    const p = await playInfo(name);
    // keyframes every 1 s at exact seconds: a copy cut at 2 s starts on one, so the length is close to 3
    ok(p.ext === 'mp4' && p.w === 320 && Math.abs(p.duration - 3) < 0.6, JSON.stringify(p));
    console.log(`      fast trim ${ms} ms`);
  });

  await test('trim exact: 1.5 s – 4 s → 2.5 s', async () => {
    const [name] = await run('media-trim', await id('ten.mp4'), { start: '1.5', end: '4', mode: 'exact' });
    const p = await playInfo(name);
    ok(p.ext === 'mp4' && p.w === 320 && Math.abs(p.duration - 2.5) < 0.2, JSON.stringify(p));
  });

  await test('trim exact through ffmpeg (browser codecs off): 6 s → end = 4 s', async () => {
    await page.evaluate(async () => { (await import('/js/ops/media.js')).engines.webcodecs = false; });
    try {
      const [name] = await run('media-trim', await id('ten.mp4'), { start: '6', end: '', mode: 'exact' });
      eq(name, 'ten_0.06-끝.mp4');
      const p = await playInfo(name);
      ok(Math.abs(p.duration - 4) < 0.25, JSON.stringify(p));
    } finally {
      await page.evaluate(async () => { (await import('/js/ops/media.js')).engines.webcodecs = true; });
    }
  });

  await test('trim sound: MP3 0:03–0:07 fast → 4 s MP3', async () => {
    const [name] = await run('media-trim', await id('ten.mp3'), { start: '0:03', end: '0:07', mode: 'copy' });
    const p = await playInfo(name);
    ok(p.ext === 'mp3' && Math.abs(p.duration - 4) < 0.25, JSON.stringify(p));
  });

  await test('trim: bad times are refused with a clear message', async () => {
    const v = await id('ten.mp4');
    ok((await runErr('media-trim', v, { start: 'abc', end: '', mode: 'copy' }))?.includes('1:30'), 'format');
    ok((await runErr('media-trim', v, { start: '5', end: '3', mode: 'copy' }))?.includes('뒤여야'), 'order');
    ok((await runErr('media-trim', v, { start: '0:30', end: '', mode: 'copy' }))?.includes('길이'), 'past end');
    ok((await runErr('media-trim', v, { start: '0:30', end: '', mode: 'exact' }))?.includes('길이'), 'past end, fast path');
  });

  ok(errors.length === 0, errors.join('\n'));
  await page.close();
}
