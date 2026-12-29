// v14: video editing tools. Each one avoids new compression where it can (join, turn, sound, cut in media.js):
// that is lossless and takes a fraction of a second; where pixels must change (crop, speed, target size, joining
// different formats) x264 runs on every core.
import { defineOp, all, checkCancel } from './registry.js';
import { humanSize } from '../core/bytes.js';
import { t } from '../i18n.js';
import * as V from '../core/video.js';
import { convert, convertMulti, isVideo, isAudio, stem, scaleFor, engines, lazy as lazyFf } from './media.js';

const MP4_BOX = ['mp4', 'mov', 'm4v'];
const extOf = it => (it.name.split('.').pop() || it.det?.ext || '').toLowerCase();
const x264 = (threads, crf = 20) => ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', String(crf), '-pix_fmt', 'yuv420p', '-movflags', '+faststart', ...(threads ? ['-threads', String(threads)] : [])];
const before = threads => threads ? ['-threads', String(threads)] : [];
/** Sound for an MP4 made again: copied when MP4 takes it as it is, otherwise AAC. */
const soundFor = audio => !audio ? ['-an'] : V.mp4Copyable(null, audio) ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-b:a', '192k'];
const even = 'scale=trunc(iw/2)*2:trunc(ih/2)*2';
const noVideo = (F, it) => F.userError(t('{0}: 영상을 찾지 못했어요.', { 0: it.name }));
const S = s => V.clock(s);
/** a file that does not need this tool (already small, already that shape…): skipped in a batch, not fatal */
const skip = (F, msg) => Object.assign(F ? F.userError(msg) : new Error(msg), { skip: true });
/** run `one` for each file; skipped files are logged, and only a batch where every file was skipped fails */
async function each(items, ctx, one) {
  const outs = [];
  let skipped = null;
  for (const it of items) {
    checkCancel(ctx.signal);
    try { outs.push(...[].concat(await one(it))); }
    catch (e) { if (!e?.skip) throw e; skipped = e; ctx.log?.(e.message, 'warn'); }
  }
  if (!outs.length && skipped) throw skipped;
  return outs;
}

/* ───────────── join ───────────── */
defineOp({
  id: 'video-join', group: '미디어', icon: 'film', title: '영상 합치기',
  desc: '여러 영상을 작업대 순서대로 하나로',
  accepts: items => items.length >= 2 && all(items, isVideo),
  params: [
    { key: 'mode', label: '방식', type: 'select', default: 'auto', options: [['auto', '자동 (같은 형식이면 화질 그대로, 즉시)'], ['encode', '항상 다시 압축']],
      help: '같은 폰이나 카메라로 찍은 MP4·MOV는 다시 압축하지 않고 바로 이어요. 크기나 형식이 다르면 첫 영상에 맞춰 다시 압축해요' },
  ],
  async run(items, p, ctx) {
    const first = items[0];
    // byte-for-byte the same decoder set-up in every file: the streams can simply follow each other
    const tracks = p.mode === 'auto' ? await Promise.all(items.map(it => V.mp4Tracks(it.blob).catch(() => null))) : [];
    if (p.mode === 'auto' && V.canCopyJoin(tracks)) {
      const ext = MP4_BOX.includes(extOf(first)) ? extOf(first) : 'mp4';
      engines.last = 'join: copy';
      return [await convertMulti(items, ctx, infos => {
        const total = infos.reduce((n, i) => n + (i.duration || 0), 0);
        const sound = infos.every(i => i.audio);
        return { raw: true, duration: total, ext, name: `${stem(first)}_${t('합침')}.${ext}`, note: `${S(total)} · ${t('{0}개를 화질 그대로 이음', { 0: items.length })}`,
          args: ['-f', 'concat', '-safe', '0', '-i', 'list.txt', '-map', '0:V:0', ...(sound ? ['-map', '0:a:0'] : []), '-c', 'copy', '-movflags', '+faststart'] };
      }, { extra: names => [{ name: 'list.txt', data: new TextEncoder().encode(names.map(n => `file '${n}'`).join('\n') + '\n') }] })];
    }
    engines.last = 'join: x264';
    return [await convertMulti(items, ctx, (infos, F, { threads }) => {
      infos.forEach((i, k) => { if (!i.video) throw noVideo(F, items[k]); });
      const v0 = infos[0].video;
      const W = Math.round(v0.width / 2) * 2, H = Math.round(v0.height / 2) * 2;
      const fps = v0.fps && v0.fps <= 120 ? Math.round(v0.fps * 1000) / 1000 : 30;
      const anySound = infos.some(i => i.audio);
      const n = infos.length, chains = [], pads = [], silence = [];
      for (const [k, info] of infos.entries()) {
        // every picture into the first one's frame (letterboxed, never stretched), same rate
        chains.push(`[${k}:V:0]scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:black,setsar=1,fps=${fps},format=yuv420p[v${k}]`);
        if (anySound) {
          if (info.audio) chains.push(`[${k}:a:0]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo[a${k}]`);
          else { // a clip without sound gets silence of its own length, so the sound stays in step
            const idx = n + silence.length / 6;
            silence.push('-f', 'lavfi', '-t', String(info.duration || 1), '-i', 'anullsrc=r=48000:cl=stereo');
            chains.push(`[${idx}:a]aformat=sample_fmts=fltp:channel_layouts=stereo[a${k}]`);
          }
        }
        pads.push(`[v${k}]${anySound ? `[a${k}]` : ''}`);
      }
      const total = infos.reduce((s, i) => s + (i.duration || 0), 0);
      const fc = `${chains.join(';')};${pads.join('')}concat=n=${n}:v=1:a=${anySound ? 1 : 0}[v]${anySound ? '[a]' : ''}`;
      return { before: before(threads), inputs: silence, duration: total, ext: 'mp4', name: `${stem(first)}_${t('합침')}.mp4`,
        note: `${S(total)} · ${W}×${H} · ${t('{0}개를 다시 압축해 이음', { 0: n })}`,
        args: ['-filter_complex', fc, '-map', '[v]', ...(anySound ? ['-map', '[a]', '-c:a', 'aac', '-b:a', '160k'] : []), ...x264(threads, 21)] };
    }, { mt: true })];
  },
});

