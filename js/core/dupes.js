// v7: find files with the same content. No DOM; works on anything that can give a Blob.
//
// Files are grouped by size first (different sizes can't match), then by a hash of the first 64 KB,
// then by a SHA-256 over the whole content. Large files are hashed in 8 MB pieces (SHA-256 of the
// piece hashes), so memory stays small. Equal content always gives equal hashes; two different files
// giving the same SHA-256 has never been observed.

const HEAD = 64 * 1024;
const PIECE = 8 * 1024 * 1024;

const hex = buf => [...new Uint8Array(buf)].map(x => x.toString(16).padStart(2, '0')).join('');
const sha = async bytes => crypto.subtle.digest('SHA-256', bytes);

/** SHA-256 of a whole blob, read in pieces. Files up to one piece: plain SHA-256 of the bytes. */
export async function contentHash(blob, { signal, onBytes } = {}) {
  if (blob.size <= PIECE) {
    const h = hex(await sha(await blob.arrayBuffer()));
    onBytes?.(blob.size);
    return h;
  }
  const parts = [];
  for (let off = 0; off < blob.size; off += PIECE) {
    if (signal?.aborted) throw new DOMException('cancelled', 'AbortError');
    const piece = await blob.slice(off, off + PIECE).arrayBuffer();
    parts.push(new Uint8Array(await sha(piece)));
    onBytes?.(piece.byteLength);
  }
  const all = new Uint8Array(parts.length * 32);
  parts.forEach((p, i) => all.set(p, i * 32));
  return 'p' + hex(await sha(all)); // marked: a piece hash is not the file's plain SHA-256
}

/**
 * entries: [{ key, size, file: () => Promise<Blob> }]  (key: anything that names the file)
 * Returns { groups: [{ size, hash, entries: [...] }] (biggest waste first), hashed, bytes }.
 * Empty files are left out (they are all "the same" and free).
 */
export async function findDuplicates(entries, { signal, onProgress, minSize = 1 } = {}) {
  const check = () => { if (signal?.aborted) throw new DOMException('cancelled', 'AbortError'); };
  const bySize = new Map();
  for (const e of entries) {
    if (e.size < minSize) continue;
    if (!bySize.has(e.size)) bySize.set(e.size, []);
    bySize.get(e.size).push(e);
  }
  const sameSize = [...bySize.values()].filter(g => g.length > 1);
  // how much we will read at most, for the progress bar
  const total = sameSize.reduce((s, g) => s + g.reduce((t, e) => t + Math.min(e.size, HEAD) + (e.size > HEAD ? e.size : 0), 0), 0) || 1;
  let done = 0, hashed = 0, skipped = 0;
  const tick = n => { done += n; onProgress?.(Math.min(1, done / total)); };

  const groups = [];
  for (const group of sameSize) {
    // 1) first 64 KB
    const byHead = new Map();
    for (const e of group) {
      check();
      let head;
      try {
        const blob = await e.file();
        e._blob = blob;
        head = hex(await sha(await blob.slice(0, HEAD).arrayBuffer()));
      } catch (x) { if (x?.name === 'AbortError') throw x; skipped++; continue; } // locked or changed: leave it out
      tick(Math.min(e.size, HEAD));
      if (!byHead.has(head)) byHead.set(head, []);
      byHead.get(head).push(e);
    }
    for (const [head, g] of byHead) {
      if (g.length < 2) continue;
      if (g[0].size <= HEAD) { groups.push({ size: g[0].size, hash: head, entries: g }); hashed += g.length; continue; }
      // 2) whole content
      const byFull = new Map();
      for (const e of g) {
        check();
        let hsh;
        try { hsh = await contentHash(e._blob, { signal, onBytes: tick }); }
        catch (x) { if (x?.name === 'AbortError') throw x; skipped++; continue; }
        hashed++;
        if (!byFull.has(hsh)) byFull.set(hsh, []);
        byFull.get(hsh).push(e);
      }
      for (const [hsh, gg] of byFull) if (gg.length > 1) groups.push({ size: gg[0].size, hash: hsh, entries: gg });
    }
    for (const e of group) delete e._blob;
  }
  groups.sort((x, y) => (y.size * (y.entries.length - 1)) - (x.size * (x.entries.length - 1)));
  onProgress?.(1);
  return { groups, hashed, skipped, wasted: groups.reduce((s, g) => s + g.size * (g.entries.length - 1), 0) };
}

// the marks Windows, macOS and browsers add to a copy's name: "a (1).jpg", "a - 복사본.hwp", "a - Copy (2).txt",
// "복사본 - a.hwp", "Copy of a.txt", "a copy.txt"
const MARKS = [/ - (복사본|copy)( \(\d+\))?$/i, / ?\(\d+\)$/, / (copy|사본)( \d+)?$/i]; // longest mark first
const LEAD = [/^(복사본|copy of) (- )?/i];
const stemExt = name => { const i = name.lastIndexOf('.'); return i > 0 ? [name.slice(0, i), name.slice(i)] : [name, '']; };
/** The name without a copy mark, or null when it has none. */
export function unmarked(path) {
  const name = path.split('/').pop();
  const [stem, ext] = stemExt(name);
  for (const re of MARKS) if (re.test(stem)) return stem.replace(re, '') + ext;
  for (const re of LEAD) if (re.test(name)) return name.replace(re, '');
  return null;
}
/** Does this file name carry a copy mark? */
export const looksLikeCopy = path => unmarked(path) !== null;
/**
 * Is this entry plainly a copy of another one in the same group: its name without the mark is the name of
 * another file there ("사진 (1).jpg" next to "사진.jpg")? Used to tick files on first look; nothing else is.
 */
export function isCopyIn(entry, group) {
  const base = unmarked(entry.path);
  if (!base) return false;
  return group.some(o => o !== entry && o.path.split('/').pop() === base);
}

/**
 * Which copy to keep by default: the one with the shortest path and no copy marks like "(1)", "복사본",
 * "- Copy"; ties go to the oldest. entries need { path, lastModified? }.
 */
export function pickKeeper(entries) {
  return [...entries].sort((a, b) =>
    (looksLikeCopy(a.path) - looksLikeCopy(b.path))
    || (a.path.length - b.path.length)
    || ((a.lastModified ?? 0) - (b.lastModified ?? 0))
    || a.path.localeCompare(b.path))[0];
}
