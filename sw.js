// Minimal offline app-shell cache. API calls (cross-origin) are never cached.
const CACHE = 'handy-remote-v3';
const SHELL = ['./', 'index.html', 'style.css', 'config.js', 'manifest.webmanifest', 'js/app.js', 'js/api.js', 'js/loops.js', 'js/mover.js',
  'icons/icon-192.png', 'icons/icon-512.png', 'icons/apple-touch-icon.png'];
self.addEventListener('install', (e) => { e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting())); });
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== location.origin) return;
  // network-first so updates show up; fall back to cache when offline
  e.respondWith(fetch(req).then((res) => {
    const copy = res.clone(); caches.open(CACHE).then((c) => c.put(req, copy)); return res;
  }).catch(() => caches.match(req).then((m) => m || caches.match('index.html'))));
});