/* ───────────── turn / flip ───────────── */
const TURN = { cw: 'transpose=1', ccw: 'transpose=2', 180: 'hflip,vflip', hflip: 'hflip', vflip: 'vflip' };
defineOp({
  id: 'video-rotate', group: '미디어', icon: 'film', title: '회전·뒤집기',
  desc: '옆으로 누운 영상 바로 세우기, 거울처럼 뒤집기',
  accepts: items => all(items, isVideo),
  params: [
    { key: 'action', label: '어떻게', type: 'select', default: 'cw', options: [['cw', '시계 방향 90°'], ['ccw', '반시계 방향 90°'], ['180', '180°'], ['hflip', '좌우 뒤집기 (거울)'], ['vflip', '위아래 뒤집기']],
      help: 'MP4·MOV는 다시 압축하지 않고 방향 정보만 바꿔서 즉시 끝나요' },
  ],
  async run(items, p, ctx) {
    const outs = [];
    for (const it of items) {
      checkCancel(ctx.signal);
      const ext = extOf(it);
      const tag = p.action === 'hflip' || p.action === 'vflip' ? t('뒤집기') : t('회전');
      // a picture that is already mirrored: its display matrix cannot be built from a turn plus a flip option,
      // so it is made again as seen (the engine applies the old matrix while decoding, then the new turn)
      const vt = MP4_BOX.includes(ext) ? (await V.mp4Tracks(it.blob).catch(() => null))?.find(x => x.kind === 'vide') : null;
      const mirrored = V.isMirrored(vt?.matrix);
      outs.push(await convert(it, ctx, (info, F, { threads }) => {
        if (!info.video) throw noVideo(F, it);
        // MP4/MOV: write a new display matrix, streams copied (players turn the picture)
        if (MP4_BOX.includes(ext) && !mirrored && V.mp4Copyable(info.video, info.audio)) {
          engines.last = 'rotate: metadata';
          const r = info.video.rotation || 0;
          const pre = p.action === 'hflip' ? ['-display_rotation:v:0', String(r), '-display_hflip:v:0']
            : p.action === 'vflip' ? ['-display_rotation:v:0', String(r), '-display_vflip:v:0']
              : ['-display_rotation:v:0', String(V.rotateBy(r, p.action))];
          return { before: pre, ext, name: `${stem(it)}_${tag}.${ext}`, note: `${S(info.duration)} · ${t('화질 그대로 (즉시)')}`,
            args: ['-map', '0:V:0', '-map', '0:a?', '-c', 'copy', '-movflags', '+faststart'] };
        }
        engines.last = 'rotate: x264';
        return { before: before(threads), ext: 'mp4', name: `${stem(it)}_${tag}.mp4`, note: S(info.duration),
          args: ['-map', '0:V:0', '-map', '0:a:0?', '-vf', `${TURN[p.action]},${even}`, ...x264(threads), ...soundFor(info.audio)] };
      }, { mt: true }));
    }
    return outs;
  },
});

