// Opens .alz/.egg in the ALZip worker and returns the usual archive object (see core/archive.js).
import { workerClient } from './worker-rpc.js';
import { PasswordError } from '../core/zip.js';

const rpc = workerClient(new URL('../workers/alzip.worker.js', import.meta.url), '알집');
let gen = 0; // bumps when the worker is killed: open handles die with it
const call = async (msg, opts) => {
  try { return await rpc.call(msg, opts); }
  catch (e) { throw e.code === 'password' ? new PasswordError(e.message) : e; }
};

export async function openAlzip(type, blob, { name, password, volumes = [] } = {}) {
  const args = { cmd: 'open', type, blob, name, password, volumes };
  const r = await call(args);
  let handle = r.handle, myGen = gen;
  const index = new Map(r.entries.map((e, i) => [e, i]));
  const a = {
    ...r,
    async extract(e, opt = {}) { return (await a.extractMany([e], opt)).get(e); },
    async extractMany(list, opt = {}) {
      const files = list.filter(e => !e.isDir);
      if (myGen !== gen) { handle = (await call(args)).handle; myGen = gen; } // reopen after a cancel
      const data = await call({ cmd: 'extract', handle, indexes: files.map(e => index.get(e)), password: opt.password ?? password },
        { onProgress: () => { try { opt.onEach?.(); } catch { /* cancel is handled by abortAlzip */ } } });
      const out = new Map();
      files.forEach((e, i) => { if (data[i]) out.set(e, data[i]); });
      return out;
    },
  };
  return a;
}
/** Stop a running extraction (kills the worker; archives must be reopened). */
export const abortAlzip = () => { gen++; rpc.abort(); };
