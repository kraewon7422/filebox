// v14: video editing — exact cut without new compression (edit list), the cutting screen, join, turn, crop,
// speed, sound, frames, size target, "원본 그대로"; and the busy sign. The test clips are made in the page by the
// app's own engine (H.264 + AAC), so no extra tools are needed.
import { join } from 'node:path';
import { openApp, upload, shot, overflowScan, S } from './lib.mjs';

/** Make the clips with ffmpeg.wasm in the page and put them on the workbench. */
async function makeClips(page) {
  return page.evaluate(async () => {
    const { FFmpeg } = await import('/vendor/ffmpeg/ffmpeg/index.js');
    const ff = new FFmpeg();
    await ff.load({ coreURL: '/vendor/ffmpeg/core/ffmpeg-core.js', wasmURL: '/vendor/ffmpeg/core/ffmpeg-core.wasm' });
    const h264 = (g, crf = 23) => ['-c:v', 'libx264', '-preset', 'ultrafast', '-g', String(g), '-crf', String(crf), '-pix_fmt', 'yuv420p'];
    const aac = ['-c:a', 'aac', '-b:a', '96k', '-shortest'];
    const src = (size, rate, dur) => ['-f', 'lavfi', '-i', `testsrc2=size=${size}:rate=${rate}:duration=${dur}`];
    const tone = (hz, dur) => ['-f', 'lavfi', '-i', `sine=frequency=${hz}:duration=${dur}`];
    const files = [];
    const mk = async (name, args, type = 'video/mp4') => { await ff.exec([...args, '-y', name]); files.push({ name, blob: new Blob([await ff.readFile(name)], { type }) }); };
    await mk('clip-a.mp4', [...src('640x360', 30, 6), ...tone(440, 6), ...h264(30), ...aac]);
    await mk('clip-b.mp4', [...src('640x360', 30, 4), ...tone(660, 4), '-vf', 'hue=h=120', ...h264(30), ...aac]);
    await mk('clip-c.mp4', [...src('480x270', 25, 3), ...h264(25)]);
    await mk('bars.mp4', [...src('640x264', 30, 3), '-vf', 'pad=640:360:0:48:black', ...h264(300)]); // one key frame only
    await mk('long-gop.mp4', [...src('640x360', 30, 8), ...h264(300)]);
    await mk('low.mp4', ['-f', 'lavfi', '-i', 'color=c=gray:size=640x360:rate=30:duration=4', ...h264(60, 40)]);
    await mk('big.mp4', [...src('1280x720', 30, 6), ...tone(440, 6), '-vf', 'noise=alls=40:allf=t', ...h264(30, 8), ...aac]);
    await ff.exec(['-i', 'clip-a.mp4', '-c', 'copy', '-y', 'clip-a.mkv']);
    files.push({ name: 'clip-a.mkv', blob: new Blob([await ff.readFile('clip-a.mkv')], { type: 'video/x-matroska' }) });
    ff.terminate();
    await window.filebox.addFiles(files);
    return files.map(f => `${f.name} ${f.blob.size}`);
  });
}