/* ───────────── crop ───────────── */
defineOp({
  id: 'video-crop', group: '미디어', icon: 'film', title: '화면 자르기',
  desc: '쇼츠용 세로 9:16, 정사각형, 검은 테두리 없애기',
  accepts: items => all(items, isVideo),
  params: [
    { key: 'shape', label: '모양', type: 'select', default: '9:16', options: [['9:16', '세로 9:16 (쇼츠·릴스·틱톡)'], ['1:1', '정사각형 1:1'], ['4:5', '4:5 (인스타그램 피드)'], ['16:9', '가로 16:9'], ['auto', '검은 테두리 자동으로 없애기']] },
    { key: 'pos', label: '남길 곳', type: 'select', default: 'center', options: [['center', '가운데'], ['start', '왼쪽 또는 위'], ['end', '오른쪽 또는 아래']], when: { shape: ['9:16', '1:1', '4:5', '16:9'] } },
  ],
  async run(items, p, ctx) {
    return each(items, ctx, it => convert(it, ctx, async (info, F, { threads, exec, names }) => {
        if (!info.video) throw noVideo(F, it);
        const { width: W, height: H } = info.video;
        let r;
        if (p.shape === 'auto') {
          // key frames only: fast, and borders do not change between them
          ctx.progress(null, t('{0}: 검은 테두리 찾는 중', { 0: it.name }));
          const { log } = await exec(['-skip_frame', 'nokey', '-i', names[0], '-map', '0:V:0', '-vf', 'cropdetect=limit=24:round=2:reset=0:skip=0', '-f', 'null', '-'], { allowFail: true });
          r = V.parseCropdetect(log);
          if (!r || (r.w >= W - 4 && r.h >= H - 4)) throw skip(F, t('{0}: 없앨 검은 테두리를 찾지 못했어요.', { 0: it.name }));
        } else {
          r = V.cropRect(W, H, p.shape);
          if (!r) throw skip(F, t('{0}: 이미 {1} 비율이에요.', { 0: it.name, 1: p.shape }));
          if (p.pos === 'start') { r.x = 0; r.y = 0; } else if (p.pos === 'end') { r.x = Math.floor((W - r.w) / 2) * 2; r.y = Math.floor((H - r.h) / 2) * 2; }
        }
        engines.last = `crop ${r.w}x${r.h}`;
        return { before: before(threads), ext: 'mp4', name: `${stem(it)}_${p.shape === 'auto' ? t('테두리없음') : p.shape.replace(':', 'x')}.mp4`,
          note: `${S(info.duration)} · ${r.w}×${r.h}`, duration: info.duration || 0,
          args: ['-map', '0:V:0', '-map', '0:a:0?', '-vf', `crop=${r.w}:${r.h}:${r.x}:${r.y}`, ...x264(threads), ...soundFor(info.audio)] };
      }, { mt: true }));
  },
});

