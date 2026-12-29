// v5: media tools (ffmpeg.wasm). Every result is checked with the browser's own decoders.
import { join } from 'node:path';
import { openApp, upload, shot, overflowScan, S } from './lib.mjs';

export default async function ({ browser, test, eq, ok }) {
  const page = await openApp(browser, { width: 1440, height: 900 });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await upload(page, ['sample-mp4v.mp4', 'sample-mjpg.avi', 'tone-440.wav'].map(f => join(S, f)));
  const id = name => page.evaluate(n => [...window.filebox.state.items].reverse().find(i => i.name === n).id, name);
  const run = (op, name, params) => page.evaluate(async (op, id, params) => (await window.filebox.runOp(op, [id], params)).map(i => i.name), op, name, params);
  const runErr = (op, idv, params) => page.evaluate(async (op, id, params) => { try { await window.filebox.runOp(op, [id], params); return null; } catch (e) { return e.message; } }, op, idv, params);
  // play a result in a <video>/<audio> element: duration and picture size as the browser sees them
  const playInfo = name => page.evaluate(n => new Promise((res, rej) => {
    const it = [...window.filebox.state.items].reverse().find(i => i.name === n);
    const el = document.createElement(it.det.kind === 'audio' ? 'audio' : 'video');
    el.muted = true; el.preload = 'auto';
    el.onloadeddata = () => res({ duration: el.duration, w: el.videoWidth || 0, h: el.videoHeight || 0, kind: it.det.kind, ext: it.det.ext });
    el.onerror = () => rej(new Error(`cannot play ${n}: ${el.error?.message || el.error?.code}`));
    el.src = URL.createObjectURL(it.blob);
  }), name);
  // decode sound fully and count zero crossings → its pitch
  const soundInfo = name => page.evaluate(async n => {
    const it = [...window.filebox.state.items].reverse().find(i => i.name === n);
    const buf = await new OfflineAudioContext(1, 1, 44100).decodeAudioData(await it.blob.arrayBuffer());
    const d = buf.getChannelData(0);
    const from = Math.floor(d.length * 0.2), to = Math.floor(d.length * 0.8);
    let z = 0; for (let i = from + 1; i < to; i++) if ((d[i - 1] < 0) !== (d[i] < 0)) z++;
    return { duration: buf.duration, hz: Math.round(z / 2 / ((to - from) / buf.sampleRate)), ext: it.det.ext };
  }, name);

  await test('v5: samples are seen as video, video and sound', async () => {
    const kinds = await page.evaluate(() => window.filebox.state.items.map(i => `${i.name}:${i.det.kind}`));
    eq(kinds, ['sample-mp4v.mp4:video', 'sample-mjpg.avi:video', 'tone-440.wav:audio']);
  });

  await test('v5 setup: the engine joins the tone and a video into clip.mp4 (H.264 + AAC)', async () => {
    const r = await page.evaluate(async () => {
      const F = await import('/js/lib/ffmpeg.js');
      const get = n => window.filebox.state.items.find(i => i.name === n).blob.arrayBuffer().then(b => new Uint8Array(b));
      const { files } = await F.ffmpeg([{ name: 'v.mp4', data: await get('sample-mp4v.mp4') }, { name: 'a.wav', data: await get('tone-440.wav') }],
        ['-i', 'v.mp4', '-i', 'a.wav', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', 'clip.mp4'], ['clip.mp4']);
      await window.filebox.addFiles([new File([files['clip.mp4']], 'clip.mp4', { type: 'video/mp4' })]);
      return files['clip.mp4'].length;
    });
    ok(r > 5000, `clip.mp4 ${r} bytes`);
    const p = await playInfo('clip.mp4');
    ok(Math.abs(p.duration - 2) < 0.3 && p.w === 320, JSON.stringify(p));
  });

  await test('v5 sound out of a video: MP3 at 440 Hz, 2 s', async () => {
    const [name] = await run('audio-extract', await id('clip.mp4'), { format: 'mp3', kbps: '128' });
    eq(name, 'clip.mp3');
    const s = await soundInfo(name);
    ok(Math.abs(s.duration - 2) < 0.25 && Math.abs(s.hz - 440) < 15 && s.ext === 'mp3', JSON.stringify(s));
  });

  await test('v5 sound out of a silent video is refused with a clear message', async () => {
    const err = await runErr('audio-extract', await id('sample-mjpg.avi'), { format: 'mp3' });
    ok(err?.includes('소리가 없는'), String(err));
  });

  for (const fmt of ['m4a', 'flac', 'ogg', 'mp3']) {
    await test(`v5 sound conversion: WAV → ${fmt.toUpperCase()} decodes to the same tone`, async () => {
      const [name] = await run('audio-convert', await id('tone-440.wav'), { format: fmt, kbps: '192' });
      eq(name, `tone-440.${fmt}`);
      const s = await soundInfo(name);
      ok(Math.abs(s.duration - 2) < 0.25 && Math.abs(s.hz - 440) < 15 && s.ext === fmt, JSON.stringify(s));
    });
  }

  await test('v5 video conversion: AVI (MJPEG) → MP4 plays in the browser, never upscaled', async () => {
    const [name] = await run('video-convert', await id('sample-mjpg.avi'), { format: 'mp4', height: '480', quality: 'normal', mute: false });
    eq(name, 'sample-mjpg.mp4');
    const p = await playInfo(name);
    ok(p.ext === 'mp4' && p.w === 320 && p.h === 240 && Math.abs(p.duration - 2) < 0.3, JSON.stringify(p));
  });

  await test('v5 video conversion: 1280x720 → 480p MP4 is 854x480', async () => {
    await upload(page, [join(S, 'sample-720p.mp4')]);
    const [name] = await run('video-convert', await id('sample-720p.mp4'), { format: 'mp4', height: '480', quality: 'small', mute: false });
    const p = await playInfo(name);
    ok(p.w === 854 && p.h === 480, JSON.stringify(p));
  });

  await test('v5 video conversion: MP4 (MPEG-4 part 2) → WebM plays; clip → MP4 keeps sound', async () => {
    const [webm] = await run('video-convert', await id('sample-mp4v.mp4'), { format: 'webm', height: '0', quality: 'small', mute: false });
    eq(webm, 'sample-mp4v.webm');
    const p = await playInfo(webm);
    ok(p.ext === 'webm' && p.w === 320 && p.duration > 1.5, JSON.stringify(p));
    const [mp4] = await run('video-convert', await id('clip.mp4'), { format: 'mp4', height: '480', quality: 'small', mute: false });
    eq(mp4, 'clip_변환.mp4', 'same type gets a suffix');
    const s = await soundInfo(mp4);
    ok(Math.abs(s.hz - 440) < 15, `sound kept: ${JSON.stringify(s)}`);
  });

  const engine = () => page.evaluate(async () => (await import('/js/ops/media.js')).engines.last);
  const setFast = on => page.evaluate(async v => { (await import('/js/ops/media.js')).engines.webcodecs = v; }, on);
  // the v9.2 tests below are about the browser-codec path: on this desktop page MP4 would go to x264 first (v12)
  await page.evaluate(async () => { (await import('/js/ops/media.js')).engines.x264First = false; });
  await test('v9.2: an H.264 MP4 is converted by the browser codecs (WebCodecs), never upscaled; MPEG-4 part 2 and AVI fall back to ffmpeg with a reason', async () => {
    const [name] = await run('video-convert', await id('clip.mp4'), { format: 'mp4', height: '720', quality: 'normal', mute: false });
    eq(await engine(), 'webcodecs:avc');
    const p = await playInfo(name);
    ok(p.w === 320 && p.h === 240 && Math.abs(p.duration - 2) < 0.3, JSON.stringify(p));
    const s = await soundInfo(name);
    ok(Math.abs(s.hz - 440) < 15, `sound kept: ${JSON.stringify(s)}`);
    await run('video-convert', await id('sample-mp4v.mp4'), { format: 'mp4', height: '0', quality: 'normal', mute: false });
    ok(/^ffmpeg \(cannot decode/.test(await engine()), await engine());
    await run('video-convert', await id('sample-mjpg.avi'), { format: 'mp4', height: '0', quality: 'normal', mute: false });
    ok(/^ffmpeg \(container/.test(await engine()), await engine());
  });
  await test('v9.2: clip with sound → WebM on the browser codecs keeps the 440 Hz tone; the same with ffmpeg forced', async () => {
    const [webm] = await run('video-convert', await id('clip.mp4'), { format: 'webm', height: '0', quality: 'normal', mute: false });
    ok((await engine()).startsWith('webcodecs:vp'), await engine());
    const s = await soundInfo(webm);
    ok(Math.abs(s.hz - 440) < 15, `sound kept: ${JSON.stringify(s)}`);
    await setFast(false);
    const [mp4] = await run('video-convert', await id('clip.mp4'), { format: 'mp4', height: '0', quality: 'small', mute: true });
    eq(await engine(), 'ffmpeg');
    ok((await playInfo(mp4)).h === 240);
    await setFast(true);
  });
  await test('v9.2: mute on the fast path gives a video with no sound track', async () => {
    const [name] = await run('video-convert', await id('clip.mp4'), { format: 'mp4', height: '0', quality: 'small', mute: true });
    eq(await engine(), 'webcodecs:avc');
    const tracks = await page.evaluate(async n => {
      const it = [...window.filebox.state.items].reverse().find(i => i.name === n);
      const M = await import('/vendor/mediabunny/mediabunny.min.mjs');
      const inp = new M.Input({ source: new M.BlobSource(it.blob), formats: M.ALL_FORMATS });
      return (await inp.getTracks()).map(t => t.type);
    }, name);
    eq(tracks, ['video']);
  });

  await test('v5 GIF: 1 s from 1.0 s at 8 fps → about 8 frames, 320 wide, starting at 1.0 s', async () => {
    const [name] = await run('make-gif', await id('clip.mp4'), { start: '1', length: 1, width: '480', fps: '8' });
    eq(name, 'clip.gif');
    const g = await page.evaluate(async n => {
      const it = [...window.filebox.state.items].reverse().find(i => i.name === n);
      const bytes = new Uint8Array(await it.blob.arrayBuffer());
      const dec = new ImageDecoder({ data: bytes, type: 'image/gif' });
      await dec.tracks.ready;
      const at = async k => {
        const f = await dec.decode({ frameIndex: k });
        // where is the red square? (it moves right: x ≈ 20 + 12.6·frame; at 1.0 s ≈ 146-206)
        const c = new OffscreenCanvas(f.image.displayWidth, f.image.displayHeight);
        const g = c.getContext('2d'); g.drawImage(f.image, 0, 0);
        const px = g.getImageData(0, 120, c.width, 1).data;
        const red = []; for (let x = 0; x < c.width; x++) { const [r, gg, b] = px.slice(x * 4, x * 4 + 3); if (r > 150 && gg < 110 && b < 110) red.push(x); }
        return { w: f.image.displayWidth, x: red.length ? Math.round((red[0] + red.at(-1)) / 2) : null, width: red.length };
      };
      const count = dec.tracks.selectedTrack.frameCount, first = await at(0), last = await at(count - 1);
      return { head: String.fromCharCode(...bytes.slice(0, 6)), frames: count, w: first.w, squareX: first.x, lastX: last.x, lastWidth: last.width, engine: (await import('/js/ops/media.js')).engines.gif };
    }, name);
    ok(g.head === 'GIF89a' && g.frames >= 6 && g.frames <= 10 && g.w === 320, JSON.stringify(g));
    ok(g.squareX > 150 && g.squareX < 215, `first frame is from 1.0 s: ${JSON.stringify(g)}`);
    eq(g.engine, 'own', 'our encoder (v12), not ffmpeg');
    // the last frame is built from transparent pieces over the earlier ones: the square moved on and is whole
    ok(g.lastX > g.squareX + 40 && g.lastWidth > 20 && g.lastWidth < 70, `last frame: ${JSON.stringify(g)}`);
  });

  await test('v5 GIF: a start past the end is refused', async () => {
    const err = await runErr('make-gif', await id('clip.mp4'), { start: '0:30', length: 2 });
    ok(err?.includes('길이'), String(err));
  });

  await test('v12 GIF: stop while our encoder works ends at once, and the next GIF still comes out', async () => {
    const vid = await id('clip.mp4');
    const res = await page.evaluate(async id => {
      const t0 = performance.now();
      const p = window.filebox.runOp('make-gif', [id], { start: '0', length: 2, width: '480', fps: '15' }).then(() => 'done', e => `stopped:${e.name}`);
      for (let i = 0; i < 300 && !document.getElementById('progMsg').textContent.includes('변환 중'); i++) await new Promise(r => setTimeout(r, 5));
      document.getElementById('cancelBtn').click();
      return { r: await p, ms: performance.now() - t0 };
    }, vid);
    ok(res.r === 'done' || res.r.startsWith('stopped'), JSON.stringify(res));
    ok(res.ms < 10000, `stopped in ${res.ms} ms`);
    const [name] = await run('make-gif', vid, { start: '0', length: 1, width: '320', fps: '8' });
    ok(/\.gif$/.test(name), name);
  });

  await test('v5: stopping a conversion works, and the next one still runs', async () => {
    const vid = await id('clip.mp4');
    const res = await page.evaluate(async id => {
      const p = window.filebox.runOp('video-convert', [id], { format: 'webm', height: '0', quality: 'high' }).then(() => 'done', e => `stopped:${e.name}`);
      // wait until the conversion itself runs, then stop it
      for (let i = 0; i < 200 && !document.getElementById('progMsg').textContent.includes('변환 중'); i++) await new Promise(r => setTimeout(r, 10));
      document.getElementById('cancelBtn').click();
      return p;
    }, vid);
    ok(res === 'stopped:AbortError' || res === 'stopped:Error', res);
    ok(await page.evaluate(() => document.getElementById('logList').textContent.includes('멈춤')), 'logged as stopped');
    const [name] = await run('audio-convert', await id('tone-440.wav'), { format: 'wav' });
    const s = await soundInfo(name);
    ok(Math.abs(s.hz - 440) < 15, JSON.stringify(s));
  });

  for (const [w, hgt, dpr, mobile, tag] of [[1440, 900, 1, false, 'desk'], [390, 844, 3, true, 'phone']]) {
    await test(`v5 tools panel (${tag}): media drawer, form, no overflow`, async () => {
      const p = tag === 'desk' ? page : await openApp(browser, { width: w, height: hgt, dpr, mobile });
      if (p !== page) await upload(p, [join(S, 'sample-mjpg.avi')]);
      const vid = await p.evaluate(() => window.filebox.state.items.find(i => i.name === 'sample-mjpg.avi').id);
      await p.evaluate(id => window.filebox.select([id]), vid);
      const tools = await p.$$eval('.tool:not([aria-disabled="true"]) b', els => els.map(e => e.textContent));
      ok(['소리 추출', '영상 변환', 'GIF 만들기'].every(x => tools.includes(x)), tools.join(','));
      await p.$$eval('.tool', els => els.find(e => e.textContent.includes('GIF 만들기')).click());
      await p.waitForSelector('#opForm:not([hidden])');
      await shot(p, `v5-${tag}-gif-form`);
      eq(await overflowScan(p), [], 'overflow');
      if (p !== page) await p.close();
    });
  }

  await test('v12: high quality runs x264 on several cores (isolated page); a failing multi-core engine falls back to one core', async () => {
    const threads = () => page.evaluate(async () => (await import('/js/ops/media.js')).engines.threads);
    ok(await page.evaluate(() => crossOriginIsolated), 'page is isolated');
    await page.evaluate(async () => { (await import('/js/ops/media.js')).engines.x264First = true; });
    const [norm] = await run('video-convert', await id('clip.mp4'), { format: 'mp4', height: '0', quality: 'normal', mute: false });
    eq(await engine(), 'ffmpeg (x264 first)');
    ok(await threads() > 1, `normal: threads ${await threads()}`);
    ok(Math.abs((await soundInfo(norm)).hz - 440) < 15, 'sound kept');
    const [hi] = await run('video-convert', await id('clip.mp4'), { format: 'mp4', height: '0', quality: 'high', mute: false });
    ok(await threads() > 1, `threads ${await threads()}`);
    const p = await playInfo(hi);
    ok(p.h === 240 && Math.abs(p.duration - 2) < 0.3, JSON.stringify(p));
    await page.evaluate(async () => { (await import('/js/lib/ffmpeg.js')).testHooks.failMt = true; });
    const [again] = await run('video-convert', await id('clip.mp4'), { format: 'mp4', height: '0', quality: 'high', mute: false });
    await page.evaluate(async () => { (await import('/js/lib/ffmpeg.js')).testHooks.failMt = false; });
    eq(await threads(), 1, 'fell back to one core');
    ok((await playInfo(again)).h === 240, 'fallback result plays');
    // an engine that goes silent (here: before its first command) is stopped by the watchdog and the job redone
    await page.evaluate(async () => { const h = (await import('/js/lib/ffmpeg.js')).testHooks; h.hangMt = true; h.stallMs = 3000; });
    const t0 = Date.now();
    const [third] = await run('video-convert', await id('clip.mp4'), { format: 'mp4', height: '0', quality: 'high', mute: false });
    await page.evaluate(async () => { const h = (await import('/js/lib/ffmpeg.js')).testHooks; h.hangMt = false; h.stallMs = null; });
    eq(await threads(), 1, 'hang → one core');
    ok(Date.now() - t0 < 60000, `recovered in ${Date.now() - t0} ms`);
    ok((await playInfo(third)).h === 240, 'result after a hang plays');
  });
  await test('v5: no page errors', async () => { eq(errors, []); });
  await page.close();
}
