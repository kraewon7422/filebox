// filebox benchmark: the same files through filebox (headless Chrome) and through native tools.
//
//   python bench/make_corpus.py                 (once: bench/corpus/)
//   node bench/bench.mjs [label] [section...]   label = before | after | ...; sections: archive pdf video edit images bgremove ocr hwp
//   node bench/bench.mjs report                 → bench/REPORT.md from bench/results/*.json
//
// Every filebox number is measured inside the page (performance.now around window.filebox.runOp), after the
// engine for that section has been loaded once, so "cold start" (download + compile) is reported separately.
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, appendFileSync, rmSync, statSync } from 'node:fs';
import { join, basename } from 'node:path';
import { pathToFileURL } from 'node:url';
import { startServer, launch, openApp, root } from '../tests/lib.mjs';

const C = join(root, 'bench', 'corpus');
const OUTD = join(root, 'bench', 'out');
const RES = join(root, 'bench', 'results');
mkdirSync(OUTD, { recursive: true }); mkdirSync(RES, { recursive: true });

const py = (...args) => {
  const r = spawnSync('python', [join(root, 'bench', 'metrics.py'), ...args], { encoding: 'utf8', maxBuffer: 1 << 26 });
  if (r.status !== 0) throw new Error(`metrics.py ${args[0]}: ${r.stderr.slice(-800)}`);
  return JSON.parse(r.stdout.trim().split('\n').pop());
};
const FFMPEG = (() => { const r = spawnSync('python', ['-c', 'import imageio_ffmpeg as i;print(i.get_ffmpeg_exe())'], { encoding: 'utf8' }); return r.stdout.trim(); })();
const ff = args => {
  const t = performance.now();
  const r = spawnSync(FFMPEG, ['-hide_banner', '-nostdin', '-y', ...args], { encoding: 'utf8', maxBuffer: 1 << 26 });
  if (r.status !== 0) throw new Error(`ffmpeg: ${r.stderr.slice(-600)}`);
  return { seconds: (performance.now() - t) / 1000, log: r.stderr };
};
const videoSsim = (ref, test, height) => {
  // in_range=auto: a full-range (pc) output is brought to the usual range first, as a player does
  const { log } = ff(['-i', test, '-i', ref, '-lavfi', `[0:v]scale=in_range=auto:out_range=tv,format=yuv420p[t];[1:v]scale=-2:${height}:flags=bicubic[r];[t][r]ssim`, '-f', 'null', '-']);
  return +(/All:([\d.]+)/.exec(log)?.[1] ?? NaN);
};
const sz = p => statSync(p).size;
const MB = b => +(b / 2 ** 20).toFixed(2);

/* ── page helpers ── */
async function app(browser) {
  const page = await openApp(browser, { width: 1440, height: 900 });
  page.setDefaultTimeout(30 * 60 * 1000);
  await page.exposeFunction('__save', (path, b64, first) => {
    const buf = Buffer.from(b64, 'base64');
    if (first) writeFileSync(path, buf); else appendFileSync(path, buf);
  });
  return page;
}
async function add(page, paths) {
  const before = await page.evaluate(() => window.filebox.state.items.length);
  const input = await page.$('#file');
  for (let i = 0; i < paths.length; i += 100) await input.uploadFile(...paths.slice(i, i + 100));
  await page.waitForFunction(n => window.filebox.state.items.length >= n, { timeout: 600000 }, before + paths.length);
  // the background checks of freshly added files (type, privacy scan) finish first: a run measures only the tool
  await page.waitForFunction(() => window.filebox.state.items.every(i => !i.annotating && i.det), { timeout: 600000 });
  return page.evaluate(names => names.map(n => [...window.filebox.state.items].reverse().find(i => i.name === n).id), paths.map(p => basename(p)));
}
/** run an op on item ids; returns { ms, outs: [{name, size}] } and leaves the results on the workbench */
const run = (page, op, ids, params = {}) => page.evaluate(async (op, ids, params) => {
  const t = performance.now();
  const outs = await window.filebox.runOp(op, ids, params);
  return { ms: performance.now() - t, outs: outs.map(o => ({ name: o.name, size: o.blob.size, id: o.id })) };
}, op, ids, params);
/** copy a workbench item to disk */
async function save(page, id, path) {
  await page.evaluate(async (id, path) => {
    const it = window.filebox.state.items.find(i => i.id === id);
    const STEP = 6 * 2 ** 20;
    for (let o = 0, first = true; o < it.blob.size || first; o += STEP, first = false) {
      const b64 = await new Promise(r => { const fr = new FileReader(); fr.onload = () => r(String(fr.result).split(',')[1] || ''); fr.readAsDataURL(it.blob.slice(o, o + STEP)); });
      await window.__save(path, b64, first);
    }
  }, id, path);
  return path;
}
const clear = page => page.evaluate(() => { const ids = window.filebox.state.items.map(i => i.id); window.filebox.remove?.(ids); });

