// bzip2 decoder (pure JS, no dependencies): standard .bz2 streams (used inside EGG) and
// ALZip's own "DLZ" framing (used inside ALZ). Written from the bzip2 format description;
// the ALZ framing follows unalz (MIT, alkegi) — see THIRD_PARTY_NOTICES.md.
//
//   bunzip2(bytes, limit)      → Uint8Array   standard stream(s) "BZh1".."BZh9"
//   unalzBzip2(bytes, limit)   → Uint8Array   ALZ: "DLZ\x01" + block … "DLZ\x02", no CRCs
// `limit` = most bytes we will ever produce (declared size). Going past it throws.

export class Bzip2Error extends Error {}

const BLOCK_MAGIC_HI = 0x314159, BLOCK_MAGIC_LO = 0x265359;
const EOS_MAGIC_HI = 0x177245, EOS_MAGIC_LO = 0x385090;
const DLZ_BLOCK = 0x444C5A01, DLZ_EOS = 0x444C5A02;
const MAX_GROUPS = 6, MAX_ALPHA = 258, MAX_CODE_LEN = 20, MAX_SELECTORS = 18002;

/** MSB-first bit reader over a byte array. Reading past the end throws. */
class BitReader {
  constructor(data, bit = 0) {
    this.data = data;
    this.pos = bit >>> 3;
    this.buf = 0; this.cnt = 0;
    const skip = bit & 7;
    if (skip) this.bits(skip);
  }
  /** Current position in bits from the start of data. */
  get bitPos() { return this.pos * 8 - this.cnt; }
  bits(n) { // n ≤ 24
    while (this.cnt < n) {
      if (this.pos >= this.data.length) throw new Bzip2Error('bzip2 데이터가 잘렸어요.');
      this.buf = ((this.buf << 8) | this.data[this.pos++]) >>> 0;
      this.cnt += 8;
    }
    this.cnt -= n;
    const v = (this.buf >>> this.cnt) & ((1 << n) - 1);
    this.buf &= (1 << this.cnt) - 1;
    return v;
  }
  bit() { return this.bits(1); }
}

/* bzip2's CRC is CRC-32/BZIP2: polynomial 0x04C11DB7, MSB-first. */
const BZ_CRC = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i << 24;
    for (let k = 0; k < 8; k++) c = c & 0x80000000 ? (c << 1) ^ 0x04C11DB7 : c << 1;
    t[i] = c >>> 0;
  }
  return t;
})();
function bzCrc(data, start, end) {
  let c = 0xFFFFFFFF;
  for (let i = start; i < end; i++) c = ((c << 8) ^ BZ_CRC[((c >>> 24) ^ data[i]) & 0xFF]) >>> 0;
  return ~c >>> 0;
}

/** Growable output with a hard ceiling. */
class Out {
  constructor(limit, hint) {
    this.limit = limit;
    this.buf = new Uint8Array(Math.max(1024, Math.min(limit, hint)));
    this.len = 0;
  }
  reserve(n) {
    const need = this.len + n;
    if (need > this.limit) throw new Bzip2Error('압축을 풀면 적힌 크기보다 커져서 중단했어요(압축 폭탄 의심).');
    if (need <= this.buf.length) return;
    let cap = this.buf.length;
    while (cap < need) cap *= 2;
    const nb = new Uint8Array(Math.min(cap, Math.max(need, this.limit)));
    nb.set(this.buf.subarray(0, this.len));
    this.buf = nb;
  }
  result() { return this.buf.subarray(0, this.len); }
}

/**
 * Decode one block body (starting at origPtr, i.e. after magic/CRC/randomised bit).
 * Appends the block's bytes to `out` and returns the number of bytes written.
 */
