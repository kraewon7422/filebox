// v14: pure helpers of the video editing tools: MP4 box reading, join check, rotation, crop, speed, target size.
import { parseMoov, mp4Tracks, canCopyJoin, isMirrored, fingerprint, mp4Copyable, rotateBy, cropRect, parseCropdetect, atempoChain, targetPlan, parseClock, clock } from '../js/core/video.js';

const enc = s => [...s].map(c => c.charCodeAt(0));
const be32 = n => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const box = (type, ...parts) => { const body = parts.flat(); return [...be32(8 + body.length), ...enc(type), ...body]; };
/** a track: handler kind, media timescale, stsd payload bytes, optional first edit media time (in media units) */
function trak(kind, timescale, stsdBody, mediaTime = null, v1 = false) {
  const mdhd = box('mdhd', [0, 0, 0, 0], be32(0), be32(0), be32(timescale), be32(1000), [0, 0, 0, 0]);
  const hdlr = box('hdlr', [0, 0, 0, 0], be32(0), enc(kind), new Array(12).fill(0), [0]);
  const stsd = box('stsd', stsdBody);
  const mdia = box('mdia', mdhd, hdlr, box('minf', box('stbl', stsd)));
  if (mediaTime == null) return box('trak', mdia);
  const entry = v1 ? [...be32(0), ...be32(5000), ...be32(mediaTime < 0 ? 0xffffffff : 0), ...be32(mediaTime < 0 ? 0xffffffff : mediaTime), 0, 1, 0, 0]
    : [...be32(5000), ...be32(mediaTime >>> 0), 0, 1, 0, 0];
  const empty = v1 ? [...be32(0), ...be32(100), 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0, 1, 0, 0] : [...be32(100), 0xff, 0xff, 0xff, 0xff, 0, 1, 0, 0];
  // an empty edit first (media time -1), then the one that shows media: the first non-empty one counts
  const elst = box('elst', [v1 ? 1 : 0, 0, 0, 0], be32(2), empty, entry);
  return box('trak', box('edts', elst), mdia);
}
/** stsd body with one visual entry (avc1 w x h, avcC, a btrt that must not matter). Visual entry: 6 reserved,
 *  2 data ref, 16 pre-defined, width, height (offset 24), 4+4 resolution, 4, 2 frame count, 32 name, 2, 2 = 78 */
const be16 = n => [(n >> 8) & 255, n & 255];
const avc1 = (w, h, avcC, rate = 1000) => {
  const fixed = new Array(78).fill(0);
  fixed.splice(24, 4, ...be16(w), ...be16(h));
  return [0, 0, 0, 0, ...be32(1), ...box('avc1', fixed, box('avcC', avcC), box('btrt', be32(0), be32(rate), be32(rate)))];
};
/** stsd body with one mp4a entry: channels, rate, esds (bit rates + AudioSpecificConfig) */
const mp4a = (ch, hz, asc, rate = 128000) => {
  const dsi = [0x05, asc.length, ...asc];
  const dcd = [0x04, 13 + dsi.length, 0x40, 0x15, 0, 0, 0, ...be32(rate), ...be32(rate), ...dsi];
  const es = [0x03, 3 + dcd.length + 3, 0, 1, 0, ...dcd, 0x06, 1, 2];
  return [0, 0, 0, 0, ...be32(1), ...box('mp4a', new Array(8).fill(0), be16(0), new Array(6).fill(0), be16(ch), be16(16), be16(0), be16(0), be32(hz * 65536), box('esds', [0, 0, 0, 0], es))];
};
const mp4 = (...traks) => new Uint8Array([...box('ftyp', enc('isom'), be32(512)), ...box('mdat', new Array(40).fill(7)), ...box('moov', box('mvhd', new Array(20).fill(0)), ...traks)]);

