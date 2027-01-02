/*
 * DAWpup service worker - makes the DAW a fully offline PWA.
 *
 * Strategy:
 *  - install: precache the app shell (index.html, offline fallback, manifest, icons).
 *  - fetch: same-origin only.
 *      · navigations: network first, cached shell, then offline.html.
 *      · hashed build assets (/assets/*): cache first (immutable, content-hashed).
 *      · worklets/audio: cache first with background refresh.
 *  - activate: drop caches from older revisions.
 *
 * The audio engine, synths, samplers and export encoders all run locally, so a
 * cached shell is enough to work with the network switched off entirely.
 */

const VERSION = 'dawpup-v1';
const SHELL = `${VERSION}-shell`;
const ASSETS = `${VERSION}-assets`;

const SHELL_URLS = [
  '/',
  '/index.html',
  '/offline.html',
  '/offline.js',
  '/manifest.webmanifest',
  '/favicon.svg',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-maskable-512.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(SHELL);
      // Individual failures must not abort the whole install.
      await Promise.all(
        SHELL_URLS.map(async (url) => {
          try {
            const response = await fetch(new Request(url, { cache: 'reload' }));
            if (response.ok || response.type === 'opaque') await cache.put(url, response.clone());
          } catch {
            /* offline during install: the runtime cache will fill in later */
          }
        }),
      );
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(keys.filter((key) => !key.startsWith(VERSION)).map((key) => caches.delete(key)));
      if (self.registration.navigationPreload) {
        try {
          await self.registration.navigationPreload.disable();
        } catch {
          /* not supported */
        }
      }
      await self.clients.claim();
    })(),
  );
});

async function fromCache(cacheName, request) {
  const cache = await caches.open(cacheName);
  const hit = await cache.match(request, { ignoreSearch: false });
  return hit ?? null;
}

async function cacheFirst(cacheName, request) {
  const cached = await fromCache(cacheName, request).catch(() => null);
  if (cached) return cached;
  try {
    const response = await fetch(request);
    if (response.ok && request.method === 'GET') {
      const cache = await caches.open(cacheName).catch(() => null);
      cache?.put(request, response.clone()).catch(() => {});
    }
    return response;
  } catch {
    // Hashed assets are immutable: a miss while offline is a real 504, not a
    // rejected respondWith promise.
    return new Response('Offline', {
      status: 504,
      statusText: 'Offline',
      headers: { 'Content-Type': 'text/plain' },
    });
  }
}

async function staleWhileRevalidate(cacheName, request) {
  const cached = await fromCache(cacheName, request);
  const network = fetch(request)
    .then(async (response) => {
      if (response.ok && request.method === 'GET') {
        const cache = await caches.open(cacheName);
        await cache.put(request, response.clone());
      }
      return response;
    })
    .catch(() => null);
  // Never resolve respondWith with Response.error(): that surfaces as
  // "network error response" in the console. A plain 504 is an ordinary
  // response the page can handle.
  return (
    cached ??
    (await network) ??
    new Response('Offline', {
      status: 504,
      statusText: 'Offline',
      headers: { 'Content-Type': 'text/plain' },
    })
  );
}

/**
 * Document requests are navigations even when `mode` is not "navigate": Chrome's
 * prefetch/prerender and some reload paths send them with `destination:
 * "document"` and an HTML Accept header. Routing those through the shell
 * fallback is what keeps `?theme=light` and friends working offline.
 */
function isDocumentRequest(request) {
  if (request.mode === 'navigate') return true;
  if (request.destination === 'document') return true;
  const accept = request.headers.get('accept') ?? '';
  return accept.includes('text/html');
}

/** Cached shell, in preference order; null when nothing is cached yet. */
async function shellFallback() {
  for (const url of ['/index.html', '/', '/offline.html']) {
    try {
      const hit = await fromCache(SHELL, url);
      if (hit) return hit;
    } catch {
      /* cache unavailable: try the next entry */
    }
  }
  return null;
}

async function handleNavigation(request) {
  try {
    const response = await fetch(request);
    if (response.ok) {
      try {
        // Only the app shell may overwrite the cached shell; other same-origin
        // navigations (manifest, redirects, data files) must not.
        const path = new URL(request.url).pathname;
        if (path === '/' || path === '/index.html') {
          const cache = await caches.open(SHELL);
          await cache.put('/index.html', response.clone());
        }
      } catch {
        /* cache write is best-effort; the response is still usable */
      }
    }
    return response;
  } catch {
    return (
      (await shellFallback()) ??
      new Response('DAWpup is offline and the shell is not cached yet.', {
        status: 503,
        statusText: 'Offline',
        headers: { 'Content-Type': 'text/plain' },
      })
    );
  }
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;

  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }
  // Never proxy other origins (and never cache opaque third-party responses).
  if (url.origin !== self.location.origin) return;
  // Range requests (audio scrubbing) go straight to the network.
  if (request.headers.has('range')) return;
  // The worker script itself is always network-only so updates are seen.
  if (url.pathname === '/sw.js') return;

  if (isDocumentRequest(request)) {
    event.respondWith(handleNavigation(request));
    return;
  }

  if (url.pathname.startsWith('/assets/')) {
    event.respondWith(cacheFirst(ASSETS, request));
    return;
  }

  event.respondWith(staleWhileRevalidate(SHELL, request));
});

self.addEventListener('message', (event) => {
  const data = event.data;
  if (!data || typeof data !== 'object') return;
  if (data.type === 'skip-waiting') {
    void self.skipWaiting();
  } else if (data.type === 'version') {
    event.source?.postMessage?.({ type: 'version', version: VERSION });
  }
});