const idOf = (page, name) => page.evaluate(n => window.filebox.state.items.findLast(i => i.name === n)?.id, name);
const run = async (page, op, names, params) => {
  const ids = [];
  for (const n of names) ids.push(await idOf(page, n));
  return page.evaluate(async (op, ids, params) => {
    const r = await window.filebox.runOp(op, ids, params);
    const last = (await import('/js/ops/media.js')).engines.last;
    return { names: r.map(i => i.name), notes: r.map(i => i.note), sizes: r.map(i => i.blob.size), last };
  }, op, ids, params);
};
/** width, height, duration as the browser plays it */
const meta = (page, name) => page.evaluate(async n => {
  const it = window.filebox.state.items.findLast(i => i.name === n);
  const v = document.createElement('video'); v.muted = true; v.src = URL.createObjectURL(it.blob);
  await new Promise((r, j) => { v.onloadedmetadata = r; v.onerror = () => j(new Error(`cannot play ${n}`)); });
  const out = { w: v.videoWidth, h: v.videoHeight, dur: +v.duration.toFixed(3) };
  URL.revokeObjectURL(v.src);
  return out;
}, name);
/** mean difference (0–255) between frame a@ta of file A and frame b@tb of file B, optionally transforming B */
const frameDiff = (page, a, ta, b, tb, transform = null) => page.evaluate(async (a, ta, b, tb, transform) => {
  const grab = async (n, t) => {
    const it = window.filebox.state.items.findLast(i => i.name === n);
    const v = document.createElement('video'); v.muted = true; v.src = URL.createObjectURL(it.blob);
    await new Promise((r, j) => { v.onloadeddata = r; v.onerror = () => j(new Error(`cannot play ${n}`)); });
    v.currentTime = t; await new Promise(r => { v.onseeked = r; });
    const c = new OffscreenCanvas(v.videoWidth, v.videoHeight); c.getContext('2d').drawImage(v, 0, 0);
    URL.revokeObjectURL(v.src); return c;
  };
  const A = await grab(a, ta), B0 = await grab(b, tb);
  const W = 160, H = Math.round(160 * A.height / A.width);
  const draw = (src, tf) => {
    const c = new OffscreenCanvas(W, H), g = c.getContext('2d');
    if (tf === 'cw') { g.translate(W, 0); g.rotate(Math.PI / 2); g.drawImage(src, 0, 0, H, W); }
    else if (tf === 'cw-hflip') { g.translate(W, 0); g.scale(-1, 1); g.translate(W, 0); g.rotate(Math.PI / 2); g.drawImage(src, 0, 0, H, W); }
    else if (tf === 'hflip') { g.translate(W, 0); g.scale(-1, 1); g.drawImage(src, 0, 0, W, H); }
    else g.drawImage(src, 0, 0, W, H);
    return g.getImageData(0, 0, W, H).data;
  };
  const x = draw(A, null), y = draw(B0, transform);
  let s = 0; for (let i = 0; i < x.length; i += 4) s += Math.abs(x[i] - y[i]) + Math.abs(x[i + 1] - y[i + 1]) + Math.abs(x[i + 2] - y[i + 2]);
  return +(s / (x.length / 4) / 3).toFixed(2);
}, a, ta, b, tb, transform);
const kinds = (page, name) => page.evaluate(async n => {
  const it = window.filebox.state.items.findLast(i => i.name === n);
  return ((await (await import('/js/core/video.js')).mp4Tracks(it.blob)) || []).map(t => t.kind);
}, name);

