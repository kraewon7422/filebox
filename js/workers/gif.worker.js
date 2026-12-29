// v12: GIF frames in parallel. Each job: palette indices of this frame (and of the previous one, recomputed
// here: the same input gives the same indices, cheaper than passing them between workers), the changed
// rectangle, LZW. Returns the frame's bytes.
import { makeLookup, quantize, diffFrame, frameBytes, yuvToRgbaScaled } from '../core/gif.js';

let palKey = '', lookup = null;
self.onmessage = ({ data }) => {
  const { id, palette, w, h, cur, prev, delay } = data;
  if (data.op === 'scale') { // a raw decoded frame → the small RGBA picture
    try {
      const rgba = yuvToRgbaScaled(data.buf, data.layout, data.format, data.sw, data.sh, w, h, data.color);
      self.postMessage({ id, ok: true, rgba }, [rgba.buffer]);
    } catch (e) { self.postMessage({ id, ok: false, error: String(e?.message || e) }); }
    return;
  }
  try {
    const key = palette.join(',');
    if (key !== palKey) { palKey = key; lookup = makeLookup(palette); }
    const a = quantize(cur, w, h, palette, { lookup });
    const b = prev ? quantize(prev, w, h, palette, { lookup }) : null;
    const bytes = frameBytes(diffFrame(a, b, w, h), delay);
    self.postMessage({ id, ok: true, bytes }, [bytes.buffer]);
  } catch (e) {
    self.postMessage({ id, ok: false, error: String(e?.message || e) });
  }
};
