// Minimal OLE2 / Compound File reader: lists stream names (to tell HWP from DOC/XLS/PPT/MSI)
// and reads small streams. Random access over a Blob.
import { readAt, u16, u32 } from './bytes.js';

export const CFB_MAGIC = [0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1];
const FREESECT = 0xFFFFFFFF, ENDCHAIN = 0xFFFFFFFE;

export async function cfbOpen(blob) {
  const h = await readAt(blob, 0, 512);
  for (let i = 0; i < 8; i++) if (h[i] !== CFB_MAGIC[i]) throw new Error('OLE 파일이 아니에요.');
  const ss = 1 << u16(h, 30);
  if (ss !== 512 && ss !== 4096) throw new Error('OLE 섹터 크기가 이상해요.');
  const nFat = u32(h, 44), dirStart = u32(h, 48), miniCutoff = u32(h, 56);
  const miniFatStart = u32(h, 60), nMiniFat = u32(h, 64);
  let difatStart = u32(h, 68), nDifat = u32(h, 72);
  const secOff = s => (s + 1) * ss;
  // FAT sector list: 109 in the header + DIFAT chain.
  const fatSecs = [];
  for (let i = 0; i < 109 && fatSecs.length < nFat; i++) {
    const s = u32(h, 76 + i * 4);
    if (s !== FREESECT) fatSecs.push(s);
  }
  for (let guard = 0; difatStart !== ENDCHAIN && difatStart !== FREESECT && nDifat-- > 0 && guard < 10000; guard++) {
    const d = await readAt(blob, secOff(difatStart), ss);
    for (let i = 0; i < ss / 4 - 1 && fatSecs.length < nFat; i++) {
      const s = u32(d, i * 4);
      if (s !== FREESECT) fatSecs.push(s);
    }
    difatStart = u32(d, ss - 4);
  }
  if (fatSecs.length > 200000) throw new Error('OLE FAT가 너무 커요.');
  const fatParts = await Promise.all(fatSecs.map(s => readAt(blob, secOff(s), ss)));
  const fat = new Uint32Array(fatParts.length * ss / 4);
  fatParts.forEach((p, i) => fat.set(new Uint32Array(p.buffer, p.byteOffset, p.length / 4), i * ss / 4));
  const chain = start => {
    const out = [];
    const seen = new Set();
    for (let s = start; s !== ENDCHAIN && s < fat.length; s = fat[s]) {
      if (seen.has(s) || out.length > 1e6) throw new Error('OLE 체인이 꼬였어요.');
      seen.add(s); out.push(s);
    }
    return out;
  };
  const readChain = async (start, size) => {
    const secs = chain(start);
    const parts = await Promise.all(secs.map(s => readAt(blob, secOff(s), ss)));
    const out = new Uint8Array(secs.length * ss);
    parts.forEach((p, i) => out.set(p, i * ss));
    return size == null ? out : out.subarray(0, size);
  };
  const dir = await readChain(dirStart);
  const entries = [];
  for (let p = 0; p + 128 <= dir.length; p += 128) {
    const nameLen = u16(dir, p + 64);
    const type = dir[p + 66];
    if (type === 0 || nameLen < 2 || nameLen > 64) { entries.push(null); continue; }
    let name = '';
    for (let i = 0; i < nameLen - 2; i += 2) name += String.fromCharCode(u16(dir, p + i));
    entries.push({ name, type, start: u32(dir, p + 116), size: u32(dir, p + 120),
      left: u32(dir, p + 68), right: u32(dir, p + 72), child: u32(dir, p + 76) });
  }
  const root = entries[0];
  let miniStream = null, miniFat = null;
  const readStream = async (e) => {
    if (e.size < miniCutoff && root) {
      if (!miniStream) {
        miniStream = await readChain(root.start, root.size);
        const mf = nMiniFat ? await readChain(miniFatStart) : new Uint8Array(0);
        miniFat = new Uint32Array(mf.buffer, mf.byteOffset, mf.length / 4);
      }
      const out = new Uint8Array(e.size);
      let o = 0;
      for (let s = e.start, g = 0; s !== ENDCHAIN && o < e.size && g < 1e6; s = miniFat[s], g++) {
        out.set(miniStream.subarray(s * 64, s * 64 + Math.min(64, e.size - o)), o); o += 64;
      }
      return out;
    }
    return readChain(e.start, e.size);
  };
  // Walk the red-black tree from the root's child to build "Storage/Stream" paths.
  const paths = [];
  const walk = (idx, prefix, depth = 0) => {
    if (idx === FREESECT || idx >= entries.length || !entries[idx] || depth > 64 || paths.length > 10000) return;
    const e = entries[idx];
    walk(e.left, prefix, depth + 1);
    const path = prefix + e.name;
    paths.push({ path, ...e });
    if (e.type === 1) walk(e.child, path + '/', depth + 1);
    walk(e.right, prefix, depth + 1);
  };
  if (root) walk(root.child, '');
  return {
    paths,
    names: new Set(paths.map(p => p.path)),
    read: async (path) => { const e = paths.find(p => p.path === path); return e ? readStream(e) : null; },
  };
}
