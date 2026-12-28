// Split-archive plumbing shared by the EGG and ALZ readers: several Blob slices seen as one
// continuous byte stream, plus a small buffered cursor for walking headers without loading
// the whole archive.

export class EOFError extends Error {}

/** segs: [{blob, start, size}] in order → one logical stream. */
export class Joined {
  constructor(segs) {
    let at = 0;
    this.segs = segs.map(s => { const o = { ...s, at }; at += s.size; return o; });
    this.size = at;
  }
  /** Up to len bytes at logical offset off (shorter only at the end of the stream). */
  async read(off, len) {
    len = Math.max(0, Math.min(len, this.size - off));
    const out = new Uint8Array(len);
    let done = 0;
    for (const s of this.segs) {
      if (done >= len) break;
      const p = off + done;
      if (p >= s.at + s.size || p < s.at) continue;
      const n = Math.min(len - done, s.at + s.size - p);
      const b = new Uint8Array(await s.blob.slice(s.start + (p - s.at), s.start + (p - s.at) + n).arrayBuffer());
      out.set(b, done);
      done += b.length;
      if (b.length < n) break;
    }
    return done === len ? out : out.subarray(0, done);
  }
}

const CHUNK = 64 * 1024;

/** Sequential little-endian reader over a Joined stream with a read-ahead window. */
export class Cursor {
  constructor(src, pos = 0) { this.src = src; this.pos = pos; this.bufAt = 0; this.buf = new Uint8Array(0); }
  async need(n) {
    if (this.pos >= this.bufAt && this.pos + n <= this.bufAt + this.buf.length) return;
    this.buf = await this.src.read(this.pos, Math.max(n, CHUNK));
    this.bufAt = this.pos;
    if (this.buf.length < n) throw new EOFError('unexpected end');
  }
  async bytes(n) {
    if (n > CHUNK) { // big reads bypass the window
      const b = await this.src.read(this.pos, n);
      if (b.length < n) throw new EOFError('unexpected end');
      this.pos += n;
      return b;
    }
    await this.need(n);
    const o = this.pos - this.bufAt;
    this.pos += n;
    return this.buf.slice(o, o + n);
  }
  async u8() { await this.need(1); return this.buf[this.pos++ - this.bufAt]; }
  async u16() { const b = await this.bytes(2); return b[0] | (b[1] << 8); }
  async u32() { const b = await this.bytes(4); return (b[0] | (b[1] << 8) | (b[2] << 16) | (b[3] << 24)) >>> 0; }
  async u64() { const lo = await this.u32(); const hi = await this.u32(); return hi * 0x100000000 + lo; }
  /** u32 at an absolute position, without moving; null past the end. */
  async peekU32(at) {
    const o = at - this.bufAt;
    if (o >= 0 && o + 4 <= this.buf.length) return (this.buf[o] | (this.buf[o + 1] << 8) | (this.buf[o + 2] << 16) | (this.buf[o + 3] << 24)) >>> 0;
    const b = await this.src.read(at, 4);
    return b.length < 4 ? null : (b[0] | (b[1] << 8) | (b[2] << 16) | (b[3] << 24)) >>> 0;
  }
  skip(n) { this.pos += n; }
}
