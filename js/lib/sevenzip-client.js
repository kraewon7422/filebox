// Main-thread client for the 7-Zip worker. Loaded lazily the first time an archive needs it.
let worker = null, seq = 0;
const pending = new Map();

function getWorker() {
  if (worker) return worker;
  worker = new Worker(new URL('../workers/sevenzip.worker.js', import.meta.url), { type: 'module' });
  worker.onmessage = ({ data }) => {
    const p = pending.get(data.id);
    if (!p) return;
    pending.delete(data.id);
    if (data.ok) p.resolve(data.result);
    else { const e = new Error(data.error); e.code = data.code; p.reject(e); }
  };
  worker.onerror = e => {
    for (const p of pending.values()) p.reject(new Error(`7-Zip 엔진 오류: ${e.message || '불러오지 못했어요'}`));
    pending.clear();
    worker = null;
  };
  return worker;
}

function call(msg) {
  return new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    getWorker().postMessage({ id, ...msg });
  });
}

export const sevenZipClient = {
  list: (blob, name, password) => call({ cmd: 'list', blob, name, password }),
  extract: (blob, name, password, paths) => call({ cmd: 'extract', blob, name, password, paths }),
  /** v11: files [{path, blob}] → 7z bytes */
  pack7z: (files, level, password) => call({ cmd: 'pack7z', files, level, password }),
  /** v11: one Blob → xz bytes */
  xz: (blob, name, level) => call({ cmd: 'xz', blob, name, level }),
  /** Stop a long job: kill the worker (a fresh one starts on next use). */
  abort() {
    if (!worker) return;
    worker.terminate(); worker = null;
    for (const p of pending.values()) p.reject(new Error('멈췄어요.'));
    pending.clear();
  },
};
