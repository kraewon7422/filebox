// AZO decompressor (ALZip's own LZ77 + adaptive arithmetic coding, optional x86 filter).
// Port of libazo (MIT, alkegi) — see THIRD_PARTY_NOTICES.md.
//
//   azoDecompress(bytes, maxOutput) → Uint8Array
// `bytes` is the whole (already decrypted) AZO stream: 0x31, flags, then blocks of
// [blockSize BE, compressSize BE, blockSize^compressSize BE, data], ending with a zero block.

export class AzoError extends Error {}

const MAX_BLOCK_SIZE = 256 * 1024 * 1024;
const MSB = 0x80000000, SMSB = 0x40000000;
const MAX_EOF_OVERREAD_BITS = 64;

/* ── range decoder: 32-bit arithmetic coder reading bits MSB-first ── */
class RangeDecoder {
  constructor(data) {
    this.data = data; this.pos = 0; this.bitPos = 0; this.cur = 0; this.atEof = false; this.overread = 0;
    this.low = 0; this.up = 0xFFFFFFFF; this.tag = 0;
    for (let i = 0; i < 32; i++) this.tag = ((this.tag << 1) | this.readBit()) >>> 0;
  }
  readBit() {
    if (this.bitPos === 0) {
      if (this.pos < this.data.length) this.cur = this.data[this.pos++];
      else { this.cur = 0; this.atEof = true; }
      this.bitPos = 8;
    }
    if (this.atEof) this.overread++;
    this.bitPos--;
    return (this.cur >>> this.bitPos) & 1;
  }
  get eofExceeded() { return this.overread > MAX_EOF_OVERREAD_BITS; }
  get fullyConsumed() { return this.pos === this.data.length; }
  decodeUniform(totalBit) {
    const oldUp = this.up;
    const range = this.up - this.low + 1;
    const t = Math.max(1, Math.floor(range / 2 ** totalBit));
    const maxVal = 2 ** totalBit - 1;
    const raw = Math.floor(Math.max(0, this.tag - this.low) / t);
    const value = Math.min(raw, maxVal);
    this.up = raw > maxVal ? oldUp : Math.min(this.low + t * (value + 1) - 1, oldUp);
    this.low = Math.min(this.low + t * value, this.tag);
    this.rescale();
    return value;
  }
  decodeBoolean(cum, totalBit) {
    const oldUp = this.up;
    const t = Math.max(1, Math.floor((this.up - this.low + 1) / 2 ** totalBit));
    const v = Math.floor(Math.max(0, this.tag - this.low) / t);
    if (v >= cum) {
      this.low = Math.min(this.low + t * cum, this.tag);
      this.rescale();
      return 1;
    }
    this.up = Math.min(this.low + t * cum - 1, oldUp);
    this.rescale();
    return 0;
  }
  rescale() {
    // Phase 1: shared top bit → shift it out.
    while ((this.low & MSB) === (this.up & MSB)) {
      this.tag = ((this.tag << 1) | this.readBit()) >>> 0;
      this.low = (this.low << 1) >>> 0;
      this.up = ((this.up << 1) | 1) >>> 0;
      if (this.overread > MAX_EOF_OVERREAD_BITS * 4) return; // runaway on a crafted stream; caller reports EOF
    }
    // Phase 2: underflow (low = 01…, up = 10…).
    while ((this.low & SMSB) !== 0 && (this.up & SMSB) === 0) {
      this.tag = ((((this.tag << 1) | this.readBit()) ^ MSB) >>> 0);
      this.low = ((this.low << 1) & 0x7FFFFFFF) >>> 0;
      this.up = ((this.up << 1) | 1 | MSB) >>> 0;
      if (this.overread > MAX_EOF_OVERREAD_BITS * 4) return;
    }
  }
}

/* ── adaptive models ── */
class BoolState {
  constructor(nBits) { this.state = 0; this.mask = (1 << nBits) - 1; this.prob = new Uint32Array(1 << nBits).fill(2048); }
  decode(rc) {
    const p = this.prob[this.state];
    const bit = rc.decodeBoolean(p, 12);
    this.prob[this.state] = bit === 0 ? p + ((4096 - p) >>> 6) : p - (p >>> 6);
    this.state = ((this.state << 1) | bit) & this.mask;
    return bit;
  }
}

const ceilLog2 = n => n <= 1 ? 0 : 32 - Math.clz32(n - 1);

