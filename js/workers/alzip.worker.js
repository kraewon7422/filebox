// Module worker for ALZip archives (.alz/.egg): parsing and decoding (AZO, LZMA, bzip2, AES/LEA)
// run here so a big archive never freezes the page. One open archive per handle.
import { openEgg } from '../core/egg.js';
import { openAlz } from '../core/alz.js';
import { PasswordError } from '../core/zip.js';

const open = new Map();
let nextHandle = 1;
const PUBLIC = ['path', 'usize', 'csize', 'isDir', 'encrypted', 'repaired', 'encoding', 'mtime', 'method', 'cipher'];

self.onmessage = async ({ data: { id, cmd, type, blob, name, password, volumes, handle, indexes } }) => {
  const reply = (result, transfer = []) => self.postMessage({ id, ok: true, result }, transfer);
  try {
    if (cmd === 'open') {
      const a = await (type === 'egg' ? openEgg : openAlz)(blob, { name, password, volumes });
      const h = nextHandle++;
      open.set(h, a);
      reply({
        handle: h, type: a.type, overlaps: 0, comment: a.comment || '', encrypted: a.encrypted,
        solid: !!a.solid, volumeCount: a.volumeCount || 1,
        entries: a.entries.map(e => Object.fromEntries(PUBLIC.map(k => [k, e[k]]))),
      });
    } else if (cmd === 'extract') {
      const a = open.get(handle);
      if (!a) throw new Error('압축을 다시 열어 주세요.');
      const list = indexes.map(i => a.entries[i]);
      let done = 0;
      const m = await a.extractMany(list, { password, onEach: () => self.postMessage({ id, progress: ++done }) });
      const out = indexes.map((i, k) => m.get(list[k]) ?? null);
      reply(out, [...new Set(out.filter(Boolean).map(d => d.buffer))]); // solid EGG: files can share one buffer
    } else if (cmd === 'close') {
      open.delete(handle);
      reply(true);
    } else throw new Error(`unknown command ${cmd}`);
  } catch (e) {
    self.postMessage({ id, ok: false, error: e.message || String(e), code: e instanceof PasswordError ? 'password' : '' });
  }
};
