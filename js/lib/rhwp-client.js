// Main-thread client for the page-layout HWP engine (rhwp + js/core/svgpdf.js in a worker).
import { workerClient } from './worker-rpc.js';

const rpc = workerClient(new URL('../workers/rhwp.worker.js', import.meta.url), '한글 쪽 모양');
/** → { bytes, pages, stats } ; errors carry code RHWP_OPEN / RHWP_EMPTY when the engine can not read the file */
export const rhwpToPdf = (bytes, opts, onProgress) => rpc.call({ bytes, opts }, { onProgress });
export const abortRhwp = () => rpc.abort();