/* ───────────── speed ───────────── */
defineOp({
  id: 'video-speed', group: '미디어', icon: 'film', title: '속도 바꾸기',
  desc: '빠르게 감기, 느리게 보기',
  accepts: items => all(items, isVideo),
  params: [
    { key: 'speed', label: '속도', type: 'select', default: '2', options: [['0.25', '0.25배 (아주 느리게)'], ['0.5', '0.5배'], ['0.75', '0.75배'], ['1.25', '1.25배'], ['1.5', '1.5배'], ['2', '2배'], ['3', '3배'], ['4', '4배']] },
    { key: 'sound', label: '소리도 같이 (목소리 높낮이는 그대로)', type: 'checkbox', default: true },
  ],
  async run(items, p, ctx) {
    const s = Number(p.speed);
    if (!(s >= 0.25 && s <= 4)) throw new Error(t('속도는 0.25배에서 4배 사이로 골라 주세요.'));
    const outs = [];
    for (const it of items) {
      checkCancel(ctx.signal);
      outs.push(await convert(it, ctx, (info, F, { threads }) => {
        if (!info.video) throw noVideo(F, it);
        const fps = info.video.fps && info.video.fps <= 120 ? info.video.fps : 30;
        const sound = p.sound && info.audio;
        const len = info.duration ? info.duration / s : 0;
        engines.last = `speed ${s}`;
        return { before: before(threads), ext: 'mp4', name: `${stem(it)}_${s}x.mp4`, duration: len, note: `${S(len)} · ${s}×`,
          args: ['-map', '0:V:0', ...(sound ? ['-map', '0:a:0', '-af', V.atempoChain(s), '-c:a', 'aac', '-b:a', '160k'] : ['-an']),
            '-vf', `setpts=PTS/${s},fps=${fps},${even}`, ...x264(threads)] };
      }, { mt: true }));
    }
    return outs;
  },
});

/* ───────────── sound of a video ───────────── */
/** Where the result goes when the picture is copied: the same box when it can hold the sound, else MP4/MKV. */
function boxFor(it, info, soundCodec) {
  const ext = extOf(it);
  if (MP4_BOX.includes(ext) && (!soundCodec || soundCodec === 'aac')) return ext;
  if (ext === 'webm' && (!soundCodec || soundCodec === 'libvorbis')) return 'webm';
  if (V.mp4Copyable(info.video, null)) return 'mp4';
  return 'mkv';
}
defineOp({
  id: 'video-sound', group: '미디어', icon: 'music', title: '영상 소리',
  desc: '소리 빼기, 다른 소리로 바꾸기, 작은 소리 키우기',
  accepts: items => items.some(isVideo) && all(items, it => isVideo(it) || isAudio(it)) && items.filter(isAudio).length <= 1,
  params: [
    { key: 'action', label: '어떻게', type: 'select', default: 'mute', options: [['mute', '소리 빼기 (즉시)'], ['replace', '같이 고른 소리 파일로 바꾸기'], ['normalize', '소리 크기 고르게 (작은 소리 키우기)']],
      help: '영상은 다시 압축하지 않아요. 바꾸기는 MP3 같은 소리 파일 하나를 영상과 함께 고르세요' },
  ],
  async run(items, p, ctx) {
    const videos = items.filter(isVideo), music = items.find(isAudio);
    if (p.action === 'replace' && !music) throw new Error(t('바꿀 소리 파일(MP3 등)도 같이 고르세요.'));
    const outs = [];
    for (const it of videos) {
      checkCancel(ctx.signal);
      if (p.action === 'replace') {
        outs.push(await convertMulti([it, music], ctx, ([vi, ai], F) => {
          if (!vi.video) throw noVideo(F, it);
          if (!ai.audio) throw F.userError(t('{0}: 소리를 찾지 못했어요.', { 0: music.name }));
          const box = boxFor(it, vi, extOf(it) === 'webm' ? 'libvorbis' : 'aac');
          engines.last = 'sound: replace';
          // the picture decides the length: a shorter song ends in silence, a longer one is cut
          return { ext: box, name: `${stem(it)}_${t('소리바꿈')}.${box}`, duration: vi.duration || 0, note: `${S(vi.duration)} · ${music.name}`,
            args: ['-map', '0:V:0', '-map', '1:a:0', '-c:v', 'copy', '-af', 'apad', '-shortest',
              ...(box === 'webm' ? ['-c:a', 'libvorbis', '-q:a', '5'] : ['-c:a', 'aac', '-b:a', '192k']), ...(box === 'mkv' || box === 'webm' ? [] : ['-movflags', '+faststart'])] };
        }));
        continue;
      }
      outs.push(await convert(it, ctx, (info, F) => {
        if (!info.video) throw noVideo(F, it);
        if (p.action === 'mute') {
          const box = boxFor(it, info, null);
          engines.last = 'sound: mute';
          return { ext: box, name: `${stem(it)}_${t('소리없음')}.${box}`, note: `${S(info.duration)} · ${t('화질 그대로 (즉시)')}`,
            args: ['-map', '0:V:0', '-c', 'copy', '-an', ...(box === 'mkv' || box === 'webm' ? [] : ['-movflags', '+faststart'])] };
        }
        if (!info.audio) throw F.userError(t('{0}: 소리를 찾지 못했어요.', { 0: it.name }));
        const box = boxFor(it, info, extOf(it) === 'webm' ? 'libvorbis' : 'aac');
        engines.last = 'sound: loudnorm';
        // EBU R128 loudness to -16 LUFS (phones and web), peaks under -1.5 dB; loudnorm works at 192 kHz inside
        return { ext: box, name: `${stem(it)}_${t('소리고르게')}.${box}`, duration: info.duration || 0, note: `${S(info.duration)} · -16 LUFS`,
          args: ['-map', '0:V:0', '-map', '0:a:0', '-c:v', 'copy', '-af', 'loudnorm=I=-16:TP=-1.5:LRA=11', '-ar', '48000',
            ...(box === 'webm' ? ['-c:a', 'libvorbis', '-q:a', '5'] : ['-c:a', 'aac', '-b:a', '192k']), ...(box === 'mkv' || box === 'webm' ? [] : ['-movflags', '+faststart'])] };
      }));
    }
    return outs;
  },
});

