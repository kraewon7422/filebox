// ZIP entries → bytes and files → ZIP bodies, several workers at once (v9.3).
// Unpack: each job is one stretch of the archive holding a few entries. Parse each local header, inflate into a buffer of exactly the declared size (fflate never grows a
// buffer it was given, so a lying header cannot make it allocate more), check the CRC, send the bytes back.
import { inflateSync } from '../../vendor/fflate/fflate.js';
import { crc32 } from '../core/bytes.js';
import { worthDeflating, deflateRaw } from '../core/zip.js';

self.onmessage = ({ data }) => (data.op === 'deflate' ? pack(data) : unpack(data));

// Pack: CRC + (when it is worth it) deflate with the browser's own zlib; a body is null when stored as is.
async function pack({ id, items }) {
  try {
    const outs = [], moved = [];
    for (const { data, store } of items) {
      const crc = crc32(data);
      let body = null;
      if (!store && await worthDeflating(data)) { body = await deflateRaw(data); if (body.length >= data.length) body = null; }
      outs.push({ crc, body });
      if (body) moved.push(body.buffer);
    }
    self.postMessage({ id, outs }, [...new Set(moved)]);
  } catch (e) { self.postMessage({ id, error: String(e?.message || e) }); }
}

function unpack({ id, buf, base, list }) {
  const u = new Uint8Array(buf);
  const u16 = p => u[p] | (u[p + 1] << 8);
  const outs = [], moved = [];
  try {
    for (const [off, csize, usize, method, crc] of list) {
      const p = off - base;
      if (p < 0 || p + 30 > u.length || u[p] !== 0x50 || u[p + 1] !== 0x4b || u[p + 2] !== 3 || u[p + 3] !== 4) { outs.push({ err: 'loc' }); continue; }
      const ds = p + 30 + u16(p + 26) + u16(p + 28);
      if (ds + csize > u.length) { outs.push({ err: 'trunc' }); continue; }
      const c = u.subarray(ds, ds + csize);
      let o;
      if (method === 0) o = c.slice();
      else {
        // one spare byte: a stream that goes on past the declared size fills it and is refused (fflate would
        // otherwise stop quietly at the buffer's end and the cut-off file could pass a matching CRC)
        try { o = inflateSync(c, { out: new Uint8Array(usize + 1) }); } catch { outs.push({ err: 'corrupt' }); continue; }
        if (o.length !== usize) { outs.push({ err: 'corrupt' }); continue; }
      }
      if (crc32(o) !== crc) { outs.push({ err: 'crc' }); continue; }
      if (o.byteOffset !== 0 || o.buffer.byteLength > o.byteLength + 1) o = o.slice(); // own buffer (the spare byte may stay)
      outs.push({ data: o }); moved.push(o.buffer);
    }
    self.postMessage({ id, outs }, moved);
  } catch (e) {
    self.postMessage({ id, error: String(e?.message || e) });
  }
};
