// Module worker running 7-Zip (WASM) off the main thread. The archive Blob is mounted with
// WORKERFS (read on demand, never copied into WASM memory).
import SevenZip from '../../vendor/7z/7zz.es6.js';
import { createEngine } from '../core/sevenzip-engine.js';

const lines = [];
let engine = null, sz = null, mounted = null;

async function init() {
  if (engine && !engine.state.crashed) return;
  mounted = null;
  sz = await SevenZip({
    print: s => lines.push(s), printErr: s => lines.push('ERR:' + s),
    locateFile: f => new URL(`../../vendor/7z/${f}`, import.meta.url).href,
  });
  sz.FS.mkdir('/in');
  engine = createEngine(sz, lines);
}

function mount(blob, name) {
  const safe = (name || 'archive').split('/').pop().replace(/[\x00-\x1f]/g, '_') || 'archive';
  if (mounted) { try { sz.FS.unmount('/in'); } catch { /* ignore */ } }
  sz.FS.mount(sz.WORKERFS, { blobs: [{ name: safe, data: blob }] }, '/in');
  mounted = safe;
  return `/in/${safe}`;
}

self.onmessage = async ({ data: { id, cmd, blob, name, password, paths } }) => {
  try {
    await init();
    const p = mount(blob, name);
    let result;
    if (cmd === 'list') result = engine.list(p, password);
    else if (cmd === 'extract') {
      const files = engine.extract(p, password, paths);
      self.postMessage({ id, ok: true, result: files }, files.map(f => f.data.buffer));
      return;
    }
    self.postMessage({ id, ok: true, result });
  } catch (e) {
    self.postMessage({ id, ok: false, error: e.message || String(e), code: e.code });
  }
};
