/* Hisaab service worker.
 *
 * Deliberately hand-rolled with runtime caching rather than a generated
 * precache manifest: asset filenames are content-hashed by Vite and change
 * every build, so a hardcoded list would go stale silently.
 *
 * Strategy:
 *   navigation  -> network-first, fall back to the cached shell (offline launch,
 *                  or the host answering with an error page)
 *   same-origin -> stale-while-revalidate (instant, self-healing)
 *   everything else (Supabase, Claude) -> straight to network, never cached
 */

const CACHE = 'hisaab-v1';
const SHELL = './index.html';

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE).then((c) => c.add(SHELL)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  if (request.mode === 'navigate') {
    event.respondWith(
      // A share-sheet launch carries the payment text in the query. The page
      // reads it from its own address; the host has no business seeing it.
      fetch(url.search ? url.origin + url.pathname : request)
        .then((res) => {
          if (!res.ok && res.type !== 'opaqueredirect') {
            return caches.match(SHELL).then((shell) => shell || res);
          }
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(SHELL, copy));
          return res;
        })
        .catch(() => caches.match(SHELL))
    );
    return;
  }

  event.respondWith(
    caches.match(request).then((cached) => {
      const network = fetch(request)
        .then((res) => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(CACHE).then((c) => c.put(request, copy));
          }
          return res;
        })
        .catch(() => cached);
      return cached || network;
    })
  );
});
