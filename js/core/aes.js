// AES-128/256 encryption (block only) + the WinZip AE-2 style CTR mode EGG uses:
// 16-byte counter starting at 1, incremented LITTLE-endian. WebCrypto's AES-CTR only increments
// big-endian, so it cannot produce this keystream; the block cipher is done here in JS instead.
// Key derivation (PBKDF2-HMAC-SHA1) and the HMAC check still use WebCrypto (see egg.js).

const SBOX = new Uint8Array(256);
const T0 = new Uint32Array(256), T1 = new Uint32Array(256), T2 = new Uint32Array(256), T3 = new Uint32Array(256);
(() => {
  // GF(2^8) log/exp tables, then the S-box as inverse + affine map.
  const exp = new Uint8Array(512), log = new Uint8Array(256);
  let x = 1;
  for (let i = 0; i < 255; i++) { exp[i] = x; log[x] = i; x ^= (x << 1) ^ (x & 0x80 ? 0x11B : 0); x &= 0xFF; }
  for (let i = 255; i < 512; i++) exp[i] = exp[i - 255];
  for (let i = 0; i < 256; i++) {
    let inv = i ? exp[255 - log[i]] : 0;
    let s = inv;
    for (let k = 0; k < 4; k++) { inv = ((inv << 1) | (inv >>> 7)) & 0xFF; s ^= inv; }
    SBOX[i] = s ^ 0x63;
  }
  for (let i = 0; i < 256; i++) {
    const s = SBOX[i], s2 = ((s << 1) ^ (s & 0x80 ? 0x11B : 0)) & 0xFF, s3 = s2 ^ s;
    const w = ((s2 << 24) | (s << 16) | (s << 8) | s3) >>> 0;
    T0[i] = w; T1[i] = ((w >>> 8) | (w << 24)) >>> 0; T2[i] = ((w >>> 16) | (w << 16)) >>> 0; T3[i] = ((w >>> 24) | (w << 8)) >>> 0;
  }
})();

/** Expanded encryption key (Uint32Array of 4·(rounds+1) big-endian words). */
export function aesExpandKey(key) {
  const nk = key.length / 4;
  if (nk !== 4 && nk !== 6 && nk !== 8) throw new Error('AES 키 길이가 잘못됐어요.');
  const rounds = nk + 6;
  const w = new Uint32Array(4 * (rounds + 1));
  for (let i = 0; i < nk; i++) w[i] = ((key[4 * i] << 24) | (key[4 * i + 1] << 16) | (key[4 * i + 2] << 8) | key[4 * i + 3]) >>> 0;
  let rcon = 1;
  const sub = t => ((SBOX[t >>> 24] << 24) | (SBOX[(t >>> 16) & 0xFF] << 16) | (SBOX[(t >>> 8) & 0xFF] << 8) | SBOX[t & 0xFF]) >>> 0;
  for (let i = nk; i < w.length; i++) {
    let t = w[i - 1];
    if (i % nk === 0) {
      t = (sub(((t << 8) | (t >>> 24)) >>> 0) ^ (rcon << 24)) >>> 0;
      rcon = ((rcon << 1) ^ (rcon & 0x80 ? 0x11B : 0)) & 0xFF;
    } else if (nk > 6 && i % nk === 4) t = sub(t);
    w[i] = (w[i - nk] ^ t) >>> 0;
  }
  return { w, rounds };
}

/** Encrypt one 16-byte block. */
export function aesEncryptBlock({ w, rounds }, src, dst) {
  const rd = o => ((src[o] << 24) | (src[o + 1] << 16) | (src[o + 2] << 8) | src[o + 3]) >>> 0;
  let s0 = rd(0) ^ w[0], s1 = rd(4) ^ w[1], s2 = rd(8) ^ w[2], s3 = rd(12) ^ w[3];
  let k = 4;
  for (let r = 1; r < rounds; r++) {
    const t0 = T0[s0 >>> 24] ^ T1[(s1 >>> 16) & 0xFF] ^ T2[(s2 >>> 8) & 0xFF] ^ T3[s3 & 0xFF] ^ w[k];
    const t1 = T0[s1 >>> 24] ^ T1[(s2 >>> 16) & 0xFF] ^ T2[(s3 >>> 8) & 0xFF] ^ T3[s0 & 0xFF] ^ w[k + 1];
    const t2 = T0[s2 >>> 24] ^ T1[(s3 >>> 16) & 0xFF] ^ T2[(s0 >>> 8) & 0xFF] ^ T3[s1 & 0xFF] ^ w[k + 2];
    const t3 = T0[s3 >>> 24] ^ T1[(s0 >>> 16) & 0xFF] ^ T2[(s1 >>> 8) & 0xFF] ^ T3[s2 & 0xFF] ^ w[k + 3];
    s0 = t0 >>> 0; s1 = t1 >>> 0; s2 = t2 >>> 0; s3 = t3 >>> 0; k += 4;
  }
  const last = (a, b, c, d, kw) => ((SBOX[a >>> 24] << 24) | (SBOX[(b >>> 16) & 0xFF] << 16) | (SBOX[(c >>> 8) & 0xFF] << 8) | SBOX[d & 0xFF]) ^ kw;
  const out = [last(s0, s1, s2, s3, w[k]), last(s1, s2, s3, s0, w[k + 1]), last(s2, s3, s0, s1, w[k + 2]), last(s3, s0, s1, s2, w[k + 3])];
  for (let i = 0; i < 4; i++) {
    const v = out[i];
    dst[4 * i] = (v >>> 24) & 0xFF; dst[4 * i + 1] = (v >>> 16) & 0xFF; dst[4 * i + 2] = (v >>> 8) & 0xFF; dst[4 * i + 3] = v & 0xFF;
  }
  return dst;
}

/** AES-CTR with a little-endian counter starting at 1 (WinZip AE-2 / EGG). */
export class AesCtrLE {
  constructor(key) {
    this.key = aesExpandKey(key);
    this.counter = new Uint8Array(16); this.counter[0] = 1;
    this.ks = new Uint8Array(16);
    this.off = 16;
  }
  decrypt(data) {
    for (let i = 0; i < data.length; i++) {
      if (this.off === 16) {
        aesEncryptBlock(this.key, this.counter, this.ks);
        for (let j = 0; j < 16; j++) { this.counter[j] = (this.counter[j] + 1) & 0xFF; if (this.counter[j]) break; }
        this.off = 0;
      }
      data[i] ^= this.ks[this.off++];
    }
    return data;
  }
}
