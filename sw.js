// Offline support.
// - App files (APP list): precached at install, then network-first so updates land.
// - vendor/ engines: cache-first, stored the first time a tool needs them (versioned cache).
// tests/unit-sw.mjs fails if a js/ file is missing from APP — keep the list complete.
const VERSION = 'filebox-app-v23';
// bump VENDOR whenever `npm run vendor` output changes (engines, fonts, the fontkit patch)
const VENDOR = 'filebox-vendor-v5';
const APP = [
  './', 'index.html', 'app.css', 'manifest.webmanifest', 'icon.svg',
  'assets/marble.webp', 'js/theme.js',
  'js/app.js', 'js/i18n.js', 'js/i18n-en.js', 'js/core/pii.js', 'js/lib/ocr.js', 'js/ops/privacy.js', 'js/lib/office.js', 'js/ops/office.js', 'js/core/subs.js', 'js/core/xlsx.js', 'js/core/tables.js', 'js/core/docwrite.js', 'js/core/pdfdoc.js', 'js/core/tarwrite.js', 'js/core/stitch.js', 'js/lib/bgremove.js', 'js/lib/engines.js', 'js/workers/bgremove.worker.js', 'js/core/gif.js', 'js/lib/gif.js', 'js/workers/gif.worker.js', 'js/lib/viewer.js', 'js/lib/ffmpeg.js', 'js/lib/webcodecs.js', 'js/ops/media.js', 'js/ops/video.js', 'js/core/video.js', 'js/core/ocrprep.js', 'js/core/paddle.js', 'js/workers/paddleocr.worker.js', 'js/lib/trimmer.js', 'js/recipes.js', 'js/ops/tidy.js', 'js/ops/transfer.js', 'js/lib/transfer.js', 'js/lib/nostr.js', 'js/core/diff.js', 'js/core/dupes.js',
  'js/core/aes.js',
  'js/core/alz.js',
  'js/core/archive.js',
  'js/core/azo.js',
  'js/core/bytes.js',
  'js/core/bzip2.js',
  'js/core/cfb.js',
  'js/core/detect.js',
  'js/core/egg.js',
  'js/core/imgmeta.js',
  'js/core/lea.js',
  'js/core/lzma.js',
  'js/core/names.js',
  'js/core/pdfops.js',
  'js/core/pdfshrink.js',
  'js/lib/pdfshrink-client.js',
  'js/workers/pdfshrink.worker.js', 'js/workers/rhwp.worker.js', 'js/lib/rhwp-client.js', 'js/lib/inflate-pool.js', 'js/workers/inflate.worker.js', 'js/core/svgpdf.js',
  'js/core/qpdf-run.js',
  'js/core/risk.js',
  'js/core/scan.js',
  'js/core/sevenzip-engine.js',
  'js/core/tar.js',
  'js/core/textpdf.js',
  'js/core/volumes.js',
  'js/core/zip.js',
  'js/lib/alzip-client.js',
  'js/lib/hwp-client.js',
  'js/lib/images.js',
  'js/lib/pdfjs.js',
  'js/lib/qpdf-client.js',
  'js/lib/sevenzip-client.js',
  'js/lib/worker-rpc.js',
  'js/ops/archive.js',
  'js/ops/basic.js',
  'js/ops/docs.js',
  'js/ops/images.js',
  'js/ops/index.js',
  'js/ops/pdf.js',
  'js/ops/registry.js',
  'js/py/hwp_fast.py',
  'js/ui.js',
  'js/workers/alzip.worker.js',
  'js/workers/hwp.worker.js',
  'js/workers/qpdf.worker.js',
  'js/workers/sevenzip.worker.js',
];
// Small vendor files the page needs offline from the start: the interface fonts, and fflate (ZIP workers, v9.3).
const PRECACHE = ['vendor/fonts/Pretendard-Regular.woff2', 'vendor/fonts/Pretendard-SemiBold.woff2', 'vendor/fonts/Pretendard-Bold.woff2', 'vendor/fflate/fflate.js'];
// Big engines (7-Zip, Pyodide, PDF fonts …) are cached the first time a tool uses them.

self.addEventListener('install', e => {
  e.waitUntil(Promise.all([
    caches.open(VERSION).then(c => c.addAll(APP)),
    caches.open(VENDOR).then(c => c.addAll(PRECACHE)),
  ]).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k.startsWith('filebox-') && k !== VERSION && k !== VENDOR).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});
// v10: pages are served cross-origin isolated (COOP + COEP), which the Office engine (threads, SharedArrayBuffer)
// needs. A static host cannot send these headers, so the worker adds them to everything it serves: pages, and also
// worker scripts (an isolated page only starts a worker whose own response carries COEP). Everything the app
// loads is same-origin, so require-corp blocks nothing.
function isolate(res) {
  if (!res || res.type === 'opaque' || res.type === 'error' || !res.status) return res;
  const h = new Headers(res.headers);
  h.set('Cross-Origin-Opener-Policy', 'same-origin');
  h.set('Cross-Origin-Embedder-Policy', 'require-corp');
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}
self.addEventListener('fetch', e => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin) return;
  // the transfer server's API (rooms, live events, relayed files) is never cached
  if (url.pathname.startsWith(new URL('api/', self.registration.scope).pathname)) return;
  if (url.pathname.includes('/vendor/')) {
    e.respondWith(caches.match(req).then(hit => hit || fetch(req).then(res => {
      if (res.status === 200) { const copy = res.clone(); caches.open(VENDOR).then(c => c.put(req, copy)); }
      return res;
    })).then(isolate));
    return;
  }
  e.respondWith(fetch(req).then(res => {
    if (res.status === 200) { const copy = res.clone(); caches.open(VERSION).then(c => c.put(req, copy)); }
    return isolate(res);
  }).catch(async () => {
    const hit = await caches.match(req, { ignoreSearch: true });
    if (hit) return isolate(hit);
    if (req.mode === 'navigate') return isolate(await caches.match('index.html'));
    return Response.error();
  }));
});