export default function ({ test, eq, ok, throws }) {
  test('v14 video: moov tracks, configs and edit-list skip', async () => {
    const file = mp4(trak('vide', 15360, avc1(640, 360, [1, 2, 3]), 15360 * 2), trak('soun', 44100, mp4a(2, 44100, [0x12, 0x10]), 1024));
    const tr = await mp4Tracks(new Blob([file]));
    eq(tr.map(t => t.kind), ['vide', 'soun']);
    eq(tr[0].timescale, 15360);
    eq(tr[0].skip, 2);
    ok(Math.abs(tr[1].skip - 1024 / 44100) < 1e-9, 'sound priming');
    ok(tr[0].config !== tr[1].config, 'different configs');
    // real-shaped entries: the bit rate (btrt, esds rates) does not change the config; the set-up does
    const cfg = async (v, a) => (await mp4Tracks(new Blob([mp4(trak('vide', 15360, v), trak('soun', 44100, a))]))).map(t => t.config);
    const A = await cfg(avc1(640, 360, [1, 100, 0, 30, 9, 9]), mp4a(2, 44100, [0x12, 0x10]));
    const B = await cfg(avc1(640, 360, [1, 100, 0, 30, 9, 9], 5555), mp4a(2, 44100, [0x12, 0x10], 96000));
    eq(A, B, 'same set-up, other bit rates');
    ok((await cfg(avc1(640, 360, [1, 100, 0, 31, 9, 9]), mp4a(2, 44100, [0x12, 0x10])))[0] !== A[0], 'other SPS');
    ok((await cfg(avc1(480, 360, [1, 100, 0, 30, 9, 9]), mp4a(2, 44100, [0x12, 0x10])))[0] !== A[0], 'other size');
    ok((await cfg(avc1(640, 360, [1, 100, 0, 30, 9, 9]), mp4a(1, 44100, [0x12, 0x08])))[1] !== A[1], 'other sound set-up');
    ok(A[0].startsWith('avc1/640/360/avcC#'), A[0]);
    ok(A[1].startsWith('mp4a/2/16/44100/esds64#'), A[1]);
    const v1 = await mp4Tracks(new Blob([mp4(trak('vide', 1000, avc1(2, 2, [5]), 3000, true))]));
    eq(v1[0].skip, 3);
    eq(await mp4Tracks(new Blob([new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13])])), null);
    eq(await mp4Tracks(new Blob([enc('RIFF....AVI LIST')].map(a => new Uint8Array(a)))), null);
  });

  test('v14 video: the display matrix (tkhd) is read; turned or mirrored clips are not joined by copying', async () => {
    const F = 65536, I = 0x40000000;
    const tkhd = (a, b_, c, d) => box('tkhd', [0, 0, 0, 3], new Array(20).fill(0), new Array(8).fill(0), [0, 0, 0, 0, 1, 0, 0, 0],
      be32(a * F), be32(b_ * F), be32(0), be32(c * F), be32(d * F), be32(0), be32(0), be32(0), be32(I), be32(640 * F), be32(360 * F));
    const withTkhd = m => { const t = trak('vide', 15360, avc1(640, 360, [1, 2, 3])); return [...be32(8 + 84 + 8 + t.length - 8), ...enc('trak'), ...tkhd(...m), ...t.slice(8)]; };
    const read = async m => (await mp4Tracks(new Blob([mp4(withTkhd(m))])))[0].matrix;
    eq(await read([1, 0, 0, 1]), [1, 0, 0, 1]);
    eq(await read([0, 1, -1, 0]), [0, 1, -1, 0], '90°');
    ok(!isMirrored(await read([0, 1, -1, 0])), 'a turn is not a mirror');
    ok(isMirrored(await read([-1, 0, 0, 1])), 'left-right mirror');
    const v = m => ({ kind: 'vide', config: 'A', skip: 0, matrix: m });
    ok(canCopyJoin([[v([1, 0, 0, 1])], [v([1, 0, 0, 1])]]), 'same way up');
    ok(!canCopyJoin([[v([1, 0, 0, 1])], [v([0, 1, -1, 0])]]), 'portrait and landscape from one phone');
  });

  test('v14 video: join by copying only with identical set-ups and no cut lead-in', () => {
    const v = (cfg, skip = 0) => ({ kind: 'vide', config: cfg, skip });
    const s = cfg => ({ kind: 'soun', config: cfg, skip: 0.02 });
    ok(canCopyJoin([[v('A'), s('a')], [v('A'), s('a')], [v('A', 0.067), s('a')]]), 'same set-up, B-frame delay is fine');
    ok(!canCopyJoin([[v('A'), s('a')], [v('B'), s('a')]]), 'other video set-up');
    ok(!canCopyJoin([[v('A'), s('a')], [v('A'), s('b')]]), 'other sound set-up');
    ok(!canCopyJoin([[v('A'), s('a')], [v('A')]]), 'one without sound');
    ok(!canCopyJoin([[v('A')], [v('A', 2.5)]]), 'a cut with hidden lead-in');
    ok(!canCopyJoin([[v('A')], null]), 'not an MP4');
    ok(!canCopyJoin([[v('A')]]), 'one file');
  });

  test('v14 video: mp4 copy, rotation steps', () => {
    ok(mp4Copyable({ codec: 'h264' }, { codec: 'aac' }));
    ok(mp4Copyable({ codec: 'hevc' }, null));
    ok(!mp4Copyable({ codec: 'vp8' }, { codec: 'vorbis' }));
    ok(!mp4Copyable({ codec: 'h264' }, { codec: 'pcm_s16le' }));
    eq(rotateBy(0, 'cw'), 270);
    eq(rotateBy(0, 'ccw'), 90);
    eq(rotateBy(270, 'cw'), 180);
    eq(rotateBy(90, 'cw'), 0);
    eq(rotateBy(90, '180'), 270);
  });

  test('v14 video: centred crop and cropdetect', () => {
    eq(cropRect(1920, 1080, '9:16'), { w: 606, h: 1080, x: 656, y: 0 });
    eq(cropRect(1920, 1080, '1:1'), { w: 1080, h: 1080, x: 420, y: 0 });
    eq(cropRect(1080, 1920, '16:9'), { w: 1080, h: 606, x: 0, y: 656 });
    eq(cropRect(1920, 1080, '16:9'), null);
    eq(cropRect(1080, 1350, '4:5'), null);
    eq(cropRect(1081, 1921, '1:1'), { w: 1080, h: 1080, x: 0, y: 420 });
    eq(parseCropdetect('[x] crop=1920:800:0:140\n[x] crop=1920:816:0:132'), { w: 1920, h: 816, x: 0, y: 132 });
    eq(parseCropdetect('nothing'), null);
  });

  test('v14 video: atempo chain', () => {
    eq(atempoChain(2), 'atempo=2');
    eq(atempoChain(4), 'atempo=2,atempo=2');
    eq(atempoChain(3), 'atempo=2,atempo=1.5');
    eq(atempoChain(0.25), 'atempo=0.5,atempo=0.5');
    eq(atempoChain(0.75), 'atempo=0.75');
    throws(() => atempoChain(0));
  });

  test('v14 video: target size plan', () => {
    // 8 MB, 30 s, 1080p30 with sound: about 2 Mbps → 1080p bits per pixel too few → 720p
    const p = targetPlan({ bytes: 8e6, duration: 30, width: 1920, height: 1080, fps: 30, sound: true });
    eq(p.audioKbps, 128);
    ok(p.videoKbps > 1800 && p.videoKbps < 1900, `video kbps ${p.videoKbps}`);
    eq(p.height, 720);
    const total = (p.videoKbps + p.audioKbps) * 1000 * 30 / 8;
    ok(total <= 8e6 * 0.95 + 1, 'under the limit with room');
    // plenty of room: keep the size
    eq(targetPlan({ bytes: 100e6, duration: 30, width: 1920, height: 1080 }).height, null);
    // portrait phone video: "720" is the short side
    eq(targetPlan({ bytes: 8e6, duration: 30, width: 1080, height: 1920 }).height, 720);
    // no sound: all bits to the picture
    eq(targetPlan({ bytes: 8e6, duration: 30, width: 1280, height: 720, sound: false }).audioKbps, 0);
    // impossible: says how small it can go
    const no = targetPlan({ bytes: 100e3, duration: 600, width: 1920, height: 1080 });
    ok(no.tooSmall > 100e3, 'too small');
    throws(() => targetPlan({ bytes: 0, duration: 3, width: 2, height: 2 }));
  });

  test('v14 video: clock text', () => {
    eq(parseClock('1:30'), 90);
    eq(parseClock('1:02:03.5'), 3723.5);
    eq(parseClock(''), null);
    ok(Number.isNaN(parseClock('1분')), 'not a time');
    eq(clock(75.5), '1:15.5');
    eq(clock(3725), '1:02:05');
    eq(clock(9), '0:09');
    eq(clock(null), '?');
  });
}
