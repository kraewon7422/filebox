// v9.2: video conversion on the browser's own codecs (WebCodecs, through Mediabunny).
//
// ffmpeg.wasm runs every frame through a software encoder on one CPU thread inside WebAssembly. The browser
// already ships native decoders and encoders (often the graphics chip's): WebCodecs hands frames to those.
// Mediabunny reads the file in pieces straight from the Blob (no copy of the whole file into wasm memory, so
// no 500 MB input limit), demuxes, decodes, scales, encodes and muxes.
//
// Returns null when this path can not do the job as asked (format it can not read, codec the browser can not
// decode or encode, a sound track it would have to drop): the caller then uses ffmpeg.wasm as before.
const lazy = () => import('../../vendor/mediabunny/mediabunny.min.mjs');

/** Is WebCodecs here at all? (Safari < 16.4, old browsers, Node: no) */
export const hasWebCodecs = () => typeof globalThis.VideoEncoder === 'function' && typeof globalThis.VideoDecoder === 'function';

/** Output size: "720p" = the short side; never larger than the source; even numbers (encoders need them). */
export function fitSize(w, h, target) {
  const even = n => Math.max(2, Math.round(n / 2) * 2);
  const short = Math.min(w, h);
  if (!target || short <= target) return { width: even(w), height: even(h) };
  const k = target / short;
  return { width: even(w * k), height: even(h * k) };
}

/** Why the last call handed the file back to ffmpeg (for tests and bug reports). */
export let lastReason = null;
const no = why => { lastReason = why; return null; };

const QUALITY = { high: 'QUALITY_HIGH', normal: 'QUALITY_MEDIUM', small: 'QUALITY_LOW' };

/**
 * Convert a video Blob. opts: { format: 'mp4'|'webm', height: 0|1080|720|…, quality: 'high'|'normal'|'small',
 * mute, trim: { start, end } in seconds (v10), onProgress(0..1), signal }.
 * → { blob, codec, width, height, duration } | null (use ffmpeg instead).
 */
export async function convertVideo(blob, opts = {}) {
  const { format = 'mp4', height = 0, quality = 'normal', mute = false, trim = null, onProgress, signal } = opts;
  lastReason = null;
  if (!hasWebCodecs()) return no('no WebCodecs');
  const M = await lazy();
  const input = new M.Input({ source: new M.BlobSource(blob), formats: M.ALL_FORMATS });
  try {
    let video;
    try { video = await input.getPrimaryVideoTrack(); } catch { return no('container'); } // a container it can not read
    if (!video) return no('no video track');
    // a cut that starts past the end: say so (the caller shows the message) instead of making an empty file
    if (trim) {
      const length = await input.computeDuration().catch(() => null);
      if (length != null && trim.start >= length) return { pastEnd: length };
    }
    if (!(await video.canDecode())) return no(`cannot decode ${await video.getCodecParameterString().catch(() => '?') || video.codec}`);
    const audio = mute ? null : await input.getPrimaryAudioTrack().catch(() => null);
    const size = fitSize(video.displayWidth, video.displayHeight, height);
    // MP4 → H.264 (plays everywhere); WebM → VP9, else VP8
    const wanted = format === 'mp4' ? ['avc'] : ['vp9', 'vp8'];
    const q = M[QUALITY[quality] || QUALITY.normal];
    const codec = await M.getFirstEncodableVideoCodec(wanted, { width: size.width, height: size.height, bitrate: q });
    if (!codec) return no(`cannot encode ${wanted}`);
    const audioCodec = !audio ? null : await M.getFirstEncodableAudioCodec(format === 'mp4' ? ['aac'] : ['opus', 'vorbis'], { numberOfChannels: Math.min(2, audio.numberOfChannels || 2), sampleRate: audio.sampleRate || 48000 }).catch(() => null);
    if (audio && !audioCodec && !(await audio.canDecode())) return no('sound: cannot decode or encode');

    const target = new M.BufferTarget();
    const output = new M.Output({
      format: format === 'mp4' ? new M.Mp4OutputFormat({ fastStart: 'in-memory' }) : new M.WebMOutputFormat(),
      target,
    });
    const conv = await M.Conversion.init({
      input, output, tracks: 'primary', showWarnings: false,
      ...(trim ? { trim: { start: trim.start, ...(Number.isFinite(trim.end) ? { end: trim.end } : {}) } } : {}),
      video: { width: size.width, height: size.height, fit: 'fill', codec, quality: q, forceTranscode: true, hardwareAcceleration: 'no-preference' },
      // sound: copied as it is when the container takes it (no quality loss, no time), otherwise re-encoded
      audio: mute ? { discard: true } : { codec: audioCodec || undefined, quality: M.QUALITY_HIGH, numberOfChannels: audio && audio.numberOfChannels > 2 ? 2 : undefined },
    });
    // a sound track that would be silently dropped: let ffmpeg do it instead
    const lost = conv.discardedTracks.filter(d => d.reason !== 'discarded_by_user' && d.track.type !== 'subtitle');
    if (!conv.isValid || lost.length) return no(`dropped: ${conv.discardedTracks.map(d => `${d.track.type}/${d.reason}`).join(', ') || 'invalid'}`);
    if (onProgress) conv.onProgress = p => onProgress(Math.min(1, Math.max(0, p)));
    const stop = () => conv.cancel();
    signal?.addEventListener('abort', stop, { once: true });
    try {
      await conv.execute();
    } finally { signal?.removeEventListener('abort', stop); }
    if (signal?.aborted) throw new DOMException('cancelled', 'AbortError');
    const duration = await input.computeDuration().catch(() => null);
    return {
      blob: new Blob([target.buffer], { type: format === 'mp4' ? 'video/mp4' : 'video/webm' }),
      codec, width: size.width, height: size.height, duration,
    };
  } catch (e) {
    if (signal?.aborted || e?.name === 'AbortError' || e?.name === 'ConversionCanceledError') throw new DOMException('cancelled', 'AbortError');
    console.warn('webcodecs: falling back to ffmpeg', e);
    return no(`error: ${e?.message || e}`); // an encoder or decoder failed midway (driver, odd stream): ffmpeg takes over
  } finally {
    input.dispose?.();
  }
}

