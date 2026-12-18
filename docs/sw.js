// Service worker for the Kanojo x Kanojo x Kanojo UMD Video PWA.
// App shell, RCO textures, icons and the wasm decoder are cached so the menus
// and shell work offline. Media under /media/ is intentionally NOT intercepted:
// video seeking needs HTTP Range requests and the clips are large, so they are
// streamed from the host (or the local extraction folder).

const VERSION = 'knj-umd-v6';
const SHELL = [
  './',
  './index.html',
  './style.css',
  './app.js',
  './scene-data.js',
  './atrac.js',
  './store.js',
  './manifest.json',
  './icons/icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
  './wasm/knj_atrac.wasm',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(VERSION).then(async (cache) => {
      // Some optional assets may not exist in a fresh checkout; cache what we can.
      await Promise.allSettled(SHELL.map((url) => cache.add(new Request(url, { cache: 'reload' }))));
      self.skipWaiting();
    })
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  // Local Network Access (LAN / loopback) targets must bypass the service
  // worker so Chromium can show the LNA permission prompt and handle Range
  // requests directly, like pwa-player does.
  const host = url.hostname;
  const isLocalHost =
    host === 'localhost' || host === '127.0.0.1' || host.startsWith('192.168.') ||
    host.startsWith('10.') || host.endsWith('.local') || host.endsWith('.lan') ||
    host.endsWith('.internal') || host.startsWith('fe80:') || host.startsWith('fc') ||
    host.startsWith('fd');
  if (isLocalHost) return;
  // Never intercept media streams: Range requests must reach the server.
  if (url.pathname.includes('/media/')) return;

  // Catalog: network-first so a rebuild is picked up, falling back to cache.
  if (url.pathname.endsWith('/catalog.json')) {
    event.respondWith(
      fetch(req).then((res) => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(VERSION).then((c) => c.put(req, copy)).catch(() => {});
        }
        return res;
      }).catch(() => caches.match(req))
    );
    return;
  }

  // Navigation: serve cached shell when offline.
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req).catch(() => caches.match('./index.html'))
    );
    return;
  }

  // App shell / textures / wasm: cache-first with background refresh.
  event.respondWith(
    caches.match(req).then((cached) => {
      const network = fetch(req).then((res) => {
        if (res && res.ok && (res.type === 'basic' || res.type === 'default')) {
          const copy = res.clone();
          caches.open(VERSION).then((c) => c.put(req, copy)).catch(() => {});
        }
        return res;
      }).catch(() => cached);
      return cached || network;
    })
  );
});