class EntropyBitProb {
  constructor(n) { this.bitN = ceilLog2(n); this.prob = new Uint32Array(1 << this.bitN).fill(512); }
  upd(i, bit) { const p = this.prob[i]; this.prob[i] = bit === 0 ? p + ((1024 - p) >>> 4) : p - (p >>> 4); }
  decode(rc) {
    let value = 0, pre = 1;
    for (let i = this.bitN - 1; i >= 0; i--) {
      const bit = rc.decodeBoolean(this.prob[pre], 10);
      this.upd(pre, bit);
      if (bit) value |= 1 << i;
      pre = (pre << 1) | bit;
    }
    return value;
  }
  update(value) {
    let pre = 1;
    for (let i = this.bitN - 1; i >= 0; i--) {
      const v = (value >>> i) & 1;
      this.upd(pre, v);
      pre = (pre << 1) | v;
    }
  }
  static compare(m1, m2, value) {
    let p1 = 1, p2 = 1, pre = 1;
    const overflow = (1023 << 22) >>> 0;
    for (let i = m1.bitN - 1; i >= 0; i--) {
      const a = m1.prob[pre], b = m2.prob[pre];
      const v = (value >>> i) & 1;
      if (((p1 | p2) & overflow) !== 0) { p1 >>>= 10; p2 >>>= 10; }
      if (v) { p1 = Math.imul(p1, 1024 - a) >>> 0; p2 = Math.imul(p2, 1024 - b) >>> 0; }
      else { p1 = Math.imul(p1, a) >>> 0; p2 = Math.imul(p2, b) >>> 0; }
      pre = (pre << 1) | v;
    }
    return p1 > p2 ? 1 : p1 < p2 ? -1 : 0;
  }
}

class PredictProb {
  constructor(key, n, shift) {
    this.shift = shift;
    this.p1 = Array.from({ length: key }, () => new EntropyBitProb(n));
    this.p2 = Array.from({ length: key >> shift }, () => new EntropyBitProb(n));
    this.lucky = new Int32Array(key);
  }
  decode(rc, ctx) {
    const coarse = ctx >> this.shift;
    let v;
    if (this.lucky[ctx] >= 0) { v = this.p1[ctx].decode(rc); this.p2[coarse].update(v); }
    else { v = this.p2[coarse].decode(rc); this.p1[ctx].update(v); }
    const r = EntropyBitProb.compare(this.p1[ctx], this.p2[coarse], v);
    if (r > 0) this.lucky[ctx]++;
    if (r < 0) this.lucky[ctx]--;
    return v;
  }
}

/* ── code tables ── */
const CODE_SIZE = 128;
function codeTable(min, sgap, gap) {
  const base = new Uint32Array(CODE_SIZE), extra = new Uint32Array(CODE_SIZE);
  base[0] = min;
  for (let i = 1; i < CODE_SIZE; i++) {
    extra[i] = i < sgap ? 0 : ((i - sgap) / gap) | 0;
    base[i] = base[i - 1] + 2 ** extra[i - 1];
  }
  return { base, extra };
}
const LEN_TABLE = codeTable(2, 32, 8);
const DIST_TABLE = codeTable(1, 16, 4);
function codeFor(t, value) { // last index whose base ≤ value
  let lo = 0, hi = CODE_SIZE;
  while (lo < hi) { const m = (lo + hi) >> 1; if (t.base[m] <= value) lo = m + 1; else hi = m; }
  return Math.max(0, lo - 1);
}

/* ── MRU lists ── */
function push(list, v) { for (let i = list.length - 1; i > 0; i--) list[i] = list[i - 1]; list[0] = v; }
function promote(list, idx) { const v = list[idx]; for (let i = idx; i > 0; i--) list[i] = list[i - 1]; list[0] = v; return v; }

class MatchCode {
  constructor() {
    this.reuseFlag = new BoolState(8); this.distRecentFlag = new BoolState(8); this.matchRecentFlag = new BoolState(8);
    this.distRecentSel = new EntropyBitProb(2); this.distCode = new EntropyBitProb(CODE_SIZE);
    this.matchRecentSel = new EntropyBitProb(2); this.matchId = new EntropyBitProb(128);
    this.lengthModel = new PredictProb(CODE_SIZE, CODE_SIZE, 4);
    this.recentDists = [1, 2];
    this.recentMatches = [0, 1];
    this.matchLengths = Array.from({ length: 128 }, (_, i) => 2 + i);
    this.matchStarts = new Array(128).fill(0);
  }
  decode(rc, pos) {
    if (this.reuseFlag.decode(rc) === 1) {
      let id;
      if (this.matchRecentFlag.decode(rc)) id = promote(this.recentMatches, this.matchRecentSel.decode(rc));
      else { id = this.matchId.decode(rc); push(this.recentMatches, id); }
      const length = promote(this.matchLengths, id);
      const start = promote(this.matchStarts, id);
      return [(pos - start) >>> 0, length];
    }
    let dist;
    if (this.distRecentFlag.decode(rc)) dist = promote(this.recentDists, this.distRecentSel.decode(rc));
    else {
      const code = this.distCode.decode(rc);
      dist = DIST_TABLE.base[code];
      if (DIST_TABLE.extra[code] > 0) dist += rc.decodeUniform(DIST_TABLE.extra[code]);
      push(this.recentDists, dist);
    }
    const lcode = this.lengthModel.decode(rc, codeFor(DIST_TABLE, dist));
    let length = LEN_TABLE.base[lcode];
    if (LEN_TABLE.extra[lcode] > 0) length += rc.decodeUniform(LEN_TABLE.extra[lcode]);
    push(this.matchLengths, length);
    push(this.matchStarts, pos);
    return [dist, length];
  }
}

