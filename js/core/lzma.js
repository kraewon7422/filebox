// LZMA decoder (pure JS): the raw LZMA1 stream from the LZMA SDK, decoded into a buffer of
// known size. EGG stores each LZMA block as 4 reserved bytes + 5 property bytes + raw stream
// (see unegg's decompress/lzma.rs, MIT, alkegi — THIRD_PARTY_NOTICES.md).
//
//   lzmaDecode(props5, data, outSize)  → Uint8Array(outSize)
//   eggLzma(bytes, outSize)            → Uint8Array(outSize)   (strips EGG's 9-byte header)
// Never writes more than outSize bytes; an end marker before outSize or a bad distance throws.

export class LzmaError extends Error {}

const kNumStates = 12, kMatchMinLen = 2, kEndPosModelIndex = 14, kNumFullDistances = 128;
const kNumAlignBits = 4, kNumLenToPosStates = 4, kNumPosSlotBits = 6;
const PROB_INIT = 1024;

class RangeDecoder {
  constructor(data, pos) {
    this.data = data; this.pos = pos;
    if (data[pos] !== 0) throw new LzmaError('LZMA 데이터가 손상됐어요.');
    this.range = 0xFFFFFFFF; this.code = 0;
    this.pos++;
    for (let i = 0; i < 4; i++) this.code = ((this.code << 8) | this.next()) >>> 0;
    this.over = 0;
  }
  next() {
    if (this.pos < this.data.length) return this.data[this.pos++];
    // A valid stream may be fully consumed by the time the last symbol decodes; a few
    // phantom zero bytes are harmless, many mean truncation.
    if (++this.over > 8) throw new LzmaError('LZMA 데이터가 잘렸어요.');
    return 0;
  }
  normalize() {
    if (this.range < 0x1000000) {
      this.range = (this.range << 8) >>> 0;
      this.code = ((this.code << 8) | this.next()) >>> 0;
    }
  }
  bit(probs, i) {
    const p = probs[i];
    const bound = (this.range >>> 11) * p;
    let b;
    if (this.code < bound) {
      this.range = bound; probs[i] = p + ((2048 - p) >>> 5); b = 0;
    } else {
      this.range -= bound; this.code -= bound; probs[i] = p - (p >>> 5); b = 1;
    }
    this.normalize();
    return b;
  }
  direct(n) {
    let res = 0;
    for (; n > 0; n--) {
      this.range >>>= 1;
      let t = 0;
      if (this.code >= this.range) { this.code -= this.range; t = 1; }
      res = ((res << 1) | t) >>> 0;
      this.normalize();
    }
    return res;
  }
}

const probs = n => new Uint16Array(n).fill(PROB_INIT);
function bitTree(rc, p, base, numBits) {
  let m = 1;
  for (let i = 0; i < numBits; i++) m = (m << 1) | rc.bit(p, base + m);
  return m - (1 << numBits);
}
function bitTreeReverse(rc, p, base, numBits) {
  let m = 1, sym = 0;
  for (let i = 0; i < numBits; i++) {
    const b = rc.bit(p, base + m);
    m = (m << 1) | b;
    sym |= b << i;
  }
  return sym;
}

class LenDecoder {
  constructor() {
    this.choice = probs(2);
    this.low = probs(16 << 3); this.mid = probs(16 << 3); this.high = probs(256);
  }
  decode(rc, posState) {
    if (!rc.bit(this.choice, 0)) return bitTree(rc, this.low, posState << 3, 3);
    if (!rc.bit(this.choice, 1)) return 8 + bitTree(rc, this.mid, posState << 3, 3);
    return 16 + bitTree(rc, this.high, 0, 8);
  }
}

/**
 * Decode a raw LZMA stream.
 * @param {Uint8Array} props 5 bytes: lc/lp/pb byte + dictionary size (unused: we keep all output)
 * @param {Uint8Array} data compressed bytes
 * @param {number} pos where the range coder starts in data
 * @param {number} outSize exact uncompressed size
 */
