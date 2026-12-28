// Unpack many plain ZIP entries with a few workers (v9.3). The browser's own DecompressionStream has a cost per
// stream that dominates for hundreds of small files; fflate in workers inflates them faster and in parallel, and
// does the CRC check off the page. Entries are grouped into stretches of the archive (one read per stretch).
// Not used for encrypted entries or methods other than store/deflate: those keep the normal path.

const JOB_BYTES = 4 * 2 ** 20, JOB_ENTRIES = 64, MAX_ENTRY = 256 * 2 ** 20;
const LOCAL_SLACK = 30 + 2 * 65535; // a local header's name + extra can differ from the central directory's
let workers = null;

export const poolAvailable = () => typeof Worker === 'function' && typeof window !== 'undefined';
/** entries this path can take */
export const poolCan = e => !e.isDir && !e.encrypted && (e.method === 0 || e.method === 8) && e.usize <= MAX_ENTRY && e.csize <= MAX_ENTRY;

function start() {
  if (workers) return workers;
  const n = Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 4) - 1));
  workers = Array.from({ length: n }, () => {
    const w = new Worker(new URL('../workers/inflate.worker.js', import.meta.url), { type: 'module' });
    const pending = new Map();
    w.onmessage = ({ data }) => { const p = pending.get(data.id); pending.delete(data.id); data.error ? p.reject(new Error(data.error)) : p.resolve(data.outs); };
    w.onerror = ev => { ev.preventDefault?.(); for (const p of pending.values()) p.reject(new Error(ev.message || 'worker failed')); pending.clear(); };
    let seq = 0;
    return { run: (msg, transfer) => new Promise((resolve, reject) => { const id = ++seq; pending.set(id, { resolve, reject }); w.postMessage({ ...msg, id }, transfer); }), busy: 0, w };
  });
  return workers;
}

/**
 * ZIP writing: CRC and compressed body of each file, in the workers. → [{crc, body|null}] in the files' order.
 * Each worker gets a copy of the files it compresses (the page keeps its own for files that are stored).
 */
export async function deflateFiles(files) {
  const ws = start();
  const out = new Array(files.length);
  const jobs = [];
  for (let i = 0; i < files.length;) {
    const job = [i++]; let bytes = files[job[0]].data.length;
    while (i < files.length && job.length < JOB_ENTRIES && bytes + files[i].data.length <= JOB_BYTES) { bytes += files[i].data.length; job.push(i++); }
    jobs.push(job);
  }
  let next = 0, failed = false;
  const lane = async x => {
    while (next < jobs.length && !failed) {
      const job = jobs[next++];
      const outs = await x.run({ op: 'deflate', items: job.map(k => ({ data: files[k].data, store: !!files[k].store })) });
      outs.forEach((o, j) => { out[job[j]] = o; });
    }
  };
  try { await Promise.all(ws.map(x => lane(x).catch(e => { failed = true; throw e; }))); }
  catch (e) { stopPool(); throw e; }
  return out;
}

/** Stop the workers (멈추기, or when a job failed halfway). */
export function stopPool() { for (const x of workers || []) x.w.terminate(); workers = null; }

/**
 * @param {Blob} blob the archive
 * @param {object[]} entries from readZip, all passing poolCan
 * @param {(e, data) => void} onDone called as each entry is ready
 * @param {(e, code) => never} onError turns a per-entry failure ('loc'|'trunc'|'corrupt'|'crc') into the error to throw
 */
export async function inflateEntries(blob, entries, onDone, onError, signal) {
  const list = [...entries].sort((a, b) => a.offset - b.offset);
  const jobs = [];
  for (let i = 0; i < list.length;) {
    const job = [list[i++]];
    let bytes = job[0].csize;
    while (i < list.length && job.length < JOB_ENTRIES && bytes + list[i].csize <= JOB_BYTES && list[i].offset - (job.at(-1).offset + job.at(-1).csize) < LOCAL_SLACK) { bytes += list[i].csize; job.push(list[i++]); }
    jobs.push(job);
  }
  const ws = start();
  let next = 0, failed = false;
  const lane = async x => {
    while (next < jobs.length && !failed) {
      if (signal?.aborted) return;
      const job = jobs[next++];
      const base = job[0].offset;
      const end = Math.min(blob.size, job.at(-1).offset + LOCAL_SLACK + job.at(-1).csize);
      const buf = await blob.slice(base, end).arrayBuffer();
      const outs = await x.run({ buf, base, list: job.map(e => [e.offset, e.csize, e.usize, e.method, e.crc]) }, [buf]);
      if (failed) return;
      outs.forEach((o, k) => { if (o.err) { failed = true; onError(job[k], o.err); } onDone(job[k], o.data); });
    }
  };
  try { await Promise.all(ws.map(x => lane(x).catch(e => { failed = true; throw e; }))); }
  catch (e) { stopPool(); throw e; }
}
