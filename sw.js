// Offline support. App files: network-first (so updates land), falling back to cache.
// vendor/ (big engines): cache-first, stored the first time a tool needs them.
const VERSION = 'filebox-v0';
const SHELL = ['./', 'index.html', 'app.css', 'manifest.webmanifest', 'icon.svg',
  'vendor/fonts/Pretendard-Regular.woff2', 'vendor/fonts/Pretendard-SemiBold.woff2', 'vendor/fonts/Pretendard-Bold.woff2'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(VERSION).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k.startsWith('filebox-') && k !== VERSION && k !== 'filebox-vendor').map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  if (url.pathname.includes('/vendor/')) {
    e.respondWith(caches.open('filebox-vendor').then(async c => {
      const hit = await c.match(e.request);
      if (hit) return hit;
      const res = await fetch(e.request);
      if (res.ok && res.status === 200) c.put(e.request, res.clone());
      return res;
    }));
    return;
  }
  e.respondWith(fetch(e.request).then(res => {
    if (res.ok) { const copy = res.clone(); caches.open(VERSION).then(c => c.put(e.request, copy)); }
    return res;
  }).catch(() => caches.match(e.request, { ignoreSearch: true }).then(r => r || caches.match('index.html'))));
});
