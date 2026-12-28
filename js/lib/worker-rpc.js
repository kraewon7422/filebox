// Tiny promise RPC over a module worker. The worker answers {id, ok, result|error}.
// Progress messages {id, progress, note} go to the caller's onProgress.
export function workerClient(url, label) {
  let worker = null, seq = 0;
  const pending = new Map();
  function get() {
    if (worker) return worker;
    worker = new Worker(url, { type: 'module' });
    worker.onmessage = ({ data }) => {
      const p = pending.get(data.id);
      if (!p) return;
      if ('progress' in data) { p.onProgress?.(data.progress, data.note); return; }
      pending.delete(data.id);
      if (data.restart && !pending.size) { worker?.terminate(); worker = null; } // the engine crashed: start fresh next time
      if (data.ok) p.resolve(data.result);
      else { const e = new Error(data.error); e.code = data.code; p.reject(e); }
    };
    worker.onerror = e => {
      for (const p of pending.values()) p.reject(new Error(`${label} 엔진 오류: ${e.message || '불러오지 못했어요'}`));
      pending.clear();
      worker = null;
    };
    return worker;
  }
  return {
    call(msg, { onProgress, transfer = [] } = {}) {
      return new Promise((resolve, reject) => {
        const id = ++seq;
        pending.set(id, { resolve, reject, onProgress });
        get().postMessage({ id, ...msg }, transfer);
      });
    },
    /** Kill the worker (stops a long job); a fresh one starts on the next call. */
    abort() {
      if (!worker) return;
      worker.terminate(); worker = null;
      for (const p of pending.values()) p.reject(new Error('멈췄어요.'));
      pending.clear();
    },
  };
}