/* ───────────── frames as pictures ───────────── */
const stamp = s => V.clock(s).replace(/:/g, '-').replace('.', '_');
async function framesFast(it, times, { width = 0, signal, onProgress } = {}) {
  if (typeof VideoDecoder !== 'function') return null;
  const M = await import('../../vendor/mediabunny/mediabunny.min.mjs');
  const input = new M.Input({ source: new M.BlobSource(it.blob), formats: M.ALL_FORMATS });
  try {
    let track;
    try { track = await input.getPrimaryVideoTrack(); } catch { return null; }
    if (!track || !(await track.canDecode())) return null;
    const dur = await input.computeDuration();
    const at = times(dur);
    const sink = new M.CanvasSink(track, { ...(width ? { width } : {}), poolSize: 0 });
    const out = [];
    for await (const w of sink.canvasesAtTimestamps(at)) {
      if (signal?.aborted) throw new DOMException('cancelled', 'AbortError');
      out.push(w ? { canvas: w.canvas, time: w.timestamp } : null);
      onProgress?.(out.length / at.length);
    }
    return { frames: out.filter(Boolean), dur };
  } finally { input.dispose?.(); }
}
const toBlob = (c, type) => c.convertToBlob ? c.convertToBlob({ type, quality: 0.92 }) : new Promise(r => c.toBlob(r, type, 0.92));

