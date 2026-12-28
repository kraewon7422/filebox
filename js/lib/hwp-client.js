// Main-thread client for the HWP worker (Pyodide parser + PDF layout).
import { workerClient } from './worker-rpc.js';

const rpc = workerClient(new URL('../workers/hwp.worker.js', import.meta.url), '한글 문서');
export const hwpClient = {
  parse: (bytes, onProgress) => rpc.call({ cmd: 'parse', bytes }, { onProgress }),
  toPdf: (bytes, opts, onProgress) => rpc.call({ cmd: 'pdf', bytes, opts }, { onProgress }),
  docToPdf: (doc, opts, onProgress) => rpc.call({ cmd: 'pdf', doc, opts }, { onProgress }),
  abort: () => rpc.abort(),
};