/* ── sections ── */
const SECTIONS = {
  async archive(browser) {
    const page = await app(browser);
    const r = {};
    const [zip, txz] = await add(page, [join(C, 'archive.zip'), join(C, 'archive.tar.xz')]);
    let a = await run(page, 'unpack', [zip]);
    r.unzip = { filebox: a.ms / 1000, files: a.outs.length, native: py('unzip', join(C, 'archive.zip'), join(OUTD, 'unzip')).seconds };
    a = await run(page, 'unpack', [txz]);
    r.untarxz = { filebox: a.ms / 1000, files: a.outs.length, native: py('untar', join(C, 'archive.tar.xz'), join(OUTD, 'untar')).seconds };
    await page.close();
    const p2 = await app(browser);
    const files = readdirSync(join(C, 'pack')).map(f => join(C, 'pack', f));
    const ids = await add(p2, files);
    a = await run(p2, 'pack-zip', ids, { name: 'bench.zip' });
    const n = py('zip', join(C, 'pack'), join(OUTD, 'native.zip'));
    r.zip = { filebox: a.ms / 1000, fileboxMB: MB(a.outs[0].size), native: n.seconds, nativeMB: MB(n.bytes) };
    // v11: 7Z / TAR.GZ / TAR.XZ against native zlib and liblzma (same methods, C, one thread)
    const gz = py('targz', join(C, 'pack'), join(OUTD, 'native.tar.gz')), xz = py('tarxz', join(C, 'pack'), join(OUTD, 'native.tar.xz'));
    for (const [key, format, ref] of [['targz', 'tar.gz', gz], ['tarxz', 'tar.xz', xz], ['sevenz', '7z', xz]]) {
      a = await run(p2, 'pack-archive', ids, { format, level: '5', name: 'bench', password: '' });
      r[key] = { filebox: a.ms / 1000, fileboxMB: MB(a.outs[0].size), native: ref.seconds, nativeMB: MB(ref.bytes) };
    }
    await p2.close();
    return r;
  },

  async pdf(browser) {
    const page = await app(browser);
    const src = join(C, 'photos.pdf');
    const info = py('pdf-info', src);
    const [id] = await add(page, [src]);
    const r = { sourceMB: MB(info.bytes), pages: info.pages };
    for (const target of [8, 3]) {
      const a = await run(page, 'pdf-compress', [id], { targetMB: target, gray: false });
      const out = await save(page, a.outs[0].id, join(OUTD, `fb-compress-${target}.pdf`));
      const fi = py('pdf-info', out), fs = py('pdf-ssim', src, out);
      r[`fb_${target}MB`] = { seconds: a.ms / 1000, MB: MB(fi.bytes), textKept: +(fi.chars / info.chars).toFixed(3), ssim: +fs.mean.toFixed(4) };
    }
    for (const dpi of [150, 96]) {
      const n = py('pdf-compress', src, join(OUTD, `native-${dpi}.pdf`), String(dpi));
      const ni = py('pdf-info', join(OUTD, `native-${dpi}.pdf`)), ns = py('pdf-ssim', src, join(OUTD, `native-${dpi}.pdf`));
      r[`pymupdf_${dpi}dpi`] = { seconds: n.seconds, MB: MB(n.bytes), textKept: +(ni.chars / info.chars).toFixed(3), ssim: +ns.mean.toFixed(4) };
    }
    await page.close();
    return r;
  },

  async video(browser) {
    const page = await app(browser);
    const src = join(C, 'video-1080p.mp4');
    const [id] = await add(page, [src]);
    const cold = await page.evaluate(async id => { // engine download + compile, then read the streams
      const t = performance.now();
      const F = await import('/js/lib/ffmpeg.js');
      const it = window.filebox.state.items.find(i => i.id === id);
      await F.probe('in.mp4', new Uint8Array(await it.blob.arrayBuffer()));
      return performance.now() - t;
    }, id);
    const r = { coldStart: cold / 1000, durationS: 30 };
    let a = await run(page, 'video-convert', [id], { format: 'mp4', height: '720', quality: 'normal', mute: false });
    let out = await save(page, a.outs[0].id, join(OUTD, 'fb-720.mp4'));
    r.to720 = { filebox: a.ms / 1000, fileboxMB: MB(sz(out)), fileboxSsim: videoSsim(src, out, 720) };
    const n = ff(['-i', src, '-map', '0:V:0', '-map', '0:a:0', '-vf', 'scale=-2:720', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '24', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k', join(OUTD, 'native-720.mp4')]);
    Object.assign(r.to720, { native: n.seconds, nativeMB: MB(sz(join(OUTD, 'native-720.mp4'))), nativeSsim: videoSsim(src, join(OUTD, 'native-720.mp4'), 720) });
    a = await run(page, 'video-convert', [id], { format: 'mp4', height: '720', quality: 'high', mute: false });
    out = await save(page, a.outs[0].id, join(OUTD, 'fb-720-high.mp4'));
    r.to720high = { filebox: a.ms / 1000, fileboxMB: MB(sz(out)), fileboxSsim: videoSsim(src, out, 720) };
    a = await run(page, 'audio-extract', [id], { format: 'mp3', kbps: '192' });
    r.mp3 = { filebox: a.ms / 1000, native: ff(['-i', src, '-vn', '-c:a', 'libmp3lame', '-b:a', '192k', join(OUTD, 'native.mp3')]).seconds };
    a = await run(page, 'make-gif', [id], { start: '5', length: 4, width: '480', fps: '12' });
    const fbGif = await save(page, a.outs[0].id, join(OUTD, 'fb.gif'));
    // v12: quality too: SSIM of every GIF frame against the same seconds of the source, scaled the same way
    const gifSsim = gif => +(/All:([\d.]+)/.exec(ff(['-i', gif, '-ss', '5', '-t', '4', '-i', src, '-lavfi', '[0:v]format=yuv444p,setpts=N/12/TB[t];[1:v]fps=12,scale=480:-2:flags=lanczos,format=yuv444p,setpts=N/12/TB[r];[t][r]ssim=shortest=1', '-f', 'null', '-']).log)?.[1] ?? NaN);
    r.gif = { filebox: a.ms / 1000, fileboxMB: MB(a.outs[0].size), fileboxSsim: gifSsim(fbGif),
      native: ff(['-ss', '5', '-t', '4', '-i', src, '-vf', 'fps=12,scale=480:-2:flags=lanczos,split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=4', '-loop', '0', join(OUTD, 'native.gif')]).seconds };
    Object.assign(r.gif, { nativeMB: MB(sz(join(OUTD, 'native.gif'))), nativeSsim: gifSsim(join(OUTD, 'native.gif')) });
    await page.close();
    return r;
  },

  // v14: editing. Most tools skip new compression; the ones that must compress are timed against native ffmpeg
  // with the same encoder settings, and the size target against native 2-pass.
  async edit(browser) {
    const page = await app(browser);
    const src = join(C, 'video-1080p.mp4');
    const [id] = await add(page, [src]);
    await page.evaluate(async id => { const F = await import('/js/lib/ffmpeg.js'); const it = window.filebox.state.items.find(i => i.id === id); await F.probe('in.mp4', new Uint8Array(await it.blob.arrayBuffer())); }, id);
    const r = {};
    // a 10 s cut from 7.3 s
    let a = await run(page, 'media-trim', [id], { start: '7.3', end: '17.3', mode: 'copy' });
    const cut = await save(page, a.outs[0].id, join(OUTD, 'fb-cut.mp4'));
    const firstDiff = (test, at) => +(/All:([\d.]+)/.exec(ff(['-i', test, '-ss', String(at), '-i', src, '-lavfi', '[0:v]trim=end_frame=1,setpts=PTS-STARTPTS[a];[1:v]trim=end_frame=1,setpts=PTS-STARTPTS[b];[a][b]ssim', '-f', 'null', '-']).log)?.[1] ?? NaN);
    r.cutExact = { filebox: a.ms / 1000, fileboxFirstFrameSsim: firstDiff(cut, 7.3),
      nativeCopy: ff(['-ss', '7.3', '-i', src, '-t', '10', '-c', 'copy', join(OUTD, 'native-cut-copy.mp4')]).seconds, nativeCopyFirstFrameSsim: firstDiff(join(OUTD, 'native-cut-copy.mp4'), 7.3),
      nativeReencode: ff(['-ss', '7.3', '-i', src, '-t', '10', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-c:a', 'copy', join(OUTD, 'native-cut-enc.mp4')]).seconds };
    // join the source with itself
    const [id2] = await add(page, [src]);
    a = await run(page, 'video-join', [id, id2], { mode: 'auto' });
    writeFileSync(join(OUTD, 'list.txt'), `file '${src.replace(/\\/g, '/')}'\nfile '${src.replace(/\\/g, '/')}'\n`);
    r.join = { filebox: a.ms / 1000, fileboxMB: MB(a.outs[0].size), native: ff(['-f', 'concat', '-safe', '0', '-i', join(OUTD, 'list.txt'), '-c', 'copy', join(OUTD, 'native-join.mp4')]).seconds, nativeMB: MB(sz(join(OUTD, 'native-join.mp4'))) };
    a = await run(page, 'video-rotate', [id], { action: 'cw' });
    r.rotate = { filebox: a.ms / 1000, native: ff(['-display_rotation:v:0', '-90', '-i', src, '-c', 'copy', join(OUTD, 'native-rot.mp4')]).seconds, nativeReencode: ff(['-i', src, '-vf', 'transpose=1', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-c:a', 'copy', join(OUTD, 'native-rot-enc.mp4')]).seconds };
    a = await run(page, 'video-sound', [id], { action: 'mute' });
    r.mute = { filebox: a.ms / 1000, native: ff(['-i', src, '-c', 'copy', '-an', join(OUTD, 'native-mute.mp4')]).seconds };
    // pixels change: same encoder settings both sides
    a = await run(page, 'video-crop', [id], { shape: '9:16', pos: 'center' });
    r.crop916 = { filebox: a.ms / 1000, native: ff(['-i', src, '-vf', 'crop=606:1080:657:0', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-c:a', 'copy', join(OUTD, 'native-crop.mp4')]).seconds };
    a = await run(page, 'video-speed', [id], { speed: '2', sound: true });
    r.speed2x = { filebox: a.ms / 1000, native: ff(['-i', src, '-vf', 'setpts=PTS/2', '-af', 'atempo=2', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', join(OUTD, 'native-speed.mp4')]).seconds };
    // 8 MB: one pass at an average rate (ours) vs native 2-pass at the same rate
    a = await run(page, 'video-target', [id], { size: '8' });
    const tgt = await save(page, a.outs[0].id, join(OUTD, 'fb-8mb.mp4'));
    const plan = await page.evaluate(async () => (await import('/js/core/video.js')).targetPlan({ bytes: 8e6, duration: 30, width: 1920, height: 1080, fps: 30, sound: true }));
    const vk = plan.videoKbps, vf = plan.height ? ['-vf', `scale=-2:${plan.height}`] : [];
    const p1 = ff(['-i', src, ...vf, '-c:v', 'libx264', '-preset', 'veryfast', '-b:v', `${vk}k`, '-pass', '1', '-passlogfile', join(OUTD, 'x2p'), '-an', '-f', 'null', '-']);
    const p2 = ff(['-i', src, ...vf, '-c:v', 'libx264', '-preset', 'veryfast', '-b:v', `${vk}k`, '-pass', '2', '-passlogfile', join(OUTD, 'x2p'), '-c:a', 'aac', '-b:a', `${plan.audioKbps}k`, join(OUTD, 'native-8mb.mp4')]);
    const h = plan.height || 1080;
    r.target8MB = { filebox: a.ms / 1000, fileboxMB: +(sz(tgt) / 1e6).toFixed(3), fileboxSsim: videoSsim(src, tgt, h),
      native2pass: p1.seconds + p2.seconds, nativeMB: +(sz(join(OUTD, 'native-8mb.mp4')) / 1e6).toFixed(3), nativeSsim: videoSsim(src, join(OUTD, 'native-8mb.mp4'), h), height: h };
    await page.close();
    return r;
  },

  async images(browser) {
    const page = await app(browser);
    const files = readdirSync(join(C, 'photos')).filter(f => f.endsWith('.jpg')).map(f => join(C, 'photos', f));
    const ids = await add(page, files);
    const a = await run(page, 'img-convert', ids, { format: 'jpg', maxSide: 1600, quality: 85, rename: '{name}' });
    const n = py('img-batch', join(C, 'photos'), join(OUTD, 'img'), '1600', '85');
    await page.close();
    return { photos: files.length, filebox: a.ms / 1000, fileboxMB: MB(a.outs.reduce((s, o) => s + o.size, 0)), native: n.seconds, nativeMB: MB(n.bytes) };
  },

  // v11 background removal: DIS5K test photos (objects) and PPM-100 portraits with true masks, kept in
  // bench/corpus/bg (local only: their licences do not allow sharing). IoU in the browser vs the same models in
  // native onnxruntime; time per picture on the GPU path and the CPU path.
  async bgremove(browser) {
    const page = await app(browser);
    const dir = join(C, 'bg'), pics = readdirSync(dir).filter(f => f.endsWith('.jpg')).sort();
    const r = { n: pics.length, iou: {}, gpuSeconds: [], cpuSeconds: [] };
    for (const f of pics) {
      const kind = f.slice(0, 3), [pid, tid] = await add(page, [join(dir, f), join(dir, f.replace('.jpg', '_mask.png'))]);
      const res = await page.evaluate(async (pid, tid, subject) => {
        const F = window.filebox, t0 = performance.now();
        const [o] = await F.runOp('img-bg-remove', [pid], { subject, output: 'mask' });
        const ms = performance.now() - t0;
        const px = async b => { const im = await createImageBitmap(b); const c = new OffscreenCanvas(im.width, im.height); const g = c.getContext('2d'); g.drawImage(im, 0, 0); return g.getImageData(0, 0, im.width, im.height).data; };
        const a = await px(o.blob), t = await px(F.state.items.find(i => i.id === tid).blob);
        let i = 0, u = 0;
        for (let k = 0; k < a.length; k += 4) { const m = a[k] > 127, g = t[k] > 127; if (m && g) i++; if (m || g) u++; }
        F.remove?.([pid, tid, o.id]);
        return { iou: i / u, ms, note: o.note };
      }, pid, tid, kind === 'ppm' ? 'person' : 'object');
      (r.iou[kind] ||= []).push(res.iou);
      if (r.iou[kind].length > 1) r.gpuSeconds.push(res.ms / 1000); // the first of each model includes loading it
    }
    for (const k in r.iou) r.iou[k] = +(r.iou[k].reduce((s, x) => s + x, 0) / r.iou[k].length).toFixed(4);
    await page.evaluate(() => { window.filebox.bgCpu = true; });
    for (const f of ['dis_00.jpg', 'dis_01.jpg', 'ppm_00.jpg', 'ppm_01.jpg']) {
      const [pid] = await add(page, [join(dir, f)]);
      const subject = f.startsWith('ppm') ? 'person' : 'object';
      const a = await run(page, 'img-bg-remove', [pid], { subject, output: 'png' });
      if (!f.endsWith('00.jpg')) r.cpuSeconds.push({ subject, s: +(a.ms / 1000).toFixed(2) });
    }
    r.gpuSeconds = +(r.gpuSeconds.reduce((s, x) => s + x, 0) / r.gpuSeconds.length).toFixed(2);
    r.native = py('bg-ref', dir, join(root, 'vendor', 'bgremove'));
    await page.close();
    return r;
  },

  async ocr(browser) {
    const page = await app(browser);
    const truth = JSON.parse(readFileSync(join(C, 'ocr', 'truth.json'), 'utf8'));
    const names = Object.keys(truth);
    const ids = await add(page, names.map(n => join(C, 'ocr', n)));
    const warm = await run(page, 'ocr', [ids[0]], { output: 'txt', pages: '' }); // loads the engine and language data
    const r = { coldStart: warm.ms / 1000, kinds: {} };
    let total = 0;
    for (const [i, n] of names.entries()) {
      const a = await run(page, 'ocr', [ids[i]], { output: 'txt', pages: '' });
      total += a.ms;
      const text = await page.evaluate(id => window.filebox.state.items.find(i => i.id === id).blob.text(), a.outs[0].id);
      const kind = n.replace(/^page\d-|\.\w+$/g, '');
      (r.kinds[kind] ||= []).push(cer(truth[n], text));
    }
    for (const k in r.kinds) r.kinds[k] = +(r.kinds[k].reduce((s, x) => s + x, 0) / r.kinds[k].length).toFixed(4);
    r.secondsPerPage = +(total / names.length / 1000).toFixed(2);
    r.cerAll = +(Object.values(r.kinds).reduce((s, x) => s + x, 0) / Object.keys(r.kinds).length).toFixed(4);
    await page.close();
    return r;
  },

  // Hancom Office is the reference. Public samples are named; private documents (C:\dev\reports, local only)
  // are reported as totals only: their names and text never leave this machine.
  // v15: the harder set (bench/make_ocr2.py). Also an order-free score (characters as a bag), so a different
  // reading order of columns or table cells is not counted as misreading; texts saved for comparing engines.
  async ocr2(browser) {
    const page = await app(browser);
    const dir = join(C, 'ocr2');
    const truth = JSON.parse(readFileSync(join(dir, 'truth.json'), 'utf8'));
    const names = Object.keys(truth);
    const ids = await add(page, names.map(n => join(dir, n)));
    await run(page, 'ocr', [ids[0]], { output: 'txt', pages: '' });
    const pages = {}, texts = {};
    let total = 0;
    for (const [i, n] of names.entries()) {
      const a = await run(page, 'ocr', [ids[i]], { output: 'txt', pages: '' });
      total += a.ms;
      const text = await page.evaluate(id => window.filebox.state.items.find(i => i.id === id).blob.text(), a.outs[0].id);
      texts[n] = text;
      pages[n] = { cer: +cer(truth[n], text).toFixed(4), bag: +bagErr(truth[n], text).toFixed(4), s: +(a.ms / 1000).toFixed(2) };
    }
    writeFileSync(join(OUTD, `ocr2-texts-${process.argv[2] || 'run'}.json`), JSON.stringify(texts, null, 1));
    await page.close();
    return { secondsPerPage: +(total / names.length / 1000).toFixed(2), ...summarize(pages), pages };
  },

  async hwp(browser) {
    const pub = ['plain.hwp', 'plain.hwpx', 'dist.hwp'].map(f => join(root, 'samples', 'public', 'hwp', f));
    const priv = process.env.FB_PRIVATE_HWP ? listHwp(process.env.FB_PRIVATE_HWP).slice(0, 25) : [];
    const page = await app(browser);
    const r = { public: {}, private: null };
    const rows = [];
    for (const [i, f] of [...pub, ...priv].entries()) {
      const isPriv = i >= pub.length;
      const tag = isPriv ? `p${i - pub.length}` : basename(f);
      const refPdf = join(OUTD, `hwp-ref-${tag}.pdf`);
      let ref;
      try { ref = py('hwp-ref', f, refPdf); } catch (e) { rows.push({ tag, isPriv, error: 'hangul: ' + e.message.slice(0, 80) }); continue; }
      const [id] = await add(page, [f]);
      let a;
      try { a = await run(page, 'hwp-to-pdf', [id], {}); } catch (e) { rows.push({ tag, isPriv, error: 'filebox: ' + e.message.slice(0, 80) }); continue; }
      const out = await save(page, a.outs[0].id, join(OUTD, `hwp-fb-${tag}.pdf`));
      const s = py('pdf-ssim', refPdf, out);
      const ri = py('pdf-info', refPdf), fi = py('pdf-info', out);
      rows.push({ tag, isPriv, filebox: a.ms / 1000, hangul: ref.seconds, pagesRef: ri.pages, pagesFb: fi.pages, ssim: s.mean, ssimMin: s.min, textRatio: ri.chars ? fi.chars / ri.chars : 0 });
      await clear(page);
    }
    for (const x of rows.filter(x => !x.isPriv)) r.public[x.tag] = x;
    const pv = rows.filter(x => x.isPriv && !x.error);
    if (priv.length) r.private = { docs: priv.length, ok: pv.length, failed: rows.filter(x => x.isPriv && x.error).length,
      meanSsim: avg(pv.map(x => x.ssim)), pagesMatch: pv.filter(x => x.pagesRef === x.pagesFb).length,
      meanTextRatio: avg(pv.map(x => Math.min(x.textRatio, 1.2))), fileboxSecondsMean: avg(pv.map(x => x.filebox)), hangulSecondsMean: avg(pv.map(x => x.hangul)) };
    await page.close();
    return r;
  },
};

function listHwp(dir) {
  const out = [];
  const walk = d => { for (const e of readdirSync(d, { withFileTypes: true })) { const p = join(d, e.name); if (e.isDirectory()) walk(p); else if (/\.hwpx?$/i.test(e.name)) out.push(p); } };
  walk(dir);
  return out.sort();
}
const avg = xs => xs.length ? +(xs.reduce((s, x) => s + x, 0) / xs.length).toFixed(4) : null;

/** character error rate: edit distance / truth length, whitespace ignored */
/** errors when order is ignored: characters missing plus characters extra, over the truth's length (max of the two) */
export function bagErr(truth, got) {
  const count = s => { const m = new Map(); for (const c of s.replace(/\s/g, '')) m.set(c, (m.get(c) || 0) + 1); return m; };
  const a = count(truth), b = count(got);
  let miss = 0, extra = 0, n = 0;
  for (const [c, k] of a) { n += k; miss += Math.max(0, k - (b.get(c) || 0)); }
  for (const [c, k] of b) extra += Math.max(0, k - (a.get(c) || 0));
  return n ? Math.max(miss, extra) / n : 0;
}
/** v15 order-free word error: words (split at spaces and line ends) missing or extra, over the truth's word count.
 * A wrong space (붙여 쓴 낱말, 띄어 쓴 음절) breaks words, so this counts spacing as well as letters. */
export function wordErr(truth, got) {
  const count = s => { const m = new Map(); for (const w of s.split(/\s+/).filter(Boolean)) m.set(w, (m.get(w) || 0) + 1); return m; };
  const a = count(truth), b = count(got);
  let miss = 0, extra = 0, n = 0;
  for (const [w, k] of a) { n += k; miss += Math.max(0, k - (b.get(w) || 0)); }
  for (const [w, k] of b) extra += Math.max(0, k - (a.get(w) || 0));
  return n ? Math.max(miss, extra) / n : 0;
}
/** v15 spacing error: the letters of both texts are aligned (longest common subsequence); between each two letters
 * that follow each other in both, the truth either has a space (or line end) or not — the share of those places
 * where the reading disagrees. Letters only one side has are skipped, so this is spacing alone. */
export function spaceErr(truth, got) {
  const split = t => { const ch = [], gap = []; let sp = false; for (const c of t) { if (/\s/.test(c)) { sp = true; continue; } ch.push(c); gap.push(sp); sp = false; } return { ch, gap }; };
  const A = split(truth), B = split(got), n = A.ch.length, m = B.ch.length;
  if (!n || !m) return 0;
  const L = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = A.ch[i] === B.ch[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  let i = 0, j = 0, pi = -1, pj = -1, places = 0, wrong = 0;
  while (i < n && j < m) {
    if (A.ch[i] === B.ch[j]) {
      if (pi === i - 1 && pj === j - 1 && pi >= 0) { places++; if (A.gap[i] !== B.gap[j]) wrong++; }
      pi = i; pj = j; i++; j++;
    } else if (L[i + 1][j] >= L[i][j + 1]) i++; else j++;
  }
  return places ? wrong / places : 0;
}
/** per kind (name without the page prefix) and overall means of { cer, bag } */
export function summarize(pages) {
  const kinds = {};
  for (const [n, p] of Object.entries(pages)) {
    const k = n.replace(/^p\d+-|\.\w+$/g, '');
    (kinds[k] ||= { cer: [], bag: [] }); kinds[k].cer.push(p.cer); kinds[k].bag.push(p.bag);
  }
  const mean = xs => +(xs.reduce((s, x) => s + x, 0) / xs.length).toFixed(4);
  for (const k in kinds) kinds[k] = { cer: mean(kinds[k].cer), bag: mean(kinds[k].bag) };
  const all = Object.values(kinds);
  return { cerAll: mean(all.map(k => k.cer)), bagAll: mean(all.map(k => k.bag)), kinds };
}

export function cer(truth, got) {
  const a = [...truth.replace(/\s/g, '')], b = [...got.replace(/\s/g, '')];
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return a.length ? prev[b.length] / a.length : 0;
}

/* ── report ── */
function report() {
  const files = existsSync(RES) ? readdirSync(RES).filter(f => f.endsWith('.json')) : [];
  const all = Object.fromEntries(files.map(f => [f.replace('.json', ''), JSON.parse(readFileSync(join(RES, f), 'utf8'))]));
  writeFileSync(join(root, 'bench', 'results.md'), '```json\n' + JSON.stringify(all, null, 1) + '\n```\n');
  console.log(Object.keys(all));
}

/* ── main (only when run directly: other scripts import cer()) ── */
async function main() {
  const [label = 'before', ...want] = process.argv.slice(2);
  if (label === 'report') { report(); return; }
  const bad = want.filter(w => !SECTIONS[w]);
  if (bad.length) throw new Error(`unknown section: ${bad.join(', ')} (have: ${Object.keys(SECTIONS).join(', ')})`);
  const server = await startServer();
  const browser = await launch();
  try {
    for (const name of want.length ? want : Object.keys(SECTIONS)) {
      const t = Date.now();
      process.stdout.write(`${name}… `);
      let res;
      try { res = await SECTIONS[name](browser); } catch (e) { res = { error: String(e.message || e).slice(0, 400) }; }
      const file = join(RES, `${label}-${name}.json`);
      writeFileSync(file, JSON.stringify({ at: new Date().toISOString(), ...res }, null, 1));
      console.log(`${((Date.now() - t) / 1000).toFixed(0)}s`, JSON.stringify(res));
    }
  } finally {
    await browser.close();
    server.stop();
    rmSync(join(OUTD, 'unzip'), { recursive: true, force: true }); rmSync(join(OUTD, 'untar'), { recursive: true, force: true });
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
