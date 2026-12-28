// qpdf (WASM) in a worker: lock / unlock PDFs with AES-256.
import createQpdf from '../../vendor/qpdf/qpdf.mjs';
import { lockPdf, unlockPdf, encryptionInfo, QpdfPasswordError } from '../core/qpdf-run.js';

const opt = { locateFile: f => new URL(`../../vendor/qpdf/${f}`, import.meta.url).href };
self.onmessage = async ({ data: { id, cmd, bytes, params } }) => {
  try {
    let result;
    if (cmd === 'lock') result = await lockPdf(createQpdf, bytes, params, opt);
    else if (cmd === 'unlock') result = await unlockPdf(createQpdf, bytes, params.password, opt);
    else if (cmd === 'info') result = await encryptionInfo(createQpdf, bytes, opt);
    else throw new Error(`unknown command ${cmd}`);
    self.postMessage({ id, ok: true, result }, result instanceof Uint8Array ? [result.buffer] : []);
  } catch (e) {
    self.postMessage({ id, ok: false, error: e.message || String(e), code: e instanceof QpdfPasswordError ? 'password' : '' });
  }
};
