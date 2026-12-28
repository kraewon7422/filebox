// LEA block cipher (KS X 3246, Korea's national standard) in CTR mode, as EGG archives use it.
// Port of unegg's lea.rs (MIT, alkegi) — see THIRD_PARTY_NOTICES.md.
// EGG's LEA-CTR: 16-byte counter starting at zero, big-endian increment.

const DELTA = [0xc3efe9db, 0x44626b02, 0x79e27c8a, 0x78df30ec, 0x715ea49e, 0xc785da0a, 0xe04ef22a, 0xe5c40957];
const rol = (x, n) => (n &= 31) ? ((x << n) | (x >>> (32 - n))) >>> 0 : x >>> 0;
const ror = (x, n) => (n &= 31) ? ((x >>> n) | (x << (32 - n))) >>> 0 : x >>> 0;
const le32 = (b, o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;

/** Round keys for a 16-, 24- or 32-byte key: an array of [6 words] per round. */
export function leaRoundKeys(key) {
  const nk = key.length / 4;
  const t = Array.from({ length: nk }, (_, i) => le32(key, i * 4));
  const rk = [];
  if (nk === 4) {
    for (let i = 0; i < 24; i++) {
      const d = DELTA[i % 4];
      t[0] = rol((t[0] + rol(d, i)) >>> 0, 1);
      t[1] = rol((t[1] + rol(d, i + 1)) >>> 0, 3);
      t[2] = rol((t[2] + rol(d, i + 2)) >>> 0, 6);
      t[3] = rol((t[3] + rol(d, i + 3)) >>> 0, 11);
      rk.push([t[0], t[1], t[2], t[1], t[3], t[1]]);
    }
  } else if (nk === 6) {
    for (let i = 0; i < 28; i++) {
      const d = DELTA[i % 6];
      const sh = [1, 3, 6, 11, 13, 17];
      for (let j = 0; j < 6; j++) t[j] = rol((t[j] + rol(d, i + j)) >>> 0, sh[j]);
      rk.push(t.slice());
    }
  } else if (nk === 8) {
    const sh = [1, 3, 6, 11, 13, 17];
    for (let i = 0; i < 32; i++) {
      const d = DELTA[i % 8];
      const base = 6 * i;
      for (let j = 0; j < 6; j++) {
        const k = (base + j) % 8;
        t[k] = rol((t[k] + rol(d, i + j)) >>> 0, sh[j]);
      }
      rk.push([0, 1, 2, 3, 4, 5].map(j => t[(base + j) % 8]));
    }
  } else throw new Error('LEA 키 길이가 잘못됐어요.');
  return rk;
}

/** Encrypt one 16-byte block (src → dst, may be the same array). */
export function leaEncryptBlock(rk, src, dst) {
  let x0 = le32(src, 0), x1 = le32(src, 4), x2 = le32(src, 8), x3 = le32(src, 12);
  for (const k of rk) {
    const t0 = rol(((x0 ^ k[0]) + (x1 ^ k[1])) >>> 0, 9);
    const t1 = ror(((x1 ^ k[2]) + (x2 ^ k[3])) >>> 0, 5);
    const t2 = ror(((x2 ^ k[4]) + (x3 ^ k[5])) >>> 0, 3);
    x3 = x0; x0 = t0; x1 = t1; x2 = t2;
  }
  for (const [i, w] of [x0, x1, x2, x3].entries()) {
    dst[i * 4] = w & 0xFF; dst[i * 4 + 1] = (w >>> 8) & 0xFF; dst[i * 4 + 2] = (w >>> 16) & 0xFF; dst[i * 4 + 3] = w >>> 24;
  }
  return dst;
}

/** LEA-CTR keystream (counter from 0, big-endian increment). decrypt() works in place, any chunking. */
export class LeaCtr {
  constructor(key) {
    this.rk = leaRoundKeys(key);
    this.counter = new Uint8Array(16);
    this.ks = new Uint8Array(16);
    this.off = 16;
  }
  decrypt(data) {
    for (let i = 0; i < data.length; i++) {
      if (this.off === 16) {
        leaEncryptBlock(this.rk, this.counter, this.ks);
        for (let j = 15; j >= 0; j--) { this.counter[j] = (this.counter[j] + 1) & 0xFF; if (this.counter[j]) break; }
        this.off = 0;
      }
      data[i] ^= this.ks[this.off++];
    }
    return data;
  }
}