function decompressBlock(data, blockSize) {
  const rc = new RangeDecoder(data);
  // Grow as symbols decode so a forged blockSize fails cheaply instead of allocating it all.
  let buf = new Uint8Array(Math.min(blockSize, Math.max(4096, data.length * 16)));
  const grow = need => {
    let cap = buf.length * 2;
    while (cap < need) cap *= 2;
    const nb = new Uint8Array(Math.min(blockSize, cap));
    nb.set(buf);
    buf = nb;
  };
  const alpha = new PredictProb(256, 256, 5);
  const matchFlag = new BoolState(8);
  const mc = new MatchCode();
  buf[0] = alpha.decode(rc, 0);
  let n = 1;
  while (n < blockSize) {
    if (rc.eofExceeded) throw new AzoError('AZO 블록이 중간에 끝났어요.');
    if (n === buf.length) grow(n + 1);
    if (matchFlag.decode(rc) === 0) {
      buf[n] = alpha.decode(rc, buf[n - 1]); n++;
    } else {
      const [dist, len] = mc.decode(rc, n);
      if (dist === 0 || dist > n) throw new AzoError('AZO 데이터가 손상됐어요(잘못된 거리).');
      if (len === 0 || len > blockSize - n) throw new AzoError('AZO 데이터가 손상됐어요(잘못된 길이).');
      if (n + len > buf.length) grow(n + len);
      let src = n - dist;
      if (dist >= len) { buf.copyWithin(n, src, src + len); n += len; }
      else for (let j = 0; j < len; j++) buf[n++] = buf[src++];
    }
  }
  if (rc.eofExceeded) throw new AzoError('AZO 블록이 중간에 끝났어요.');
  if (!rc.fullyConsumed) throw new AzoError('AZO 블록 뒤에 남는 데이터가 있어요.');
  return buf.length === blockSize ? buf : buf.slice(0, blockSize);
}

/** x86 CALL/JMP filter: E8/E9 absolute targets back to relative (per block, like libazo). */
export function x86Filter(buf) {
  const size = buf.length;
  if (size < 5) return;
  let i = 0;
  while (i < size - 4) {
    if (buf[i] === 0xE8 || buf[i] === 0xE9) {
      if (buf[i + 4] === 0x00 || buf[i + 4] === 0xFF) {
        let addr = (buf[i + 1] | (buf[i + 2] << 8) | (buf[i + 3] << 16) | (buf[i + 4] << 24)) >>> 0;
        addr = (addr - i) >>> 0;
        addr = (addr >>> 24) & 1 ? (addr | 0xFF000000) >>> 0 : addr & 0x00FFFFFF;
        buf[i + 1] = addr & 0xFF; buf[i + 2] = (addr >>> 8) & 0xFF; buf[i + 3] = (addr >>> 16) & 0xFF; buf[i + 4] = addr >>> 24;
      }
      i += 5;
    } else i++;
  }
}

const be32 = (b, o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;

/** Decompress a whole AZO stream. maxOutput bounds the total output (Infinity = no bound). */
export function azoDecompress(bytes, maxOutput = Infinity) {
  if (bytes.length < 2) throw new AzoError('AZO 데이터가 너무 짧아요.');
  if (bytes[0] !== 0x31) throw new AzoError(`지원하지 않는 AZO 버전이에요(${bytes[0]}).`);
  const x86 = (bytes[1] & 1) !== 0;
  let p = 2, total = 0;
  const parts = [];
  for (;;) {
    if (bytes.length - p < 12) throw new AzoError('AZO 블록 머리가 잘렸어요.');
    const blockSize = be32(bytes, p), compressSize = be32(bytes, p + 4), check = be32(bytes, p + 8);
    p += 12;
    if (((blockSize ^ compressSize) >>> 0) !== check) throw new AzoError('AZO 블록 검사값이 맞지 않아요.');
    if (blockSize === 0 && compressSize === 0) break;
    if (blockSize === 0 || compressSize === 0) throw new AzoError('AZO 블록이 손상됐어요.');
    if (blockSize > MAX_BLOCK_SIZE) throw new AzoError('AZO 블록이 너무 커요.');
    total += blockSize;
    if (total > maxOutput) throw new AzoError('압축을 풀면 적힌 크기보다 커져서 중단했어요(압축 폭탄 의심).');
    if (compressSize > bytes.length - p) throw new AzoError('AZO 데이터가 잘렸어요.');
    const data = bytes.subarray(p, p + compressSize);
    p += compressSize;
    const out = compressSize === blockSize ? data.slice() : decompressBlock(data, blockSize);
    if (x86) x86Filter(out);
    parts.push(out);
  }
  if (parts.length === 1) return parts[0];
  const res = new Uint8Array(total);
  let o = 0;
  for (const part of parts) { res.set(part, o); o += part.length; }
  return res;
}
