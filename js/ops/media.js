// v5: media tools on ffmpeg.wasm: sound out of a video, video and sound conversion, GIF from a video.
import { defineOp, all, isKind, checkCancel, Cancelled } from './registry.js';
import { splitName, humanSize } from '../core/bytes.js';
import { t } from '../i18n.js';
import * as V from '../core/video.js';

export const lazy = () => import('../lib/ffmpeg.js');
export const lazyFast = () => import('../lib/webcodecs.js');
/** Which engines may run (tests switch the fast one off to check the ffmpeg path). */
// x264First (v12): on a desktop page that allows threads, MP4 goes to x264 on every core first: as fast as the
// browser's encoder there (whose media pipeline is shared and does not scale) and half the file size.
export const engines = { webcodecs: true, x264First: true, last: null, threads: 1, gif: null };
export const isVideo = isKind('video');
export const isAudio = isKind('audio');
export const stem = it => splitName(it.name).stem;
export const MIME = { mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav', ogg: 'audio/ogg', flac: 'audio/flac', mp4: 'video/mp4', webm: 'video/webm', gif: 'image/gif' };

/** Result name: "clip.mov" → "clip.mp4"; the same type gets a suffix so it never looks like the original. */
export const outName = (it, ext) => `${stem(it)}${splitName(it.name).ext.toLowerCase() === ext ? t('_변환') : ''}.${ext}`;

export const fmtTime = s => {
  if (s == null) return '?';
  const r = Math.round(s);
  return `${Math.floor(r / 60)}:${String(r % 60).padStart(2, '0')}`;
};

/**
 * Run one ffmpeg job on one or more items: write them into the engine once, read their streams, let
 * `plan(info | infos, F, { threads, exec, names })` decide the command and return a result item.
 * plan → { before: args before the first -i, inputs: extra input args after the files' -i (lavfi etc.),
 *          args: args after the inputs, ext, name, note, raw: true = args hold the inputs themselves }.
 * plan may be async and may run its own commands first (exec), e.g. to measure black borders.
 * opts.extra: more files for the engine ([{ name, data }], or names → that), e.g. a list for the concat reader.
 * plan may also give duration: the result's length in s (progress counted from the log, for joins and cuts).
 */
export async function convertMulti(items, ctx, plan, { mt = false, extra = [] } = {}) {
  const F = await lazy();
  const total = items.reduce((n, it) => n + it.blob.size, 0);
  const first = items[0];
  if (total > F.MAX_INPUT) throw new Error(items.length === 1
    ? t('{0}: 파일이 너무 커요 (최대 {1}).', { 0: first.name, 1: humanSize(F.MAX_INPUT) })
    : t('합친 크기가 너무 커요 (최대 {0}).', { 0: humanSize(F.MAX_INPUT) }));
  const extOf = it => (it.det?.ext || 'bin').replace(/[^a-z0-9]/gi, '') || 'bin';
  const names = items.length === 1 ? [`in.${extOf(first)}`] : items.map((it, i) => `in${i}.${extOf(it)}`);
  const who = items.length === 1 ? first.name : t('{0}개 파일', { 0: items.length });
  const go = async multi => {
    ctx.progress(null, t('{0}: 영상 엔진 준비 중…', { 0: who }));
    const extraFiles = typeof extra === 'function' ? extra(names) : extra;
    const inputs = [];
    for (const [i, it] of items.entries()) inputs.push({ name: names[i], data: new Uint8Array(await it.blob.arrayBuffer()) }); // a fresh copy per try
    for (const f of extraFiles) inputs.push({ name: f.name, data: f.data.slice() });
    return F.session(inputs, async ({ exec, read }) => {
      const infos = [];
      for (const n of names) infos.push(await F.probeIn(exec, n));
      const p = await plan(items.length === 1 ? infos[0] : infos, F, { threads: multi ? F.encoderThreads() : 0, exec, names });
      checkCancel(ctx.signal);
      const out = `out.${p.ext}`;
      const label = t('{0}: 변환 중', { 0: who });
      ctx.progress(0, label);
      const inArgs = p.raw ? [] : [...(p.before || []), '-i', names[0], ...names.slice(1).flatMap(n => ['-i', n]), ...(p.inputs || [])];
      await exec([...inArgs, ...p.args, '-y', out], { onProgress: f => ctx.progress(f, label), duration: p.duration || 0 });
      const bytes = await read(out);
      if (!bytes?.length) throw F.userError(t('{0}: 결과 파일이 비어 있어요.', { 0: who }));
      return { name: p.name || outName(first, p.ext), blob: new Blob([bytes], { type: MIME[p.ext] || 'application/octet-stream' }), note: p.note ?? fmtTime(items.length === 1 ? infos[0].duration : null) };
    }, { signal: ctx.signal, mt: multi });
  };
  const multi = mt && F.canMultiThread();
  try {
    const r = await go(multi);
    engines.threads = multi ? F.encoderThreads() : 1;
    return r;
  } catch (e) {
    // the multi-threaded engine stalled or crashed: the same job again on the single-thread one
    if (!multi || !(e instanceof F.EngineStalled) || ctx.signal?.aborted) throw e;
    console.warn('ffmpeg mt: falling back to one thread', e);
    ctx.log?.(t('{0}: 여러 코어 엔진이 멈춰서 한 코어로 다시 변환해요.', { 0: who }), 'warn');
    engines.threads = 1;
    return go(false);
  }
}
/** One item (see convertMulti; plan gets that item's info). */
export const convert = (it, ctx, plan, opts) => convertMulti([it], ctx, plan, opts);

export const AUDIO_ARGS = {
  mp3: kb => ['-c:a', 'libmp3lame', '-b:a', `${kb}k`],
  m4a: kb => ['-c:a', 'aac', '-b:a', `${kb}k`, '-movflags', '+faststart'],
  // Vorbis takes a quality level, not a bit rate (a fixed rate fails for low-rate mono sound)
  ogg: kb => ['-c:a', 'libvorbis', '-q:a', String({ 128: 4, 192: 6, 320: 9 }[kb] ?? 6)],
  wav: () => ['-c:a', 'pcm_s16le'],
  flac: () => ['-c:a', 'flac'],
};
const BITRATE = { key: 'kbps', label: '음질 (kbps)', type: 'select', default: '192', options: [['128', '128 (작게)'], ['192', '192 (보통)'], ['320', '320 (높게)']], help: 'WAV, FLAC은 무손실이라 적용 안 됨' };

function soundOp({ id, title, desc, accepts, suggest, formats, noSound }) {
  defineOp({
    id, group: '미디어', icon: 'music', title, desc, accepts, suggest,
    params: [{ key: 'format', label: '형식', type: 'select', default: 'mp3', options: formats }, BITRATE],
    async run(items, params, ctx) {
      const outs = [];
      for (const it of items) {
        outs.push(await convert(it, ctx, (info, F) => {
          if (!info.audio) throw F.userError(t(noSound, { 0: it.name }));
          return { ext: params.format, args: ['-vn', '-map', '0:a:0', ...AUDIO_ARGS[params.format](params.kbps)] };
        }));
      }
      return outs;
    },
  });
}

soundOp({
  id: 'audio-extract', title: '소리 추출', desc: '영상에서 소리만 꺼내 MP3, M4A, WAV로',
  accepts: items => all(items, isVideo), suggest: items => items.some(isVideo),
  formats: [['mp3', 'MP3'], ['m4a', 'M4A (AAC)'], ['wav', 'WAV (무손실)'], ['ogg', 'OGG']],
  noSound: '{0}: 소리가 없는 영상이에요.',
});
soundOp({
  id: 'audio-convert', title: '소리 변환', desc: 'MP3, M4A, WAV, OGG, FLAC 사이 변환',
  accepts: items => all(items, isAudio), suggest: items => items.some(isAudio),
  formats: [['mp3', 'MP3'], ['m4a', 'M4A (AAC)'], ['wav', 'WAV (무손실)'], ['flac', 'FLAC (무손실, 작게)'], ['ogg', 'OGG']],
  noSound: '{0}: 소리를 찾지 못했어요.',
});

const CRF = { mp4: { high: 20, normal: 24, small: 30 }, webm: { high: 12, normal: 24, small: 36 } };

/** Scale filter: "720p" means the short side (a portrait phone video becomes 720 wide); never upscale. */
export function scaleFor(v, target) {
  const short = Math.min(v.width, v.height);
  if (!target || short <= target) return 'scale=trunc(iw/2)*2:trunc(ih/2)*2'; // H.264 needs even sizes
  return v.height <= v.width ? `scale=-2:${target}` : `scale=${target}:-2`;
}

defineOp({
  id: 'video-convert', group: '미디어', icon: 'film', title: '영상 변환',
  desc: 'MOV, AVI, MKV 등을 MP4나 WebM으로. 크기 줄이기',
  accepts: items => all(items, isVideo),
  params: [
    { key: 'format', label: '형식', type: 'select', default: 'mp4', options: [['mp4', 'MP4 (H.264, 어디서나 재생)'], ['webm', 'WebM (VP8)']] },
    { key: 'height', label: '화면 크기', type: 'select', default: '0', options: [['0', '그대로'], ['1080', '1080p'], ['720', '720p'], ['480', '480p'], ['360', '360p']], help: '원본보다 크게 만들지는 않음' },
    { key: 'quality', label: '화질', type: 'select', default: 'normal', options: [['high', '높게 (가장 좋은 화질)'], ['normal', '보통'], ['small', '작게 (파일 작음)'], ['keep', '원본 그대로 (다시 압축 안 함, 즉시)']], help: '원본 그대로: MOV·MKV 안의 영상을 MP4로 옮기기만 해요. 크기는 못 바꿔요' },
    { key: 'mute', label: '소리 빼기', type: 'checkbox', default: false },
  ],
  async run(items, params, ctx) {
    const outs = [];
    for (const it of items) {
      // v9.2: the browser's own (often hardware) codecs first; ffmpeg.wasm when they can not do this file
      // 'high' = x264 (the best quality per byte, as desktop ffmpeg) even though it is slower
      const F0 = await lazy();
      // v14: "원본 그대로" = move the streams into the new box, no engine time; ffmpeg decides if it can
      if (params.quality === 'keep') { outs.push(await keepOrConvert(it, params, ctx)); continue; }
      const x264First = engines.x264First && params.format === 'mp4' && F0.canMultiThread() && it.blob.size <= F0.MAX_INPUT
        && !globalThis.matchMedia?.('(pointer: coarse)').matches; // phones: their hardware encoder is the better deal
      if (engines.webcodecs && params.quality !== 'high' && !x264First) {
        const label = t('{0}: 변환 중', { 0: it.name });
        ctx.progress(0, label);
        const W = await lazyFast();
        const fast = await W.convertVideo(it.blob, { format: params.format, height: +params.height, quality: params.quality, mute: params.mute, signal: ctx.signal, onProgress: f => ctx.progress(f, label) });
        checkCancel(ctx.signal);
        if (fast) {
          engines.last = `webcodecs:${fast.codec}`;
          outs.push({ name: outName(it, params.format), blob: fast.blob, note: `${fmtTime(fast.duration)} · ${fast.width}×${fast.height}` });
          continue;
        }
      }
      engines.last = !engines.webcodecs ? 'ffmpeg' : params.quality === 'high' ? 'ffmpeg (high quality)' : x264First ? 'ffmpeg (x264 first)' : `ffmpeg (${(await lazyFast()).lastReason})`;
      const viaFfmpeg = () => convert(it, ctx, (info, F, { threads }) => {
        if (!info.video) throw F.userError(t('{0}: 영상을 찾지 못했어요.', { 0: it.name }));
        // v14: a file that is already small H.264 (screen recordings, exports) only gets worse when compressed
        // again: move it as it is (same size class, no quality loss, no time)
        const copy = remuxPlan(it, info, params, { auto: true });
        if (copy) return copy;
        const crf = CRF[params.format][params.quality] ?? CRF[params.format].normal;
        const sound = info.audio && !params.mute;
        const v = params.format === 'mp4'
          ? ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', String(crf), '-pix_fmt', 'yuv420p', '-movflags', '+faststart', ...(threads ? ['-threads', String(threads)] : [])]
          : ['-c:v', 'libvpx', '-deadline', 'realtime', '-cpu-used', '8', '-crf', String(crf), '-b:v', '2M', ...(threads ? ['-threads', String(threads), '-row-mt', '1'] : [])];
        const a = !sound ? ['-an'] : params.format === 'mp4' ? ['-c:a', 'aac', '-b:a', '128k'] : ['-c:a', 'libvorbis', '-q:a', '4'];
        // 0:V = a real video stream, never cover art
        // threads also for the decoder (an input option): decoding 1080p was the slowest step
        return { ext: params.format, before: threads ? ['-threads', String(threads)] : [], args: ['-map', '0:V:0', ...(sound ? ['-map', '0:a:0'] : []), '-vf', scaleFor(info.video, +params.height), ...v, ...a] };
      }, { mt: true }); // v12: x264/VP8 on every core when the page allows threads (falls back by itself)
      try {
        outs.push(await viaFfmpeg());
      } catch (e) {
        // x264 first could not do this file (a codec the engine lacks, such as AV1, or too little memory):
        // the browser's own codecs may still can
        if (!x264First || !engines.webcodecs || params.quality === 'high' || e instanceof Cancelled || ctx.signal?.aborted) throw e;
        console.warn('video: x264 failed, trying the browser codecs', e);
        const label = t('{0}: 변환 중', { 0: it.name });
        const fast = await (await lazyFast()).convertVideo(it.blob, { format: params.format, height: +params.height, quality: params.quality, mute: params.mute, signal: ctx.signal, onProgress: f => ctx.progress(f, label) });
        checkCancel(ctx.signal);
        if (!fast) throw e;
        engines.last = `webcodecs:${fast.codec} (after x264 failed)`;
        outs.push({ name: outName(it, params.format), blob: fast.blob, note: `${fmtTime(fast.duration)} · ${fast.width}×${fast.height}` });
      }
    }
    return outs;
  },
});

/**
 * v14: copy the streams into an MP4/WebM without compressing again, when the codecs fit that box.
 * auto: only when asked for "보통" at the same size and the file is H.264 already at a low bit rate
 * (under 0.05 bits per pixel per frame: compressing again would not make it smaller, only worse).
 */
function remuxPlan(it, info, params, { auto = false } = {}) {
  const v = info.video, a = params.mute ? null : info.audio;
  if (!v) return null;
  const webmOk = c => ['vp8', 'vp9', 'av1'].includes(c?.codec), webmSound = c => !c || ['opus', 'vorbis'].includes(c.codec);
  const fits = params.format === 'webm' ? webmOk(v) && webmSound(a) : V.mp4Copyable(v, a);
  if (!fits) return null;
  if (auto) {
    if (params.format !== 'mp4' || params.quality !== 'normal' || v.codec !== 'h264') return null;
    if (+params.height && Math.min(v.width, v.height) > +params.height) return null; // asked to make it smaller
    const bpp = info.duration && v.fps ? it.blob.size * 8 / info.duration / (v.width * v.height * v.fps) : Infinity;
    if (!(bpp < 0.05)) return null;
  }
  const mp4 = params.format === 'mp4';
  return {
    ext: params.format,
    args: ['-map', '0:V:0', ...(a ? ['-map', '0:a:0'] : []), '-c', 'copy', ...(mp4 ? ['-movflags', '+faststart'] : [])],
    note: `${fmtTime(info.duration)} · ${v.width}×${v.height} · ${auto ? t('이미 작게 압축돼 있어 화질 그대로 옮김') : t('화질 그대로')}`,
    remux: true,
  };
}
async function keepOrConvert(it, params, ctx) {
  let fell = false;
  const r = await convert(it, ctx, (info, F, { threads }) => {
    if (!info.video) throw F.userError(t('{0}: 영상을 찾지 못했어요.', { 0: it.name }));
    const copy = remuxPlan(it, info, params);
    if (copy) { engines.last = 'remux'; return copy; }
    // the codec does not fit the chosen box: compress at "high" instead, and say so
    fell = true;
    engines.last = 'ffmpeg (keep → high)';
    const crf = CRF[params.format].high, sound = info.audio && !params.mute;
    const v = params.format === 'mp4'
      ? ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', String(crf), '-pix_fmt', 'yuv420p', '-movflags', '+faststart', ...(threads ? ['-threads', String(threads)] : [])]
      : ['-c:v', 'libvpx', '-deadline', 'realtime', '-cpu-used', '8', '-crf', String(crf), '-b:v', '2M', ...(threads ? ['-threads', String(threads), '-row-mt', '1'] : [])];
    const a = !sound ? ['-an'] : params.format === 'mp4' ? ['-c:a', 'aac', '-b:a', '160k'] : ['-c:a', 'libvorbis', '-q:a', '5'];
    const vf = +params.height && Math.min(info.video.width, info.video.height) > +params.height ? scaleFor(info.video, +params.height) : 'scale=trunc(iw/2)*2:trunc(ih/2)*2';
    return { ext: params.format, before: threads ? ['-threads', String(threads)] : [], args: ['-map', '0:V:0', ...(sound ? ['-map', '0:a:0'] : []), '-vf', vf, ...v, ...a],
      note: `${fmtTime(info.duration)} · ${t('이 형식은 그대로 넣을 수 없어 높은 화질로 다시 압축함')}` };
  }, { mt: true });
  if (fell) ctx.log?.(t('{0}: 이 형식은 그대로 넣을 수 없어 높은 화질로 다시 압축했어요.', { 0: it.name }), 'warn');
  return r;
}

defineOp({
  id: 'make-gif', group: '미디어', icon: 'gif', title: 'GIF 만들기',
  desc: '영상의 한 구간을 움직이는 그림으로',
  accepts: items => all(items, isVideo),
  params: [
    { key: 'start', label: '시작 (초 또는 분:초)', type: 'text', default: '0' },
    { key: 'length', label: '길이 (초, 최대 20)', type: 'number', default: 4, min: 0.5, max: 20, step: 0.5 },
    { key: 'width', label: '가로 크기 (px)', type: 'select', default: '480', options: [['320', '320'], ['480', '480'], ['640', '640']] },
    { key: 'fps', label: '초당 장면', type: 'select', default: '12', options: [['8', '8'], ['12', '12'], ['15', '15']] },
  ],
  async run(items, params, ctx) {
    const F = await lazy();
    const start = F.parseTime(params.start) || 0;
    const len = Math.min(20, Math.max(0.5, +params.length || 4));
    const outs = [];
    for (const it of items) {
      // v12: our own encoder on the browser's decoder first (no engine, frames in parallel); ffmpeg if it can not
      if (engines.webcodecs) {
        const G = await import('../lib/gif.js');
        const label = t('{0}: 변환 중', { 0: it.name });
        ctx.progress(0, label);
        const r = await G.videoToGif(it.blob, { start, length: len, width: +params.width || 480, fps: +params.fps || 12, signal: ctx.signal, onProgress: f => ctx.progress(f, label) });
        checkCancel(ctx.signal);
        if (r?.pastEnd != null) throw new Error(t('{0}: 시작 시간이 영상 길이({1})보다 길어요.', { 0: it.name, 1: fmtTime(r.pastEnd) }));
        if (r) {
          engines.gif = 'own';
          outs.push({ name: `${stem(it)}.gif`, blob: r.blob, note: t('{0}초', { 0: len }) });
          continue;
        }
        engines.gif = `ffmpeg (${G.lastReason})`;
      } else engines.gif = 'ffmpeg';
      outs.push(await convert(it, ctx, info => {
        if (!info.video) throw F.userError(t('{0}: 영상을 찾지 못했어요.', { 0: it.name }));
        if (info.duration != null && start >= info.duration) throw F.userError(t('{0}: 시작 시간이 영상 길이({1})보다 길어요.', { 0: it.name, 1: fmtTime(info.duration) }));
        const w = Math.min(+params.width || 480, info.video.width || 4096);
        const vf = `fps=${+params.fps || 12},scale=${w}:-2:flags=lanczos,split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=4`;
        // -ss/-t before -i: only the chosen part is decoded (the palette waits for the end of its input)
        return { before: ['-ss', String(start), '-t', String(len)], args: ['-map', '0:V:0', '-an', '-vf', vf, '-loop', '0'], ext: 'gif', name: `${stem(it)}.gif`, note: t('{0}초', { 0: len }) };
      }));
    }
    return outs;
  },
});

/* ── v10: subtitles (SMI ↔ SRT ↔ VTT, sync shift, frame-rate fix) ── */
const SUB_EXT = ['smi', 'sami', 'srt', 'vtt'];
const isSubs = it => ['smi', 'srt', 'vtt'].includes(it.det?.ext) || (it.det?.kind === 'text' && SUB_EXT.includes(splitName(it.name).ext));

defineOp({
  id: 'subs-convert', group: '미디어', icon: 'text', title: '자막 변환',
  desc: 'SMI, SRT, VTT 바꾸기, 싱크 맞추기',
  accepts: items => all(items, isSubs),
  suggest: () => true,
  params: [
    { key: 'to', label: '바꿀 형식', type: 'select', default: 'srt', options: [['srt', 'SRT (.srt)'], ['smi', 'SMI (.smi)'], ['vtt', 'WebVTT (.vtt)']] },
    { key: 'shift', label: '싱크 (초)', type: 'number', default: 0, step: 0.1, min: -3600, max: 3600, help: '+는 자막을 늦게, -는 빠르게. 예: 자막이 1.5초 먼저 나오면 1.5' },
    { key: 'ratio', label: '프레임 속도 보정', type: 'select', default: '1', options: [['1', '그대로'], [String(25 / 23.976), '25fps 자막을 23.976fps 영상에'], [String(23.976 / 25), '23.976fps 자막을 25fps 영상에']] },
  ],
  async run(items, p, ctx) {
    const S = await import('../core/subs.js');
    const { readText } = await import('../ui.js');
    const out = [];
    for (const it of items) {
      checkCancel(ctx.signal);
      const text = await readText(it.blob, Infinity);
      const kind = S.sniffSubs(text);
      if (!kind) throw new Error(t('{0}: 자막 파일이 아니에요 (SMI, SRT, VTT만).', { 0: it.name }));
      // an SMI can hold several languages: one output file per language
      const tracks = kind === 'smi'
        ? (({ langs, cues }) => langs.map(l => ({ suffix: langs.length > 1 ? `_${l.name || l.cls}` : '', cues: cues[l.cls] })))(S.parseSmi(text))
        : [{ suffix: '', cues: S.parseSrt(text) }];
      const { stem, ext } = splitName(it.name);
      const moved = Number(p.shift) || Number(p.ratio) !== 1;
      for (const tr of tracks) {
        const cues = S.retime(tr.cues, { shiftMs: Math.round((Number(p.shift) || 0) * 1000), ratio: Number(p.ratio) || 1 });
        if (!cues.length) continue;
        const body = p.to === 'smi' ? S.writeSmi(cues, { title: stem }) : p.to === 'vtt' ? S.writeVtt(cues) : S.writeSrt(cues);
        const same = !tr.suffix && (ext === p.to || (ext === 'sami' && p.to === 'smi'));
        const name = `${stem}${tr.suffix}${same && moved ? '_싱크' : ''}.${p.to}`;
        // UTF-8 with a BOM for SRT/SMI: older players and Windows apps then read Korean correctly
        const bom = p.to === 'vtt' ? '' : '\uFEFF';
        const type = { srt: 'application/x-subrip', smi: 'application/smil', vtt: 'text/vtt' }[p.to];
        out.push({ name, blob: new Blob([bom + body], { type: `${type};charset=utf-8` }), note: t('{0}줄', { 0: cues.length }) });
      }
      ctx.log(`${it.name} → ${p.to.toUpperCase()}`);
    }
    if (!out.length) throw new Error(t('바꿀 자막이 없어요.'));
    return out;
  },
});

/* ── v10: cut a part out of a video or a sound file; v14: exact without compressing again, and a cutting screen ── */
export const parseClock = V.parseClock;
const COPY_EXT = ['mp4', 'mov', 'm4v', 'mkv', 'webm', 'avi', 'ts', 'mp3', 'm4a', 'aac', 'ogg', 'opus', 'flac', 'wav'];
const MP4_BOX = ['mp4', 'mov', 'm4v', 'm4a'];

/**
 * The cut itself (also used by the cutting screen). mode 'copy': no new compression. In an MP4/MOV the file
 * starts at the key frame before `start` and an edit list says "show from start": exact to the frame in
 * players, but those lead-in frames stay inside the file (the note says how many seconds). 'exact': compressed
 * again from `start`, nothing hidden.
 */
export async function trimRun(items, p, ctx) {
  const start = V.parseClock(p.start) ?? 0, end = V.parseClock(p.end);
  if (!Number.isFinite(start) || (end !== null && !Number.isFinite(end))) throw new Error(t('시작과 끝은 1:30 이나 90 처럼 적어 주세요.'));
  if (end !== null && end <= start) throw new Error(t('끝이 시작보다 뒤여야 해요.'));
  const span = end === null ? null : end - start;
  const cut = name => `${splitName(name).stem}_${fmtTime(start).replace(':', '.')}-${end === null ? t('끝') : fmtTime(end).replace(':', '.')}`;
  const outs = [];
  for (const it of items) {
    checkCancel(ctx.signal);
    const ext = (splitName(it.name).ext || it.det?.ext || '').toLowerCase();
    // exact cut of a video: the browser's own codecs first (fast), ffmpeg when they can not do it
    if (p.mode === 'exact' && isVideo(it) && engines.webcodecs) {
      const label = t('{0}: 변환 중', { 0: it.name });
      const W = await lazyFast();
      const format = ext === 'webm' ? 'webm' : 'mp4';
      const fast = await W.convertVideo(it.blob, { format, trim: { start, end: end ?? Infinity }, signal: ctx.signal, onProgress: f => ctx.progress(f, label) });
      checkCancel(ctx.signal);
      if (fast?.pastEnd != null) throw new Error(t('{0}: 시작({1})이 길이({2})보다 뒤예요.', { 0: it.name, 1: fmtTime(start), 2: fmtTime(fast.pastEnd) }));
      if (fast) {
        engines.last = `webcodecs:${fast.codec}`;
        const stop = Math.min(end ?? Infinity, fast.duration ?? Infinity);
        outs.push({ name: `${cut(it.name)}.${format}`, blob: fast.blob, note: Number.isFinite(stop) ? fmtTime(stop - start) : '?' });
        continue;
      }
    }
    let editList = false;
    const r = await convert(it, ctx, (info, F) => {
      if (info.duration && start >= info.duration) throw F.userError(t('{0}: 시작({1})이 길이({2})보다 뒤예요.', { 0: it.name, 1: fmtTime(start), 2: fmtTime(info.duration) }));
      const before = ['-ss', String(start)];
      const len = span === null ? [] : ['-t', String(span)];
      const stop = Math.min(end ?? Infinity, info.duration || Infinity);
      const note = Number.isFinite(stop) ? fmtTime(stop - start) : fmtTime(span);
      const streams = info.video ? ['-map', '0:V?', '-map', '0:a?'] : ['-map', '0:a?'];
      if (p.mode !== 'exact') {
        // an MP4-style box keeps the cut exact (edit list); other boxes holding MP4-friendly codecs move into one
        let out;
        if (MP4_BOX.includes(ext)) out = ext;
        else if (info.video && V.mp4Copyable(info.video, info.audio)) out = 'mp4';
        else if (!info.video && info.audio?.codec === 'aac') out = 'm4a';
        else out = COPY_EXT.includes(ext) ? ext : (info.video ? 'mkv' : 'mka');
        editList = MP4_BOX.includes(out);
        // sound alone cuts at its own short frames (a few hundredths of a second); a video outside MP4 starts at
        // the key frame before the cut
        const late = info.video && !editList;
        return { before, duration: Number.isFinite(stop) ? stop - start : 0, ext: out, name: `${cut(it.name)}.${out}`, note: late ? `${note} · ${t('키프레임에서 시작해 조금 앞부터 나올 수 있어요')}` : note,
          args: [...len, ...streams, '-c', 'copy', ...(editList ? [] : ['-avoid_negative_ts', 'make_zero']), ...(['mp4', 'mov', 'm4v', 'm4a'].includes(out) ? ['-movflags', '+faststart'] : [])] };
      }
      if (info.video) {
        const sound = !!info.audio;
        return { before, ext: 'mp4', name: `${cut(it.name)}.mp4`, note, args: [...len, '-map', '0:V:0', ...(sound ? ['-map', '0:a:0'] : []), '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', ...(sound ? ['-c:a', 'aac', '-b:a', '192k'] : ['-an']), '-movflags', '+faststart'] };
      }
      const aext = AUDIO_ARGS[ext] ? ext : 'mp3';
      return { before, ext: aext, name: `${cut(it.name)}.${aext}`, note, args: [...len, '-vn', '-map', '0:a:0', ...AUDIO_ARGS[aext]('192')] };
    });
    // how much the edit list hides at the start (key frame → cut point): told, never silently kept
    if (editList && isVideo(it)) {
      const tracks = await V.mp4Tracks(r.blob).catch(() => null);
      const hidden = tracks?.find(x => x.kind === 'vide')?.skip ?? 0;
      if (hidden > 0.15) r.note += ` · ${t('앞부분 {0}초가 파일 안에 숨어 있음', { 0: hidden.toFixed(1) })}`;
      r.hidden = hidden;
    }
    engines.last = editList ? 'copy (edit list)' : p.mode === 'exact' ? 'ffmpeg (exact)' : 'copy';
    outs.push(r);
  }
  return outs;
}

defineOp({
  id: 'media-trim', group: '미디어', icon: 'film', title: '구간 자르기',
  desc: '영상이나 소리에서 원하는 부분만',
  accepts: items => all(items, it => isVideo(it) || isAudio(it)),
  params: [
    { key: 'start', label: '시작', type: 'text', default: '0:00', help: '분:초 또는 초. 예: 1:30, 90, 1:02:03' },
    { key: 'end', label: '끝', type: 'text', default: '', help: '비우면 끝까지' },
    { key: 'mode', label: '방식', type: 'select', default: 'copy', options: [['copy', '정확하게, 화질 그대로 (빠름)'], ['exact', '다시 압축 (숨은 부분 없음, 느림)']],
      help: 'MP4·MOV는 다시 압축하지 않고 고른 장면부터 정확히 잘라요. 다만 바로 앞 키프레임부터의 몇 초가 파일 안에 숨어 남아요. 남에게 보이면 안 되는 장면을 잘라 낼 때는 "다시 압축"을 고르세요' },
  ],
  run: trimRun,
  // the cutting screen: watch, pick the start and the end, then cut through the normal run
  async view(items, ctx) {
    const it = items.find(x => isVideo(x) || isAudio(x));
    if (!it) throw new Error(t('영상이나 소리 파일을 고르세요.'));
    const { openTrimmer } = await import('../lib/trimmer.js');
    return openTrimmer(it, ctx);
  },
});