defineOp({
  id: 'video-frames', group: '미디어', icon: 'image', title: '장면 캡처',
  desc: '영상의 장면을 사진으로, 여러 장면을 한 장에',
  accepts: items => all(items, isVideo),
  params: [
    { key: 'mode', label: '무엇을', type: 'select', default: 'one', options: [['one', '한 장면'], ['many', '같은 간격으로 여러 장'], ['sheet', '여러 장면을 한 장에 모아 보기']] },
    { key: 'at', label: '시간', type: 'text', default: '0:01', help: '분:초 또는 초', when: { mode: 'one' } },
    { key: 'count', label: '장 수', type: 'select', default: '8', options: [['4', '4'], ['8', '8'], ['12', '12'], ['16', '16'], ['24', '24']], when: { mode: ['many', 'sheet'] } },
    { key: 'format', label: '형식', type: 'select', default: 'png', options: [['png', 'PNG (선명, 큼)'], ['jpg', 'JPG (작음)']] },
  ],
  async run(items, p, ctx) {
    const at = V.parseClock(p.at);
    if (p.mode === 'one' && !Number.isFinite(at ?? 0)) throw new Error(t('시간은 1:30 이나 90 처럼 적어 주세요.'));
    const n = Math.max(1, Math.min(48, +p.count || 8));
    const type = p.format === 'jpg' ? 'image/jpeg' : 'image/png', ext = p.format === 'jpg' ? 'jpg' : 'png';
    const outs = [];
    for (const it of items) {
      checkCancel(ctx.signal);
      const label = t('{0}: 장면 꺼내는 중', { 0: it.name });
      ctx.progress(0, label);
      const times = dur => p.mode === 'one' ? [Math.min(at ?? 0, Math.max(0, (dur || 0) - 0.05))] : Array.from({ length: n }, (_, k) => (k + 0.5) * dur / n);
      const fast = await framesFast(it, times, { width: p.mode === 'sheet' ? 480 : 0, signal: ctx.signal, onProgress: f => ctx.progress(f, label) }).catch(e => { if (e?.name === 'AbortError') throw e; console.warn('frames: ffmpeg instead', e); return null; });
      checkCancel(ctx.signal);
      if (fast?.frames.length) {
        engines.last = 'frames: webcodecs';
        if (p.mode === 'sheet') { outs.push(await sheetOf(it, fast.frames, type, ext, fast.dur)); continue; }
        for (const f of fast.frames) outs.push({ name: `${stem(it)}_${stamp(f.time)}.${ext}`, blob: await toBlob(f.canvas, type), note: `${f.canvas.width}×${f.canvas.height}` });
        continue;
      }
      // the browser can not decode this one: ffmpeg, one picture per run (or its tile filter for the sheet)
      engines.last = 'frames: ffmpeg';
      if (p.mode === 'sheet') {
        const cols = n <= 4 ? 2 : n <= 9 ? 3 : 4, rows = Math.ceil(n / cols);
        outs.push(await convert(it, ctx, (info, F) => {
          if (!info.video) throw noVideo(F, it);
          const rate = n / Math.max(0.1, info.duration || n);
          return { ext, name: `${stem(it)}_${t('장면모음')}.${ext}`, note: t('{0}장면', { 0: n }),
            args: ['-map', '0:V:0', '-vf', `fps=${rate.toFixed(6)},scale=480:-2,tile=${cols}x${rows}:padding=4:color=white`, '-frames:v', '1', ...(ext === 'jpg' ? ['-q:v', '3'] : [])] };
        }));
        continue;
      }
      if (p.mode === 'one') { outs.push(await frameByFfmpeg(it, ctx, at ?? 0, ext)); continue; }
      const F = await lazyFf();
      if (it.blob.size > F.MAX_INPUT) throw new Error(t('{0}: 파일이 너무 커요 (최대 {1}).', { 0: it.name, 1: humanSize(F.MAX_INPUT) }));
      const info = await F.probe('in.bin', new Uint8Array(await it.blob.arrayBuffer()), { signal: ctx.signal });
      if (!info.video) throw new Error(t('{0}: 영상을 찾지 못했어요.', { 0: it.name }));
      for (const time of times(info.duration || n)) { checkCancel(ctx.signal); outs.push(await frameByFfmpeg(it, ctx, time, ext)); }
    }
    return outs;
  },
});
async function frameByFfmpeg(it, ctx, time, ext) {
  return convert(it, ctx, (info, F) => {
    if (!info.video) throw noVideo(F, it);
    const tm = Math.min(time, Math.max(0, (info.duration || time) - 0.05));
    return { before: ['-ss', String(tm)], ext, name: `${stem(it)}_${stamp(tm)}.${ext}`, note: S(tm), args: ['-map', '0:V:0', '-frames:v', '1', ...(ext === 'jpg' ? ['-q:v', '2'] : [])] };
  });
}
async function sheetOf(it, frames, type, ext, dur) {
  const n = frames.length, cols = n <= 4 ? 2 : n <= 9 ? 3 : 4, rows = Math.ceil(n / cols);
  const tw = frames[0].canvas.width, th = frames[0].canvas.height, gap = 6, head = 34;
  const c = new OffscreenCanvas(cols * tw + (cols + 1) * gap, head + rows * th + (rows + 1) * gap);
  const g = c.getContext('2d');
  g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
  g.fillStyle = '#222'; g.font = '600 16px system-ui, sans-serif'; g.textBaseline = 'middle';
  g.fillText(`${it.name} · ${V.clock(dur)}`, gap + 4, head / 2 + 2);
  frames.forEach((f, k) => {
    const x = gap + (k % cols) * (tw + gap), y = head + gap + Math.floor(k / cols) * (th + gap);
    g.drawImage(f.canvas, x, y, tw, th);
    const label = V.clock(f.time);
    g.font = '600 14px system-ui, sans-serif';
    const w = g.measureText(label).width + 12;
    g.fillStyle = 'rgb(0 0 0 / .65)'; g.fillRect(x + 6, y + th - 28, w, 22);
    g.fillStyle = '#fff'; g.fillText(label, x + 12, y + th - 17);
    g.fillStyle = '#222';
  });
  return { name: `${stem(it)}_${t('장면모음')}.${ext}`, blob: await c.convertToBlob({ type, quality: 0.9 }), note: t('{0}장면', { 0: n }) };
}

