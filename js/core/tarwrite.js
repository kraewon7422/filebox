// v11: TAR writer (POSIX ustar, with PAX records for long or non-ASCII names and big sizes), built as a chain of
// Blobs: the file contents are never copied, so a 4 GB TAR costs no memory. gzipBlob() then streams it through the
// browser's own gzip (CompressionStream), which is native code and needs no engine download.
// The reader is js/core/tar.js.
const enc = new TextEncoder();
const BLOCK = 512;

function field(buf, off, len, value) {
  const b = typeof value === 'string' ? enc.encode(value) : value;
  buf.set(b.subarray(0, len), off);
}
const octal = (n, len) => n.toString(8).padStart(len - 1, '0') + '\0';

/** one 512-byte ustar header */
function header({ name, size, mtime, type = '0', mode = 0o644 }) {
  const h = new Uint8Array(BLOCK);
  field(h, 0, 100, name);
  field(h, 100, 8, octal(mode, 8));
  field(h, 108, 8, octal(0, 8));
  field(h, 116, 8, octal(0, 8));
  field(h, 124, 12, octal(Math.min(size, 0o77777777777), 12));
  field(h, 136, 12, octal(Math.max(0, Math.floor(mtime)), 12));
  field(h, 148, 8, '        '); // the checksum is summed with spaces in its own place
  field(h, 156, 1, type);
  field(h, 257, 6, 'ustar\0');
  field(h, 263, 2, '00');
  let sum = 0;
  for (const v of h) sum += v;
  field(h, 148, 8, sum.toString(8).padStart(6, '0') + '\0 ');
  return h;
}

/** a PAX record "LEN key=value\n", where LEN counts the whole record, its own digits included */
export function paxRecord(key, value) {
  const body = ` ${key}=${value}\n`, n = enc.encode(body).length;
  let len = n + String(n).length;
  if (String(len).length !== String(n).length) len = n + String(len).length;
  return `${len}${body}`;
}

const pad = size => new Uint8Array((BLOCK - (size % BLOCK)) % BLOCK);

/** a name the ustar field can hold: printable ASCII, at most 99 bytes */
const asciiName = path => {
  const s = path.replace(/[^\x20-\x7e]/g, '_');
  return s.length > 99 ? s.slice(0, 50) + '_' + s.slice(-48) : s;
};

/**
 * files: [{ path, blob, mtime? (ms) }] → Blob (application/x-tar). Paths use "/"; readers make the folders.
 * Names that are not plain ASCII or are over 99 bytes get a PAX "path" record (UTF-8), which GNU tar, bsdtar,
 * 7-Zip and Bandizip all read.
 */
export function tarBlob(files) {
  const parts = [];
  for (const f of files) {
    const path = String(f.path).replace(/\\/g, '/').replace(/^\/+/, '');
    const size = f.blob.size, mtime = (f.mtime ?? Date.now()) / 1000;
    const pax = [];
    if (/[^\x20-\x7e]/.test(path) || enc.encode(path).length > 99) pax.push(paxRecord('path', path));
    if (size > 0o77777777777) pax.push(paxRecord('size', String(size)));
    if (pax.length) {
      const body = enc.encode(pax.join(''));
      parts.push(header({ name: ('PaxHeader/' + asciiName(path)).slice(0, 99), size: body.length, mtime, type: 'x' }), body, pad(body.length));
    }
    parts.push(header({ name: asciiName(path), size, mtime }), f.blob, pad(size));
  }
  parts.push(new Uint8Array(BLOCK * 2)); // two empty blocks end the archive
  return new Blob(parts, { type: 'application/x-tar' });
}

/** gzip a Blob as a stream with the browser's native gzip; returns a Blob. signal: stop early. */
export async function gzipBlob(blob, signal, onBytes) {
  let seen = 0;
  const count = new TransformStream({ transform(chunk, c) { seen += chunk.byteLength; onBytes?.(seen); c.enqueue(chunk); } });
  const reader = blob.stream().pipeThrough(count).pipeThrough(new CompressionStream('gzip')).getReader();
  const chunks = [];
  for (;;) {
    if (signal?.aborted) { reader.cancel().catch(() => {}); throw new DOMException('멈췄어요.', 'AbortError'); }
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  return new Blob(chunks, { type: 'application/gzip' });
}
