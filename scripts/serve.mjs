// Development server: the project folder as static files, cross-origin isolated (COOP + COEP) like the published
// site is once its service worker runs. The Office engine needs that (threads). Listens on this computer only.
//
//   node scripts/serve.mjs [port]      (npm run serve → http://localhost:8790)
import { createServer } from 'node:http';
import { createReadStream, statSync } from 'node:fs';
import { join, extname, resolve, sep, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pipeline } from 'node:stream';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.argv[2] || process.env.FB_PORT || 8790);
const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml', '.webp': 'image/webp', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.wasm': 'application/wasm', '.woff2': 'font/woff2', '.ttf': 'font/ttf',
  '.otf': 'font/otf', '.py': 'text/plain; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8',
  '.pdf': 'application/pdf', '.zip': 'application/zip', '.gz': 'application/gzip',
};

createServer((req, res) => {
  let rel;
  try { rel = decodeURIComponent(new URL(req.url, 'http://x').pathname).replace(/^\/+/, ''); } catch { res.writeHead(400).end(); return; }
  if (!rel || rel.endsWith('/')) rel += 'index.html';
  // resolve() also handles drive letters ("C:../..") and backslashes; anything outside the folder is refused
  const full = resolve(root, rel);
  const inside = full.slice(root.length + 1).toLowerCase().split(sep);
  if (!full.startsWith(root + sep) || inside.some(p => p === '.git' || p === 'node_modules')) { res.writeHead(404).end(); return; }
  let st;
  try { st = statSync(full); } catch { st = null; }
  if (!st?.isFile()) { res.writeHead(404, { 'content-type': 'text/plain' }).end('not found'); return; }
  res.writeHead(200, {
    'content-type': MIME[extname(full).toLowerCase()] || 'application/octet-stream',
    'content-length': st.size,
    'cache-control': 'no-cache',
    'cross-origin-opener-policy': 'same-origin',
    'cross-origin-embedder-policy': 'require-corp',
  });
  if (req.method === 'HEAD') { res.end(); return; }
  pipeline(createReadStream(full), res, () => {});
}).listen(PORT, '127.0.0.1', () => console.log(`파일상자: http://localhost:${PORT}  (Ctrl+C로 끄기)`));
