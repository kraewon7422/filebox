// v12: our own GIF encoder. The decoder here is a small reference GIF reader (LZW + frames + transparency),
// so every check is an exact round trip of palette indices.
import { medianCut, makeLookup, quantize, diffFrame, lzw, frameBytes, gifHeader, delayOf, TRANSPARENT, sample, yuvToRgbaScaled } from '../js/core/gif.js';

/** Minimal GIF decoder: header, global palette, frames (graphic control + image + LZW) → composited index frames. */
function decodeGif(bytes) {
  const u16 = o => bytes[o] | (bytes[o + 1] << 8);
  const W = u16(6), H = u16(8);
  let o = 13 + (bytes[10] & 0x80 ? 3 << ((bytes[10] & 7) + 1) : 0);
  const canvas = new Uint8Array(W * H).fill(TRANSPARENT), frames = [];
  let trans = -1, delays = [];
  while (o < bytes.length) {
    const b = bytes[o++];
    if (b === 0x3b) break;
    if (b === 0x21) {
      const label = bytes[o++];
      if (label === 0xf9) { trans = bytes[o + 1] & 1 ? bytes[o + 4] : -1; delays.push(u16(o + 2)); }
      while (bytes[o]) o += bytes[o] + 1;
      o++;
      continue;
    }
    if (b !== 0x2c) throw new Error('bad block ' + b);
    const x = u16(o), y = u16(o + 2), w = u16(o + 4), h = u16(o + 6); o += 9;
    const min = bytes[o++];
    const data = [];
    while (bytes[o]) { data.push(...bytes.subarray(o + 1, o + 1 + bytes[o])); o += bytes[o] + 1; }
    o++;
    // LZW decode
    const clear = 1 << min, eoi = clear + 1, out = [];
    let size = min + 1, dict = [], pos = 0, prev = null;
    const reset = () => { dict = []; for (let i = 0; i < clear; i++) dict[i] = [i]; dict[clear] = []; dict[eoi] = null; size = min + 1; prev = null; };
    reset();
    const read = () => { let v = 0; for (let i = 0; i < size; i++, pos++) v |= ((data[pos >> 3] >> (pos & 7)) & 1) << i; return v; };
    for (;;) {
      const code = read();
      if (code === clear) { reset(); continue; }
      if (code === eoi) break;
      let entry;
      if (dict[code]) entry = dict[code]; else if (code === dict.length && prev) entry = [...prev, prev[0]]; else throw new Error('bad code ' + code);
      out.push(...entry);
      if (prev) { dict.push([...prev, entry[0]]); if (dict.length === (1 << size) && size < 12) size++; }
      prev = entry;
    }
    if (out.length !== w * h) throw new Error(`frame size ${out.length} != ${w * h}`);
    for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
      const v = out[j * w + i];
      if (v !== trans) canvas[(y + j) * W + x + i] = v;
    }
    frames.push(canvas.slice());
  }
  return { W, H, frames, delays };
}

