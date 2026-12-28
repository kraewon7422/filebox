// Unpack and pack plain ZIP entries with a few workers (v9.3). The browser's own (De)CompressionStream has a cost
// per stream that dominates for hundreds of small files; workers do them in parallel and do the CRC off the page.
// Entries are grouped into stretches of the archive (one read per stretch).
// Not used for encrypted entries or methods other than store/deflate: those keep the normal path.
//
// The workers are shared by every call. A failing or cancelled call only stops handing out its own jobs: it never
// terminates workers another call may be waiting on. A worker that dies is dropped and replaced, and its jobs fail
// with WorkerLost, which callers answer by doing the rest on the page.

const JOB_BYTES = 4 * 2 ** 20, JOB_ENTRIES = 64, MAX_ENTRY = 256 * 2 ** 20;
const LOCAL_SLACK = 30 + 2 * 65535; // a local header's name + extra can differ from the central directory's
let workers = [];

export class WorkerLost extends Error {}
export const poolAvailable = () => typeof Worker === 'function' && typeof window !== 'undefined';
/** entries this path can take */
export const poolCan = e => !e.isDir && !e.encrypted && (e.method === 0 || e.method === 8) && e.usize <= MAX_ENTRY && e.csize <= MAX_ENTRY;

function makeWorker() {
  const w = new Worker(new URL('../workers/inflate.worker.js', import.meta.url), { type: 'module' });
  const pending = new Map();
  const x = { dead: false };
  let seq = 0;
  x.die = msg => {
    if (x.dead) return;
    x.dead = true;
    workers = workers.filter(y => y !== x);
    w.terminate();
    for (const p of pending.values()) p.reject(new WorkerLost(msg));
    pending.clear();
  };
  w.onmessage = ({ data }) => {
    const p = pending.get(data.id);
    if (!p) return;
    pending.delete(data.id);
    data.error ? p.reject(new Error(data.error)) : p.resolve(data.outs);
  };
  w.onerror = ev => { ev.preventDefault?.(); x.die(ev.message || '압축 작업자를 시작하지 못했어요.'); };
  w.onmessageerror = () => x.die('압축 작업자와 주고받기에 실패했어요.');
  x.run = (msg, transfer) => new Promise((resolve, reject) => {
    if (x.dead) { reject(new WorkerLost('압축 작업자가 멈췄어요.')); return; }
    const id = ++seq;
    pending.set(id, { resolve, reject });
    try { w.postMessage({ ...msg, id }, transfer); } catch (e) { pending.delete(id); reject(e); }
  });
  return x;
}

function pool() {
  const n = Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 4) - 1));
  while (workers.length < n) workers.push(makeWorker());
  return workers.slice(0, n);
}

/** Drop every worker (tests; a page that wants its memory back). Calls still waiting fail with WorkerLost. */
export function stopPool() { for (const x of [...workers]) x.die('압축 작업자를 멈췄어요.'); }

const aborted = () => Object.assign(new Error('멈췄어요.'), { name: 'AbortError' });

/** Run jobs over the pool; the first failure (or abort) stops handing out jobs and is thrown once all lanes stop. */
async function runJobs(jobs, doJob, signal) {
  let next = 0, failure = null;
  const lane = async x => {
    while (next < jobs.length && !failure) {
      if (signal?.aborted) { failure ||= aborted(); return; }
      const job = jobs[next++];
      try { await doJob(x, job); }
      catch (e) { failure ||= e; return; }
    }
  };
  await Promise.all(pool().map(lane));
  if (failure) throw failure;
  if (signal?.aborted) throw aborted();
}

/**
 * @param {Blob} blob the archive
 * @param {Iterable<object>} entries from readZip, all passing poolCan
 * @param {(e, data) => void} onDone called as each entry is ready (may throw, e.g. Cancelled)
 * @param {(e, code) => Error} onError turns a per-entry failure ('loc'|'trunc'|'corrupt'|'crc') into the error to throw
 * @returns {Promise<void>} rejects with WorkerLost when a worker died: entries not yet passed to onDone are left over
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
  await runJobs(jobs, async (x, job) => {
    const base = job[0].offset;
    const end = Math.min(blob.size, job.at(-1).offset + LOCAL_SLACK + job.at(-1).csize);
    const buf = await blob.slice(base, end).arrayBuffer();
    if (signal?.aborted) throw aborted();
    const outs = await x.run({ buf, base, list: job.map(e => [e.offset, e.csize, e.usize, e.method, e.crc]) }, [buf]);
    outs.forEach((o, k) => { if (o.err) throw onError(job[k], o.err); });
    outs.forEach((o, k) => onDone(job[k], o.data));
  }, signal);
}

/**
 * ZIP writing: CRC and compressed body of each file, in the workers. → [{crc, body|null}] in the files' order.
 * Each worker gets a copy of the files it compresses (the page keeps its own for files that are stored).
 */
export async function deflateFiles(files) {
  const out = new Array(files.length);
  const jobs = [];
  for (let i = 0; i < files.length;) {
    const job = [i++]; let bytes = files[job[0]].data.length;
    while (i < files.length && job.length < JOB_ENTRIES && bytes + files[i].data.length <= JOB_BYTES) { bytes += files[i].data.length; job.push(i++); }
    jobs.push(job);
  }
  await runJobs(jobs, async (x, job) => {
    const outs = await x.run({ op: 'deflate', items: job.map(k => ({ data: files[k].data, store: !!files[k].store })) });
    outs.forEach((o, j) => { out[job[j]] = o; });
  });
  return out;
}
