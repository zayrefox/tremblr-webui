/*
 * Service worker: makes Milk Extraction Controls installable and usable offline.
 * Strategy: network first (so deploys show up on the next load), cache as fallback.
 * Bump CACHE when the app-shell list changes.
 */
const CACHE = 'stroker-watch-v18';
const SHELL = [
  './',
  'index.html',
  'css/app.css?v=17',
  'js/protocol.js?v=17',
  'js/transport.js?v=17',
  'js/controller.js?v=17',
  'js/patterns.js?v=17',
  'js/chart.js?v=17',
  'js/app.js?v=17',
  'manifest.webmanifest',
  'icons/favicon.svg?v=2',
  'icons/icon.svg?v=2',
  'icons/icon-192.png?v=2',
  'icons/icon-512.png?v=2',
];

self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k.startsWith('stroker-watch-') && k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return;
  event.respondWith((async () => {
    try {
      // no-cache: revalidate with the server (a cheap 304 when unchanged). GitHub Pages sends
      // max-age=600, which would otherwise let the browser serve a 10-minute-old index.html.
      const res = await fetch(req, { cache: 'no-cache' });
      if (res.ok && res.type === 'basic') {
        const copy = res.clone();
        caches.open(CACHE).then(c => c.put(req, copy)).catch(() => {});
      }
      return res;
    } catch (err) {
      const cached = await caches.match(req, { ignoreSearch: true });
      if (cached) return cached;
      if (req.mode === 'navigate') {
        const shell = await caches.match('index.html');
        if (shell) return shell;
      }
      throw err;
    }
  })());
});