export default function ({ test, eq, ok }) {
  test('gif: LZW round trip on random, flat and long inputs (dictionary resets past 4096 codes)', () => {
    let seed = 1; const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) >>> 16) & 255;
    for (const idx of [Uint8Array.of(7), new Uint8Array(5000).fill(3), Uint8Array.from({ length: 70000 }, rnd), Uint8Array.from({ length: 30000 }, (_, i) => (i >> 5) & 15)]) {
      const w = idx.length, pal = Array.from({ length: 256 }, (_, i) => [i, i, i]);
      const gif = new Uint8Array([...gifHeader(w > 65535 ? 65535 : w, 1, pal)]);
      // a 1-row frame can not be wider than 65535: use a column layout for the long one
      const W = Math.min(w, 1000), H = Math.ceil(w / W), full = new Uint8Array(W * H); full.set(idx);
      const head = gifHeader(W, H, pal);
      const fb = frameBytes({ x: 0, y: 0, w: W, h: H, idx: full }, 10);
      const d = decodeGif(new Uint8Array([...head, ...fb, 0x3b]));
      eq(d.frames.length, 1);
      ok(d.frames[0].every((v, i) => v === full[i]), 'indices differ');
      void gif;
    }
  });

  test('gif: changed rectangle + transparency rebuild every frame exactly', () => {
    const W = 40, H = 30, pal = Array.from({ length: 256 }, (_, i) => [i, 0, 0]);
    const a = new Uint8Array(W * H).fill(5), b = a.slice(), c = b.slice();
    for (let y = 10; y < 14; y++) for (let x = 20; x < 27; x++) b[y * W + x] = 9;
    const parts = [diffFrame(a, null, W, H), diffFrame(b, a, W, H), diffFrame(c, b, W, H), diffFrame(c, c, W, H)];
    eq([parts[1].x, parts[1].y, parts[1].w, parts[1].h], [20, 10, 7, 4], 'rect');
    eq([parts[3].w, parts[3].h], [1, 1], 'unchanged frame is 1×1');
    const bytes = new Uint8Array([...gifHeader(W, H, pal), ...parts.flatMap((p, k) => [...frameBytes(p, delayOf(k, 12))]), 0x3b]);
    const d = decodeGif(bytes);
    eq(d.frames.length, 4);
    [a, b, c, c].forEach((want, k) => ok(d.frames[k].every((v, i) => v === want[i]), `frame ${k}`));
    eq(d.delays, [8, 9, 8, 8], '12 fps delays add up');
    eq([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].reduce((s, k) => s + delayOf(k, 12), 0), 100, 'one second');
  });

  test('gif: YUV planes (I420 and NV12, BT.709 limited range) → RGB, same size and shrunk 4×, with a small odd-sized source', () => {
    // two halves: left pure red, right pure blue, in BT.709 limited range
    const toYuv = ([r, g, b]) => {
      const Kr = 0.2126, Kb = 0.0722, Kg = 1 - Kr - Kb, y = Kr * r + Kg * g + Kb * b;
      return [16 + y * 219 / 255, 128 + (b - y) / (2 * (1 - Kb)) * 224 / 255, 128 + (r - y) / (2 * (1 - Kr)) * 224 / 255].map(Math.round);
    };
    const red = toYuv([255, 0, 0]), blue = toYuv([0, 0, 255]);
    for (const [sw, sh] of [[64, 32], [21, 9]]) for (const format of ['I420', 'NV12']) {
      const cw = (sw + 1) >> 1, ch = (sh + 1) >> 1, half = x => x < sw / 2;
      const Y = new Uint8Array(sw * sh), C = new Uint8Array(cw * ch * 2);
      for (let y = 0; y < sh; y++) for (let x = 0; x < sw; x++) Y[y * sw + x] = (half(x) ? red : blue)[0];
      for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) {
        const c = half(x * 2) ? red : blue;
        if (format === 'NV12') { C[(y * cw + x) * 2] = c[1]; C[(y * cw + x) * 2 + 1] = c[2]; } else { C[y * cw + x] = c[1]; C[cw * ch + y * cw + x] = c[2]; }
      }
      const buf = new Uint8Array(Y.length + C.length); buf.set(Y); buf.set(C, Y.length);
      const layout = format === 'NV12' ? [{ offset: 0, stride: sw }, { offset: sw * sh, stride: cw * 2 }]
        : [{ offset: 0, stride: sw }, { offset: sw * sh, stride: cw }, { offset: sw * sh + cw * ch, stride: cw }];
      for (const [w, h] of [[sw, sh], [Math.max(2, sw >> 2), Math.max(2, sh >> 2)]]) {
        const rgba = yuvToRgbaScaled(buf, layout, format, sw, sh, w, h, { matrix: 'bt709' });
        const at = (x, y) => [...rgba.slice((y * w + x) * 4, (y * w + x) * 4 + 3)];
        const near = (a, b) => a.every((v, i) => Math.abs(v - b[i]) <= 3);
        ok(near(at(0, 0), [255, 0, 0]) && near(at(0, h - 1), [255, 0, 0]), `${format} ${sw}×${sh}→${w}×${h} left ${at(0, 0)}`);
        ok(near(at(w - 1, 0), [0, 0, 255]) && near(at(w - 1, h - 1), [0, 0, 255]), `${format} ${sw}×${sh}→${w}×${h} right ${at(w - 1, 0)}`);
        ok(rgba.every((v, i) => i % 4 !== 3 || v === 255), 'opaque');
      }
    }
  });

  test('gif: a full 255-colour palette with nothing near black never maps black to the transparent index', () => {
    const pal = Array.from({ length: 255 }, (_, i) => [40 + (i % 200), 60 + ((i * 7) % 190), 50 + ((i * 13) % 200)]);
    while (pal.length < 256) pal.push([0, 0, 0]); // the padding the encoder adds: index 255 = transparent
    const rgba = new Uint8ClampedArray(16 * 4); for (let i = 0; i < 16; i++) rgba[i * 4 + 3] = 255; // all black
    const idx = quantize(rgba, 4, 4, pal);
    ok(idx.every(v => v !== TRANSPARENT), `black became transparent: ${[...idx]}`);
  });

  test('gif: median cut finds the colours of a 6-colour picture; quantize maps them exactly', () => {
    const cols = [[255, 0, 0], [0, 255, 0], [0, 0, 255], [255, 255, 0], [20, 20, 20], [240, 240, 240]];
    const W = 60, H = 20, rgba = new Uint8ClampedArray(W * H * 4);
    for (let i = 0; i < W * H; i++) { const c = cols[Math.floor((i % W) / 10)]; rgba.set([...c, 255], i * 4); }
    const pal = medianCut(sample(rgba, 1), 255);
    ok(pal.length >= 6 && pal.length <= 255, `palette ${pal.length}`);
    for (const c of cols) ok(pal.some(p => p.every((v, i) => Math.abs(v - c[i]) <= 2)), `missing ${c}`);
    const idx = quantize(rgba, W, H, pal, { scale: 5 });
    for (let i = 0; i < W * H; i++) {
      const want = cols[Math.floor((i % W) / 10)], got = pal[idx[i]];
      if (!got.every((v, j) => Math.abs(v - want[j]) <= 2)) { ok(false, `pixel ${i}`); break; }
    }
    ok(makeLookup(pal)(255, 0, 0) === makeLookup(pal)(254, 1, 1), 'lookup is stable inside a 15-bit cell');
  });
}
