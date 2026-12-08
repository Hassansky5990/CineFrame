/* CineFrame shell service worker.
   Strategy: stale-while-revalidate for app-shell navigations only.
   - First load: network as usual; the shell document is cached on install.
   - Later loads on flaky/offline networks: the shell is served instantly
     from cache and refreshed in the background for the next visit.
   - A cached shell is only trusted when it carries the current build marker,
     so a truncated or stale response can never be served as "the app".
   - TMDB, provider embeds, Supabase and every cross-origin request are
     never intercepted. Non-navigation requests pass through untouched. */
const CACHE = 'cineframe-shell-v31';
const IMAGES = 'cineframe-images-v1';
// Kept in sync with <meta name="cf-shell"> in index.html. If the marker is
// missing, the cached document is from another build and must not be served.
const MARKER = 'cf-shell-v31';

async function cachedShellIsCurrent(cache) {
  try {
    const response =
      (await cache.match('./', { ignoreSearch: true })) ||
      (await cache.match('index.html', { ignoreSearch: true }));
    if (!response) return false;
    return (await response.clone().text()).includes(MARKER);
  } catch (_) {
    return false;
  }
}

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    try {
      await cache.addAll(['./', 'index.html']);
    } catch (error) {
      // A partial cache is fine: the fetch handler revalidates on the fly.
      try { await cache.add('./'); } catch (_) {}
    }
    // A deploy can be mid-flight during install; try once more before
    // declaring this cache usable.
    if (!(await cachedShellIsCurrent(cache))) {
      try { await cache.add('./'); } catch (_) {}
    }
    // PWA install assets: best-effort precache so the installed app can
    // cold-start with its icon and manifest even with no connection.
    ['manifest.webmanifest', 'icon-192.png', 'icon-512.png'].forEach((file) => {
      cache.add(file).catch(() => {});
    });
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    // Verify this version actually cached the CURRENT shell before deleting
    // the old caches — never wipe the last-known-good shell, and never
    // reload users into a shell from a different build.
    const cache = await caches.open(CACHE);
    const healthy = await cachedShellIsCurrent(cache);

    const keys = await caches.keys();
    const oldKeys = keys.filter((key) => key !== CACHE && key !== IMAGES);
    const isUpgrade = oldKeys.some((key) => key.indexOf('cineframe-shell-') === 0);

    if (healthy) {
      await Promise.all(oldKeys.map((key) => caches.delete(key)));
    } else {
      console.warn('[sw] shell cache is not the current build; keeping older shells');
    }
    await self.clients.claim();

    // Reload open tabs only on a genuine upgrade with a verified cache.
    // Never on first install, never into an unverified shell.
    if (healthy && isUpgrade) {
      const windows = await self.clients.matchAll({ type: 'window' });
      windows.forEach((client) => {
        try { client.navigate(client.url).catch(() => {}); } catch (_) {}
      });
    }
  })());
});

self.addEventListener('fetch', (event) => {
  const request = event.request;

  // Posters, backdrops and trailer thumbnails come from immutable product
  // origins. Cache-first with a hard cap so shelves are instant on repeat
  // visits and poor networks.
  const imageOrigin = new URL(request.url).origin;
  if (request.method === 'GET' && (imageOrigin === 'https://image.tmdb.org' || imageOrigin === 'https://img.youtube.com')) {
    event.respondWith((async () => {
      const cache = await caches.open(IMAGES);
      const cached = await cache.match(request);
      if (cached) return cached;
      try {
        const fresh = await fetch(request);
        if (fresh && fresh.ok) {
          cache.put(request, fresh.clone()).catch(() => {});
          // Only enumerate the cache once it clearly exceeds the budget, then
          // trim back to it. Enumerating after every image is needless work
          // on the service worker during a scroll.
          const keys = await cache.keys();
          if (keys.length > 220) {
            keys.slice(0, keys.length - 200).forEach((key) => cache.delete(key).catch(() => {}));
          }
        }
        return fresh;
      } catch (_) {
        return cached || Response.error();
      }
    })());
    return;
  }

  // App documents only: never touch API calls, media segments or embeds.
  if (request.mode !== 'navigate') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // Shell caching covers only the app document itself. Anything else loads
  // from the network untouched so it can never be answered with the shell.
  const shellUrl = new URL('./', self.registration.scope);
  const path = url.pathname.replace(/\/+$/, '');
  const shellPath = shellUrl.pathname.replace(/\/+$/, '');
  const isShell = path === shellPath
    || path === (shellPath + '/index.html')
    || path === '/index.html';
  if (!isShell) return;

  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const candidate =
      await cache.match(request, { ignoreSearch: true }) ||
      await cache.match('./', { ignoreSearch: true });

    // Only serve a cached document that carries this build's marker. A stale
    // or truncated document would otherwise render as a permanently blank
    // splash screen with dead JavaScript.
    let cached = null;
    if (candidate) {
      try {
        if ((await candidate.clone().text()).includes(MARKER)) cached = candidate;
      } catch (_) { cached = null; }
    }

    // Only cache clean, successful, CURRENT responses — never error pages,
    // opaque redirects or a previous build, which would poison the shell.
    const refresh = fetch(request, { cache: 'no-store' }).then(async (response) => {
      if (response && response.ok) {
        try {
          const text = await response.clone().text();
          if (text.includes(MARKER)) {
            const shellHref = new URL('./', self.registration.scope).href;
            cache.put(shellHref, response.clone()).catch(() => {});
          }
        } catch (_) {}
      }
      return response;
    }).catch(() => null);

    // Serve instantly from a verified cache; keep the network refresh running.
    if (cached) {
      event.waitUntil(refresh);
      return cached;
    }
    const fresh = await refresh;
    return fresh || candidate || Response.error();
  })());
});