export function lzmaDecode(props, data, outSize, pos = 0) {
  let d = props[0];
  if (d >= 9 * 5 * 5) throw new LzmaError('LZMA 설정값이 잘못됐어요.');
  const lc = d % 9; d = (d / 9) | 0;
  const lp = d % 5; const pb = (d / 5) | 0;
  // Grow the output as we go: a forged outSize must not make us allocate gigabytes up front.
  let out = new Uint8Array(Math.min(outSize, Math.max(1 << 16, data.length * 8)));
  const grow = need => {
    let cap = out.length * 2;
    while (cap < need) cap *= 2;
    const nb = new Uint8Array(Math.min(outSize, cap));
    nb.set(out);
    out = nb;
  };
  if (outSize === 0) return out;
  const rc = new RangeDecoder(data, pos);

  const literal = probs(0x300 << (lc + lp));
  const isMatch = probs(kNumStates << 4), isRep = probs(kNumStates), isRepG0 = probs(kNumStates);
  const isRepG1 = probs(kNumStates), isRepG2 = probs(kNumStates), isRep0Long = probs(kNumStates << 4);
  const posSlot = probs(kNumLenToPosStates << kNumPosSlotBits);
  const posDecoders = probs(1 + kNumFullDistances - kEndPosModelIndex);
  const align = probs(1 << kNumAlignBits);
  const lenDec = new LenDecoder(), repLenDec = new LenDecoder();
  const pbMask = (1 << pb) - 1, lpMask = (1 << lp) - 1;

  let state = 0, rep0 = 0, rep1 = 0, rep2 = 0, rep3 = 0;
  let n = 0;
  while (n < outSize) {
    if (n + 273 > out.length && out.length < outSize) grow(n + 273); // 273 = longest match
    const posState = n & pbMask;
    if (!rc.bit(isMatch, (state << 4) + posState)) {
      // Literal.
      const prev = n > 0 ? out[n - 1] : 0;
      const base = 0x300 * (((n & lpMask) << lc) + (prev >>> (8 - lc)));
      let sym = 1;
      if (state >= 7) {
        let matchByte = out[n - rep0 - 1];
        do {
          const matchBit = (matchByte >>> 7) & 1;
          matchByte <<= 1;
          const b = rc.bit(literal, base + ((1 + matchBit) << 8) + sym);
          sym = (sym << 1) | b;
          if (matchBit !== b) break;
        } while (sym < 0x100);
      }
      while (sym < 0x100) sym = (sym << 1) | rc.bit(literal, base + sym);
      out[n++] = sym & 0xFF;
      state = state < 4 ? 0 : state < 10 ? state - 3 : state - 6;
      continue;
    }
    let len;
    if (rc.bit(isRep, state)) {
      if (n === 0) throw new LzmaError('LZMA 데이터가 손상됐어요.');
      if (!rc.bit(isRepG0, state)) {
        if (!rc.bit(isRep0Long, (state << 4) + posState)) { // short rep: one byte at rep0
          state = state < 7 ? 9 : 11;
          out[n] = out[n - rep0 - 1]; n++;
          continue;
        }
      } else {
        let dist;
        if (!rc.bit(isRepG1, state)) dist = rep1;
        else {
          if (!rc.bit(isRepG2, state)) dist = rep2;
          else { dist = rep3; rep3 = rep2; }
          rep2 = rep1;
        }
        rep1 = rep0; rep0 = dist;
      }
      len = repLenDec.decode(rc, posState);
      state = state < 7 ? 8 : 11;
    } else {
      rep3 = rep2; rep2 = rep1; rep1 = rep0;
      len = lenDec.decode(rc, posState);
      state = state < 7 ? 7 : 10;
      // Distance.
      const lenState = len < kNumLenToPosStates - 1 ? len : kNumLenToPosStates - 1;
      const slot = bitTree(rc, posSlot, lenState << kNumPosSlotBits, kNumPosSlotBits);
      if (slot < 4) rep0 = slot;
      else {
        const numDirect = (slot >>> 1) - 1;
        let dist = ((2 | (slot & 1)) << numDirect) >>> 0;
        if (slot < kEndPosModelIndex) {
          dist += bitTreeReverse(rc, posDecoders, dist - slot, numDirect);
        } else {
          dist += rc.direct(numDirect - kNumAlignBits) * (1 << kNumAlignBits);
          dist += bitTreeReverse(rc, align, 0, kNumAlignBits);
        }
        rep0 = dist >>> 0;
        if (rep0 === 0xFFFFFFFF) throw new LzmaError('LZMA 끝 표시가 적힌 크기보다 먼저 나왔어요. 파일이 손상됐어요.');
      }
    }
    len += kMatchMinLen;
    if (rep0 >= n) throw new LzmaError('LZMA 데이터가 손상됐어요.');
    if (len > outSize - n) throw new LzmaError('압축을 풀면 적힌 크기보다 커져서 중단했어요(압축 폭탄 의심).');
    let src = n - rep0 - 1;
    if (rep0 + 1 >= len) { out.copyWithin(n, src, src + len); n += len; }
    else for (let i = 0; i < len; i++) out[n++] = out[src++];
  }
  return out;
}

/** EGG LZMA block: 4 reserved bytes, 5 property bytes, then the stream. */
export function eggLzma(bytes, outSize) {
  if (bytes.length < 9) throw new LzmaError('LZMA 블록이 너무 짧아요.');
  return lzmaDecode(bytes.subarray(4, 9), bytes, outSize, 9);
}
