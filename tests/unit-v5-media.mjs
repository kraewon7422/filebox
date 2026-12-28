// v5: reading ffmpeg's stream report and time strings (no engine needed).
export default async function ({ test, eq, ok, throws }) {
  const F = await import('../js/lib/ffmpeg.js');

  await test('media: stream report with video and sound', async () => {
    const log = `Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'in.mp4':
  Duration: 00:01:02.50, start: 0.000000, bitrate: 1205 kb/s
  Stream #0:0[0x1](und): Video: h264 (High) (avc1 / 0x31637661), yuv420p(progressive), 1280x720 [SAR 1:1 DAR 16:9], 1070 kb/s, 29.97 fps, 29.97 tbr, 30k tbn (default)
  Stream #0:1[0x2](und): Audio: aac (LC) (mp4a / 0x6134706D), 44100 Hz, stereo, fltp, 128 kb/s (default)
At least one output file must be specified`;
    eq(F.parseProbe(log), { duration: 62.5, video: { codec: 'h264', width: 1280, height: 720, fps: 29.97, rotation: 0 }, audio: { codec: 'aac', rate: 44100, channels: 'stereo' } });
  });
  await test('media: sound only, cover art is not a video', async () => {
    const log = `  Duration: 00:00:03.00, start: 0.025057, bitrate: 192 kb/s
  Stream #0:0: Audio: mp3 (mp3float), 48000 Hz, mono, fltp, 192 kb/s
  Stream #0:1: Video: mjpeg (Baseline), yuvj420p(pc), 500x500, 90k tbr, 90k tbn (attached pic)`;
    const p = F.parseProbe(log);
    eq(p.video, null);
    eq(p.audio.codec, 'mp3');
    eq(p.duration, 3);
  });
  await test('media: a file that is not media gives a clear error', async () => {
    throws(() => F.parseProbe("in.mp4: Invalid data found when processing input"), /읽을 수 없는/);
  });
  await test('media: a phone video turned by 90° reports its shown size', async () => {
    const log = `  Duration: 00:00:05.00, start: 0.000000, bitrate: 9000 kb/s
  Stream #0:0[0x1](und): Video: hevc (Main) (hvc1 / 0x31637668), yuv420p(tv, bt709), 1920x1080, 8000 kb/s, 30 fps, 30 tbr, 600 tbn (default)
      Side data:
        displaymatrix: rotation of -90.00 degrees
  Stream #0:1[0x2](und): Audio: pcm_s16le ([1][0][0][0] / 0x0001), 22050 Hz, 1 channels, s16, 352 kb/s`;
    const p = F.parseProbe(log);
    eq(p.video, { codec: 'hevc', width: 1080, height: 1920, fps: 30, rotation: 270 });
    eq(p.audio.rate, 22050);
    const M = await import('../js/ops/media.js');
    eq(M.scaleFor(p.video, 720), 'scale=720:-2', 'portrait: 720p means 720 wide');
    eq(M.scaleFor({ width: 1280, height: 720 }, 480), 'scale=-2:480');
    eq(M.scaleFor({ width: 320, height: 240 }, 480), 'scale=trunc(iw/2)*2:trunc(ih/2)*2', 'never upscaled');
  });
  await test('media: times in seconds and min:sec', async () => {
    eq(F.parseTime(''), null);
    eq(F.parseTime('75'), 75);
    eq(F.parseTime('1:15'), 75);
    eq(F.parseTime('1:02:03.5'), 3723.5);
    eq(F.parseTime(' 0.5 '), 0.5);
    throws(() => F.parseTime('1분'), /분:초/);
    throws(() => F.parseTime('-3'), /분:초/);
  });
}
