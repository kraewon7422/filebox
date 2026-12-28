import { workerClient } from './worker-rpc.js';

const rpc = workerClient(new URL('../workers/pdfshrink.worker.js', import.meta.url), 'PDF 줄이기');
/** → { bytes, dpi, quality, changed, kept, total } | null (no photo could be made smaller). */
export const shrinkPdf = (bytes, params, { onProgress } = {}) => rpc.call({ bytes, params }, { onProgress, transfer: [bytes.buffer] });
export const abortShrink = () => rpc.abort();