function decodeBlock(br, blockMax, out) {
  const origPtr = br.bits(24);

  // Symbol map: which byte values occur in this block.
  const used16 = br.bits(16);
  const seqToUnseq = new Uint8Array(256);
  let nInUse = 0;
  for (let i = 0; i < 16; i++) {
    if (used16 & (0x8000 >>> i)) {
      const bits = br.bits(16);
      for (let j = 0; j < 16; j++) if (bits & (0x8000 >>> j)) seqToUnseq[nInUse++] = i * 16 + j;
    }
  }
  if (nInUse === 0) throw new Bzip2Error('bzip2 블록이 손상됐어요.');
  const alphaSize = nInUse + 2;

  const nGroups = br.bits(3);
  if (nGroups < 2 || nGroups > MAX_GROUPS) throw new Bzip2Error('bzip2 블록이 손상됐어요.');
  const nSelectors = br.bits(15);
  if (nSelectors < 1) throw new Bzip2Error('bzip2 블록이 손상됐어요.');
  // Selectors are MTF-coded in unary. Extra selectors beyond the format max are read and ignored (as bzip2 1.0.8 does).
  const mtfGroups = [0, 1, 2, 3, 4, 5].slice(0, nGroups);
  const selectors = new Uint8Array(Math.min(nSelectors, MAX_SELECTORS));
  for (let i = 0; i < nSelectors; i++) {
    let j = 0;
    while (br.bit()) { j++; if (j >= nGroups) throw new Bzip2Error('bzip2 블록이 손상됐어요.'); }
    const v = mtfGroups[j];
    for (; j > 0; j--) mtfGroups[j] = mtfGroups[j - 1];
    mtfGroups[0] = v;
    if (i < MAX_SELECTORS) selectors[i] = v;
  }

  // Huffman code lengths (delta coded), then canonical decode tables.
  const limit = [], base = [], perm = [], minLens = [];
  for (let g = 0; g < nGroups; g++) {
    const len = new Uint8Array(alphaSize);
    let cur = br.bits(5);
    for (let s = 0; s < alphaSize; s++) {
      for (;;) {
        if (cur < 1 || cur > MAX_CODE_LEN) throw new Bzip2Error('bzip2 블록이 손상됐어요.');
        if (!br.bit()) break;
        cur += br.bit() ? -1 : 1;
      }
      len[s] = cur;
    }
    let minLen = 32, maxLen = 0;
    for (let s = 0; s < alphaSize; s++) { if (len[s] > maxLen) maxLen = len[s]; if (len[s] < minLen) minLen = len[s]; }
    const p = new Int32Array(MAX_ALPHA);
    let pp = 0;
    for (let l = minLen; l <= maxLen; l++) for (let s = 0; s < alphaSize; s++) if (len[s] === l) p[pp++] = s;
    const b = new Int32Array(MAX_CODE_LEN + 2), lim = new Int32Array(MAX_CODE_LEN + 2);
    for (let s = 0; s < alphaSize; s++) b[len[s] + 1]++;
    for (let i = 1; i < b.length; i++) b[i] += b[i - 1];
    let vec = 0;
    for (let l = minLen; l <= maxLen; l++) {
      vec += b[l + 1] - b[l];
      lim[l] = vec - 1;
      vec <<= 1;
    }
    for (let l = minLen + 1; l <= maxLen; l++) b[l] = ((lim[l - 1] + 1) << 1) - b[l];
    for (let l = maxLen + 1; l < lim.length; l++) lim[l] = -1; // over-long code → error below
    limit.push(lim); base.push(b); perm.push(p); minLens.push(minLen);
  }

  // MTF + RLE2 decoding into tt (low 8 bits = byte), counting byte frequencies.
  const EOB = nInUse + 1;
  const tt = new Uint32Array(blockMax);
  const unzftab = new Int32Array(256);
  const mtf = new Uint8Array(256);
  for (let i = 0; i < 256; i++) mtf[i] = i;
  let nblock = 0, groupNo = -1, groupPos = 0;
  let gLim, gBase, gPerm, gMin;
  let runLen = 0, runWeight = 1;
  const flushRun = () => {
    if (!runLen) return;
    const uc = seqToUnseq[mtf[0]];
    if (nblock + runLen > blockMax) throw new Bzip2Error('bzip2 블록이 손상됐어요.');
    unzftab[uc] += runLen;
    tt.fill(uc, nblock, nblock + runLen);
    nblock += runLen;
    runLen = 0; runWeight = 1;
  };
  for (;;) {
    if (groupPos === 0) {
      groupNo++;
      if (groupNo >= selectors.length) throw new Bzip2Error('bzip2 블록이 손상됐어요.');
      groupPos = 50;
      const s = selectors[groupNo];
      gLim = limit[s]; gBase = base[s]; gPerm = perm[s]; gMin = minLens[s];
    }
    groupPos--;
    let zn = gMin;
    let zvec = br.bits(zn);
    while (zvec > gLim[zn]) {
      zn++;
      if (zn > MAX_CODE_LEN) throw new Bzip2Error('bzip2 블록이 손상됐어요.');
      zvec = (zvec << 1) | br.bit();
    }
    const idx = zvec - gBase[zn];
    if (idx < 0 || idx >= alphaSize) throw new Bzip2Error('bzip2 블록이 손상됐어요.');
    const sym = gPerm[idx];
    if (sym <= 1) { // RUNA / RUNB
      runLen += (sym + 1) * runWeight;
      runWeight <<= 1;
      if (runLen > blockMax) throw new Bzip2Error('bzip2 블록이 손상됐어요.');
      continue;
    }
    flushRun();
    if (sym === EOB) break;
    // MTF move of position sym-1 to the front.
    const k = sym - 1;
    if (k >= nInUse) throw new Bzip2Error('bzip2 블록이 손상됐어요.');
    const v = mtf[k];
    mtf.copyWithin(1, 0, k);
    mtf[0] = v;
    const uc = seqToUnseq[v];
    if (nblock >= blockMax) throw new Bzip2Error('bzip2 블록이 손상됐어요.');
    unzftab[uc]++;
    tt[nblock++] = uc;
  }
  if (origPtr >= nblock && nblock > 0 || (nblock === 0 && origPtr !== 0)) throw new Bzip2Error('bzip2 블록이 손상됐어요.');

  // Inverse BWT.
  const cftab = new Int32Array(257);
  for (let i = 0; i < 256; i++) cftab[i + 1] = cftab[i] + unzftab[i];
  for (let i = 0; i < nblock; i++) {
    const uc = tt[i] & 0xFF;
    tt[cftab[uc]++] |= i << 8;
  }

  // Walk the BWT chain and undo the initial RLE (4 equal bytes + count byte).
  const start = out.len;
  if (nblock === 0) return 0;
  let tPos = tt[origPtr] >>> 8;
  let last = -1, run = 0;
  for (let n = 0; n < nblock; n++) {
    const e = tt[tPos];
    const ch = e & 0xFF;
    tPos = e >>> 8;
    if (run === 4) {
      if (ch) { out.reserve(ch); out.buf.fill(last, out.len, out.len + ch); out.len += ch; }
      run = 0; last = -1;
      continue;
    }
    if (ch === last) run++; else { run = 1; last = ch; }
    out.reserve(1);
    out.buf[out.len++] = ch;
  }
  return out.len - start;
}