/* ───────────── fit a size ───────────── */
defineOp({
  id: 'video-target', group: '미디어', icon: 'film', title: '용량 맞추기',
  desc: '디스코드 8MB, 메일 25MB처럼 정한 크기 안으로',
  accepts: items => all(items, isVideo),
  params: [
    { key: 'size', label: '목표 크기', type: 'select', default: '8', options: [['8', '8 MB (디스코드 무료)'], ['10', '10 MB'], ['25', '25 MB (메일 첨부)'], ['50', '50 MB'], ['100', '100 MB'], ['custom', '직접 적기']] },
    { key: 'mb', label: '크기 (MB)', type: 'number', default: 20, min: 1, max: 4000, step: 1, when: { size: 'custom' } },
  ],
  async run(items, p, ctx) {
    const mb = p.size === 'custom' ? Number(p.mb) : Number(p.size);
    if (!(mb >= 1)) throw new Error(t('목표 크기를 1 MB 이상으로 적어 주세요.'));
    const limit = mb * 1e6;
    const outs = [];
    let skipped = null;
    for (const it of items) {
      checkCancel(ctx.signal);
      if (it.blob.size <= limit) { skipped = skip(null, t('{0}: 이미 {1}라 줄일 필요가 없어요.', { 0: it.name, 1: humanSize(it.blob.size) })); ctx.log?.(skipped.message, 'warn'); continue; }
      // one pass at an average bit rate with a ceiling: lands within a few % (2-pass is as close and 1.6x slower,
      // measured); if it still comes out over, once more with the rate scaled down
      let scale = 1, r = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        r = await convert(it, ctx, (info, F, { threads }) => {
          if (!info.video) throw noVideo(F, it);
          if (!(info.duration > 0)) throw F.userError(t('{0}: 영상 길이를 알 수 없어 크기를 맞출 수 없어요. 먼저 "영상 변환"으로 MP4로 바꿔 보세요.', { 0: it.name }));
          const plan = V.targetPlan({ bytes: limit, duration: info.duration || 0, width: info.video.width, height: info.video.height, fps: info.video.fps || 30, sound: !!info.audio });
          if (plan.tooSmall) throw F.userError(t('{0}: {1} MB에 넣기엔 너무 길어요. 적어도 {2}는 돼야 해요.', { 0: it.name, 1: mb, 2: humanSize(plan.tooSmall) }));
          const vk = Math.max(60, Math.floor(plan.videoKbps * scale));
          engines.last = `target ${mb}MB: ${vk}k${plan.height ? ` @${plan.height}p` : ''}`;
          return { before: before(threads), ext: 'mp4', name: `${stem(it)}_${mb}MB.mp4`, duration: info.duration || 0,
            note: `${plan.height ? `${plan.height}p · ` : ''}${S(info.duration)}`,
            args: ['-map', '0:V:0', ...(info.audio ? ['-map', '0:a:0', '-c:a', 'aac', '-b:a', `${plan.audioKbps}k`] : ['-an']),
              '-vf', plan.height ? scaleFor(info.video, plan.height) : even,
              '-c:v', 'libx264', '-preset', 'veryfast', '-b:v', `${vk}k`, '-maxrate', `${Math.round(vk * 1.5)}k`, '-bufsize', `${vk * 2}k`,
              '-pix_fmt', 'yuv420p', '-movflags', '+faststart', ...(threads ? ['-threads', String(threads)] : [])] };
        }, { mt: true });
        if (r.blob.size <= limit) break;
        scale *= limit / r.blob.size * 0.95;
        ctx.log?.(t('{0}: {1}라 조금 더 줄여서 다시 해요.', { 0: it.name, 1: humanSize(r.blob.size) }), 'warn');
      }
      if (r.blob.size > limit) throw new Error(t('{0}: {1} 안으로 줄이지 못했어요 ({2}).', { 0: it.name, 1: `${mb} MB`, 2: humanSize(r.blob.size) }));
      r.note = `${humanSize(r.blob.size)} / ${mb} MB · ${r.note}`;
      outs.push(r);
    }
    if (!outs.length && skipped) throw skipped;
    return outs;
  },
});
