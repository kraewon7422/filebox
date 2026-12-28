import { workerClient } from './worker-rpc.js';
import { PasswordError } from '../core/zip.js';

const rpc = workerClient(new URL('../workers/qpdf.worker.js', import.meta.url), 'PDF 암호');
const call = async msg => { try { return await rpc.call(msg); } catch (e) { throw e.code === 'password' ? new PasswordError(e.message) : e; } };
export const qpdf = {
  lock: (bytes, params) => call({ cmd: 'lock', bytes, params }),
  unlock: (bytes, password) => call({ cmd: 'unlock', bytes, params: { password } }),
  info: bytes => call({ cmd: 'info', bytes }),
};
