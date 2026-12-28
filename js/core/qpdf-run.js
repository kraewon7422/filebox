// Runs qpdf (WASM) on one PDF in memory. A fresh module per call: qpdf's main() is not re-entrant.
// createModule = default export of vendor/qpdf/qpdf.mjs (browser worker or Node).
export class QpdfError extends Error {}
export class QpdfPasswordError extends QpdfError {}

export async function runQpdf(createModule, args, input, { locateFile } = {}) {
  const log = [];
  const bytes = []; // qpdf writes errors to stderr byte by byte (in Node it bypasses printErr): catch the stream itself
  const q = await createModule({
    noInitialRun: true, print: s => log.push(s), printErr: s => log.push(s),
    preRun: [m => m.FS.init(null, c => { if (c != null) bytes.push(c); }, c => { if (c != null) bytes.push(c); })],
    ...(locateFile ? { locateFile } : {}),
  });
  const flush = () => { if (bytes.length) { log.push(new TextDecoder().decode(Uint8Array.from(bytes))); bytes.length = 0; } };
  q.FS.writeFile('/in.pdf', input);
  let code;
  try { code = q.callMain([...args.map(a => a === '$IN' ? '/in.pdf' : a === '$OUT' ? '/out.pdf' : a)]); }
  catch (e) { code = typeof e?.status === 'number' ? e.status : 2; log.push(String(e?.message || e)); }
  flush();
  let out = null;
  try { out = q.FS.readFile('/out.pdf'); } catch { /* no output */ }
  // qpdf exit codes: 0 ok, 2 error, 3 warnings (output still written)
  return { code, out, log: log.join('\n') };
}

const fail = (r, what) => {
  if (/invalid password/i.test(r.log)) throw new QpdfPasswordError('암호가 틀렸어요.');
  throw new QpdfError(`${what}: ${r.log.split('\n').filter(Boolean).slice(-2).join(' ').slice(0, 200) || `qpdf 오류 ${r.code}`}`);
};

/** AES-256 lock. user = password to open (may be empty → only permissions), owner = password to change permissions. */
export async function lockPdf(createModule, bytes, { user = '', owner = '', print = true, copy = true, modify = true }, o) {
  if (!user && !owner) throw new QpdfError('암호를 적어 주세요.');
  const ownerPw = owner || user;
  const r = await runQpdf(createModule, ['--encrypt', `--user-password=${user}`, `--owner-password=${ownerPw}`, '--bits=256',
    `--print=${print ? 'full' : 'none'}`, `--extract=${copy ? 'y' : 'n'}`, `--modify=${modify ? 'all' : 'none'}`, '--', '$IN', '$OUT'], bytes, o);
  if (r.code !== 0 && r.code !== 3 || !r.out) fail(r, '잠그지 못했어요');
  return r.out;
}

export async function unlockPdf(createModule, bytes, password, o) {
  const r = await runQpdf(createModule, [`--password=${password || ''}`, '--decrypt', '$IN', '$OUT'], bytes, o);
  if (r.code !== 0 && r.code !== 3 || !r.out) fail(r, '풀지 못했어요');
  return r.out;
}

/** Is it encrypted, and does it need a password to open? */
export async function encryptionInfo(createModule, bytes, o) {
  const r = await runQpdf(createModule, ['--show-encryption', '$IN'], bytes, o);
  if (/invalid password/i.test(r.log)) return { encrypted: true, needsPassword: true };
  return { encrypted: !/not encrypted/i.test(r.log), needsPassword: false, log: r.log };
}