/** Standard bzip2 (one or more concatenated streams). */
export function bunzip2(data, limit = Infinity) {
  const out = new Out(limit, data.length * 6);
  const br = new BitReader(data);
  let streams = 0;
  for (;;) {
    // Stream header "BZh1".."BZh9" (byte aligned).
    const pos = Math.ceil(br.bitPos / 8);
    if (streams > 0 && pos + 4 > data.length) break; // trailing padding after the last stream
    if (data[pos] !== 0x42 || data[pos + 1] !== 0x5A || data[pos + 2] !== 0x68) {
      if (streams > 0) break;
      throw new Bzip2Error('bzip2 형식이 아니에요.');
    }
    const level = data[pos + 3] - 0x30;
    if (level < 1 || level > 9) throw new Bzip2Error('bzip2 형식이 아니에요.');
    const r = new BitReader(data, (pos + 4) * 8);
    let combined = 0;
    for (;;) {
      const hi = r.bits(24), lo = r.bits(24);
      if (hi === BLOCK_MAGIC_HI && lo === BLOCK_MAGIC_LO) {
        const crc = (r.bits(16) * 0x10000 + r.bits(16)) >>> 0;
        if (r.bit()) throw new Bzip2Error('오래된 bzip2 "randomised" 블록은 지원하지 않아요.');
        const s = out.len;
        decodeBlock(r, level * 100000, out);
        if (bzCrc(out.buf, s, out.len) !== crc) throw new Bzip2Error('bzip2 검사값(CRC)이 맞지 않아요.');
        combined = (((combined << 1) | (combined >>> 31)) ^ crc) >>> 0;
      } else if (hi === EOS_MAGIC_HI && lo === EOS_MAGIC_LO) {
        const crc = (r.bits(16) * 0x10000 + r.bits(16)) >>> 0;
        if (crc !== combined) throw new Bzip2Error('bzip2 검사값(CRC)이 맞지 않아요.');
        break;
      } else throw new Bzip2Error('bzip2 블록이 손상됐어요.');
    }
    streams++;
    br.pos = Math.ceil(r.bitPos / 8); br.buf = 0; br.cnt = 0;
  }
  return out.result();
}

function peek32(data, bit) {
  if (bit + 32 > data.length * 8) return -1;
  const r = new BitReader(data, bit);
  return (r.bits(16) * 0x10000 + r.bits(16)) >>> 0;
}

/**
 * ALZip's bzip2 variant: no "BZh" header, block size fixed at 9, blocks start with "DLZ\x01"
 * instead of the pi magic, no block CRC or randomised bit, stream ends with "DLZ\x02".
 * Our block decoder knows exactly where each block ends, so markers are read, not searched.
 */
export function unalzBzip2(data, limit = Infinity) {
  const out = new Out(limit, data.length * 6);
  let bit = 0;
  for (let blocks = 0; ; blocks++) {
    const marker = peek32(data, bit);
    if (marker === DLZ_EOS) break;
    if (marker !== DLZ_BLOCK) throw new Bzip2Error(marker < 0 ? 'bzip2 데이터가 잘렸어요.' : 'bzip2 블록이 손상됐어요.');
    const r = new BitReader(data, bit + 32);
    decodeBlock(r, 900000, out);
    bit = r.bitPos;
    // The next marker normally follows bit-exactly; tolerate byte-alignment padding.
    if (peek32(data, bit) !== DLZ_BLOCK && peek32(data, bit) !== DLZ_EOS) {
      const aligned = Math.ceil(bit / 8) * 8;
      const m = peek32(data, aligned);
      if (m === DLZ_BLOCK || m === DLZ_EOS) bit = aligned;
    }
  }
  return out.result();
}