export default async function ({ browser, test, eq, ok }) {
  const page = await openApp(browser, { width: 1440, height: 900 });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.evaluate(async () => { (await import('/js/ops/media.js')).engines.x264First = true; });
  await test('v14: test clips made in the page', async () => {
    const made = await makeClips(page);
    eq(made.length, 8, made.join(', '));
    await upload(page, [join(S, 'tone-440.wav')]);
  });

  await test('v14: busy sign — floating bar, tab title, running tool; gone after', async () => {
    const id = await idOf(page, 'big.mp4');
    await page.evaluate(id => { window.filebox.select([id]); }, id);
    const p = page.evaluate(id => window.filebox.runOp('video-convert', [id], { format: 'mp4', height: '360', quality: 'high' }).then(() => 'done'), id);
    await page.waitForFunction(() => !document.getElementById('busy').hidden && document.title.startsWith('⏳'), { timeout: 20000 });
    const seen = await page.evaluate(() => ({ title: document.title, name: document.getElementById('busyTitle').textContent, running: document.querySelector('.tool[aria-busy="true"] em.running')?.textContent || null, footer: getComputedStyle(document.getElementById('progress')).display }));
    ok(seen.title.includes('영상 변환'), seen.title);
    eq(seen.name, '영상 변환');
    eq(seen.running, '도는 중');
    eq(seen.footer, 'none', 'the footer bar steps aside');
    await page.waitForFunction(() => /\d+%/.test(document.getElementById('busyTime').textContent), { timeout: 60000 });
    await shot(page, 'v14-pc-busy');
    eq(await p, 'done');
    const after = await page.evaluate(() => ({ hidden: document.getElementById('busy').hidden, title: document.title, running: !!document.querySelector('.tool em.running') }));
    eq(after, { hidden: true, title: '파일상자', running: false });
  });

  await test('v14: exact cut without compressing — first frame is the asked one, lead-in reported', async () => {
    const r = await run(page, 'media-trim', ['clip-a.mp4'], { start: '2.5', end: '4.5', mode: 'copy' });
    eq(r.last, 'copy (edit list)');
    const m = await meta(page, r.names[0]);
    ok(Math.abs(m.dur - 2) < 0.1, `duration ${m.dur}`);
    const d = await frameDiff(page, r.names[0], 0.01, 'clip-a.mp4', 2.51);
    ok(d < 2, `first frame vs source at 2.5 s: ${d}`);
    ok(await frameDiff(page, r.names[0], 0.01, 'clip-a.mp4', 2.01) > 2, 'not the key frame before');
    // a long group of pictures: 5 s hidden in the file, and the note says so
    const g = await run(page, 'media-trim', ['long-gop.mp4'], { start: '5', end: '7', mode: 'copy' });
    ok(/앞부분 5\.\d초가 파일 안에 숨어 있음/.test(g.notes[0]), g.notes[0]);
    const x = await run(page, 'media-trim', ['long-gop.mp4'], { start: '5', end: '7', mode: 'exact' });
    ok(!/숨어/.test(x.notes[0]), x.notes[0]);
    ok(x.sizes[0] < g.sizes[0], 'compressed again: no hidden lead-in, smaller');
    // MKV with MP4-friendly codecs: moved into MP4, still exact
    const k = await run(page, 'media-trim', ['clip-a.mkv'], { start: '1.5', end: '3', mode: 'copy' });
    ok(k.names[0].endsWith('.mp4'), k.names[0]);
    ok(await frameDiff(page, k.names[0], 0.01, 'clip-a.mp4', 1.51) < 2, 'mkv cut exact');
  });

  await test('v14: cutting screen — mark start and end while watching, cut through the normal run', async () => {
    const id = await idOf(page, 'clip-a.mp4');
    await page.evaluate(id => window.filebox.openView('media-trim', [id]), id);
    await page.waitForFunction(() => { const v = document.querySelector('#sheetBody video.tr-media'); return v && v.readyState >= 1 && v.duration > 5; }, { timeout: 20000 });
    const seekTo = s => page.evaluate(s => new Promise(r => { const v = document.querySelector('#sheetBody video.tr-media'); v.onseeked = r; v.currentTime = s; }), s);
    await seekTo(1);
    await page.evaluate(() => [...document.querySelectorAll('#sheetBody .tr-marks button')][0].click());
    await seekTo(3);
    await page.evaluate(() => [...document.querySelectorAll('#sheetBody .tr-marks button')][1].click());
    eq(await page.$eval('#tr-start', e => e.value), '0:01');
    eq(await page.$eval('#tr-end', e => e.value), '0:03');
    // a mark between tenths keeps its milliseconds (not rounded to 0.1 s)
    await seekTo(2.567);
    await page.evaluate(() => [...document.querySelectorAll('#sheetBody .tr-marks button')][1].click());
    eq(await page.$eval('#tr-end', e => e.value), '0:02.567');
    await seekTo(3);
    await page.evaluate(() => [...document.querySelectorAll('#sheetBody .tr-marks button')][1].click());
    ok(await page.$eval('#sheetBody .tr-warn', e => !e.hidden && e.textContent.includes('다시 압축')), 'lead-in warning shown for the copy mode');
    // keyboard: one frame forward, I = start here
    await page.keyboard.press('ArrowRight');
    await page.waitForFunction(() => Math.abs(document.querySelector('#sheetBody video.tr-media').currentTime - (3 + 1 / 30)) < 0.02);
    await shot(page, 'v14-pc-trimmer');
    eq(await overflowScan(page, '#sheet'), []);
    const before = await page.evaluate(() => window.filebox.state.items.length);
    await page.evaluate(() => document.querySelector('#sheetBody .trimmer .btn.primary').click());
    await page.waitForFunction(n => window.filebox.state.items.length > n, { timeout: 30000 }, before);
    const last = await page.evaluate(() => window.filebox.state.items.at(-1).name);
    ok(/clip-a_0\.01-0\.03\.mp4$/.test(last), last);
    ok(Math.abs((await meta(page, last)).dur - 2) < 0.1, 'two seconds');
  });

  await test('v14: join — same set-up copied (instant), different ones compressed into the first frame', async () => {
    const c = await run(page, 'video-join', ['clip-a.mp4', 'clip-b.mp4'], { mode: 'auto' });
    eq(c.last, 'join: copy');
    const m = await meta(page, c.names[0]);
    ok(Math.abs(m.dur - 10) < 0.15, `duration ${m.dur}`);
    // the whole join sits 23 ms (the AAC encoder delay, under one frame) later: the nearest frame either side
    const ds = [];
    for (const tb of [0.97, 1.01, 1.04]) ds.push(await frameDiff(page, c.names[0], 7.01, 'clip-b.mp4', tb));
    ok(Math.min(...ds) < 2, `second clip follows the first: ${ds}`);
    eq(await kinds(page, c.names[0]), ['vide', 'soun']);
    const e = await run(page, 'video-join', ['clip-a.mp4', 'clip-c.mp4'], { mode: 'auto' });
    eq(e.last, 'join: x264');
    const me = await meta(page, e.names[0]);
    eq([me.w, me.h], [640, 360]);
    ok(Math.abs(me.dur - 9) < 0.2, `duration ${me.dur}`);
    eq(await kinds(page, e.names[0]), ['vide', 'soun'], 'silence added for the clip without sound');
  });

  await test('v14: turn and flip — MP4 by its display matrix (no new compression), pixel-exact', async () => {
    const r = await run(page, 'video-rotate', ['clip-a.mp4'], { action: 'cw' });
    eq(r.last, 'rotate: metadata');
    const m = await meta(page, r.names[0]);
    eq([m.w, m.h], [360, 640]);
    ok(await frameDiff(page, r.names[0], 1, 'clip-a.mp4', 1, 'cw') < 3, 'turned clockwise');
    // a mirror on top of a turn: what is seen gets mirrored
    const f = await run(page, 'video-rotate', [r.names[0]], { action: 'hflip' });
    const dm = await frameDiff(page, f.names[0], 1, 'clip-a.mp4', 1, 'cw-hflip');
    ok(dm < 3, `mirrored as seen (difference ${dm}, engine ${f.last})`);
    // mirrored twice = the original (the second time the mirrored file is made again, as seen)
    const m1 = await run(page, 'video-rotate', ['clip-a.mp4'], { action: 'hflip' });
    ok(await frameDiff(page, m1.names[0], 1, 'clip-a.mp4', 1, 'hflip') < 3, 'mirrored');
    const m2 = await run(page, 'video-rotate', [m1.names[0]], { action: 'hflip' });
    eq(m2.last, 'rotate: x264');
    ok(await frameDiff(page, m2.names[0], 1, 'clip-a.mp4', 1) < 6, 'back to the original');
    const k = await run(page, 'video-rotate', ['clip-a.mkv'], { action: 'cw' });
    eq(k.last, 'rotate: x264');
    eq((await meta(page, k.names[0])).w, 360);
  });

  await test('v14: crop — 9:16 from the middle; black borders found and removed', async () => {
    const r = await run(page, 'video-crop', ['clip-a.mp4'], { shape: '9:16', pos: 'center' });
    const m = await meta(page, r.names[0]);
    eq([m.w, m.h], [202, 360]);
    const b = await run(page, 'video-crop', ['bars.mp4'], { shape: 'auto' });
    const mb = await meta(page, b.names[0]);
    eq([mb.w, mb.h], [640, 264]);
    const err = await page.evaluate(async id => { try { await window.filebox.runOp('video-crop', [id], { shape: 'auto' }); return null; } catch (e) { return e.message; } }, await idOf(page, 'clip-a.mp4'));
    ok(/검은 테두리를 찾지 못했어요/.test(err || ''), err);
  });

  await test('v14: speed — 2x halves the length and keeps the sound', async () => {
    const r = await run(page, 'video-speed', ['clip-a.mp4'], { speed: '2', sound: true });
    const m = await meta(page, r.names[0]);
    ok(Math.abs(m.dur - 3) < 0.15, `duration ${m.dur}`);
    eq(await kinds(page, r.names[0]), ['vide', 'soun']);
  });

  await test('v14: sound — off (copy), replaced by a chosen file, levelled', async () => {
    const mute = await run(page, 'video-sound', ['clip-a.mp4'], { action: 'mute' });
    eq(await kinds(page, mute.names[0]), ['vide']);
    ok(mute.sizes[0] < (await page.evaluate(() => window.filebox.state.items.find(i => i.name === 'clip-a.mp4').blob.size)), 'smaller');
    const rep = await run(page, 'video-sound', ['clip-a.mp4', 'tone-440.wav'], { action: 'replace' });
    eq(await kinds(page, rep.names[0]), ['vide', 'soun']);
    ok(Math.abs((await meta(page, rep.names[0])).dur - 6) < 0.15, 'the picture decides the length');
    const lvl = await run(page, 'video-sound', ['clip-a.mp4'], { action: 'normalize' });
    eq(await kinds(page, lvl.names[0]), ['vide', 'soun']);
  });

  await test('v14: frames — one picture, several, one sheet', async () => {
    const one = await run(page, 'video-frames', ['clip-a.mp4'], { mode: 'one', at: '1.5', format: 'png' });
    eq(one.last, 'frames: webcodecs');
    ok(/clip-a_0-01_5\.png$/.test(one.names[0]), one.names[0]);
    eq(one.notes[0], '640×360');
    const many = await run(page, 'video-frames', ['clip-a.mp4'], { mode: 'many', count: '4', format: 'jpg' });
    eq(many.names.length, 4);
    const sheet = await run(page, 'video-frames', ['clip-a.mp4'], { mode: 'sheet', count: '8', format: 'png' });
    eq(sheet.names.length, 1);
    ok(sheet.notes[0].includes('8'), sheet.notes[0]);
  });

  await test('v14: size target — under the limit and close to it', async () => {
    const big = await page.evaluate(() => window.filebox.state.items.find(i => i.name === 'big.mp4').blob.size);
    ok(big > 3e6, `big clip ${big}`);
    const r = await run(page, 'video-target', ['big.mp4'], { size: 'custom', mb: 2 });
    ok(r.sizes[0] <= 2e6 && r.sizes[0] > 1.5e6, `size ${r.sizes[0]}`);
    ok(r.notes[0].includes('/ 2 MB'), r.notes[0]);
    // a batch: the file that is small already is skipped, the other is done
    const both = await run(page, 'video-target', ['big.mp4', 'clip-a.mp4'], { size: 'custom', mb: 2 });
    eq(both.names.length, 1);
    const err = await page.evaluate(async id => { try { await window.filebox.runOp('video-target', [id], { size: '8' }); return null; } catch (e) { return e.message; } }, await idOf(page, 'clip-a.mp4'));
    ok(/줄일 필요가 없어요/.test(err || ''), err);
  });

  await test('v14: convert "원본 그대로" moves MKV into MP4; already-small H.264 is not compressed again', async () => {
    const k = await run(page, 'video-convert', ['clip-a.mkv'], { format: 'mp4', height: '0', quality: 'keep' });
    eq(k.last, 'remux');
    ok(k.notes[0].includes('화질 그대로'), k.notes[0]);
    ok(await frameDiff(page, k.names[0], 2, 'clip-a.mp4', 2) < 1, 'same pictures');
    const low = await run(page, 'video-convert', ['low.mp4'], { format: 'mp4', height: '0', quality: 'normal' });
    ok(low.notes[0].includes('이미 작게 압축돼 있어'), low.notes[0]);
    const n = await run(page, 'video-convert', ['clip-a.mp4'], { format: 'mp4', height: '0', quality: 'normal' });
    ok(!n.notes[0].includes('이미 작게'), 'a normal file is still compressed');
  });

  await test('v14: English — the new tools and the cutting screen have no Korean left', async () => {
    await page.evaluate(() => document.querySelector('[data-lang="en"]')?.click());
    const leftovers = [];
    for (const op of ['video-join', 'video-rotate', 'video-crop', 'video-speed', 'video-sound', 'video-frames', 'video-target', 'media-trim', 'video-convert']) {
      const ids = op === 'video-join' ? [await idOf(page, 'clip-a.mp4'), await idOf(page, 'clip-b.mp4')] : [await idOf(page, 'clip-a.mp4')];
      await page.evaluate(ids => window.filebox.select(ids), ids);
      const txt = await page.evaluate(op => { document.querySelector(`.tool[data-op="${op}"]`).click(); const f = document.getElementById('opForm'); return [...f.querySelectorAll('h3,.desc,label span,small,option')].map(e => e.textContent).join(' | '); }, op);
      if (/[가-힣]/.test(txt)) leftovers.push(`${op}: ${txt.match(/[^|]*[가-힣][^|]*/g).slice(0, 3).join(' / ')}`);
    }
    await page.evaluate(id => window.filebox.openView('media-trim', [id]), await idOf(page, 'clip-a.mp4'));
    await page.waitForSelector('#sheetBody .trimmer');
    const tr = await page.$eval('#sheetBody .trimmer', e => e.innerText + [...e.querySelectorAll('[aria-label],option')].map(x => x.getAttribute('aria-label') || x.textContent).join(' '));
    if (/[가-힣]/.test(tr)) leftovers.push(`trimmer: ${tr.match(/[^\n]*[가-힣][^\n]*/g).slice(0, 3).join(' / ')}`);
    await page.evaluate(() => document.getElementById('sheet').close());
    await page.evaluate(() => document.querySelector('[data-lang="ko"]')?.click());
    eq(leftovers, []);
  });

  await test('v14: help names the maker on GitHub', async () => {
    await page.evaluate(() => document.getElementById('aboutBtn').click());
    const a = await page.$eval('#sheetBody a[href="https://github.com/kraewon7422"]', e => e.textContent);
    eq(a, '@kraewon7422');
    await page.evaluate(() => document.getElementById('sheet').close());
  });

  await test('v14 phone: cutting screen and busy sign fit at 390 px', async () => {
    const ph = await openApp(browser, { width: 390, height: 844, dpr: 3, mobile: true });
    await makeClips(ph);
    const id = await idOf(ph, 'clip-a.mp4');
    await ph.evaluate(id => window.filebox.openView('media-trim', [id]), id);
    await ph.waitForFunction(() => document.querySelector('#sheetBody video.tr-media')?.readyState >= 2, { timeout: 20000 });
    await new Promise(r => setTimeout(r, 400));
    await shot(ph, 'v14-phone-trimmer');
    eq(await overflowScan(ph, '#sheet'), []);
    await ph.evaluate(() => document.getElementById('sheet').close());
    const bid = await idOf(ph, 'big.mp4');
    const p = ph.evaluate(id => window.filebox.runOp('video-convert', [id], { format: 'mp4', height: '360', quality: 'high' }).then(() => 'done'), bid);
    await ph.waitForFunction(() => !document.getElementById('busy').hidden, { timeout: 20000 });
    await new Promise(r => setTimeout(r, 1500));
    await shot(ph, 'v14-phone-busy');
    eq(await overflowScan(ph, '#busy'), []);
    eq(await p, 'done');
    await ph.close();
  });

  eq(errors, [], 'no page errors');
  await page.close();
}
