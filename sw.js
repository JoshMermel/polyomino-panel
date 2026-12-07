// Service worker for offline play (opt-in: Settings -> "Offline play"; see js/offline.js, which registers and removes it).
//
// Same design as multiverse star battle's, two kinds of content:
//  - App shell (HTML/CSS/JS): served instantly from cache. Whenever the page is opened with a
//    connection, the WHOLE shell is re-fetched in the background and written to the cache only
//    if every file succeeded, so the cache never holds a mix of old and new files that call into
//    each other. A fresh deploy therefore shows up on the visit after the one that fetched it.
//    Bump SHELL_CACHE only to force a hard reset (e.g. when the list of files changes).
//  - Puzzle data (data/manifest.json, data/*.csv): independent files, so plain per-file
//    stale-while-revalidate: serve the cached copy, refresh it in the background.
const SHELL_CACHE = 'pp-shell-v3';
const DATA_CACHE = 'pp-data-v1';

const APP_SHELL = [
  './',
  './index.html',
  './style.css',
  './js/main.js',
  './js/logic.js',
  './js/topology.js',
  './js/hex_shapes.js',
  './js/tri_shapes.js',
  './js/cairo_shapes.js',
  './js/rating.js',
  './js/board.js',
  './js/tile-view.js',
  './js/print.js',
  './js/offline.js',
];

const isDataRequest = url => url.pathname.includes('/data/') && !url.pathname.endsWith('/data/tmp.csv');   // tmp.csv: local scratch book, never cached
// Only this app's shell cache is looked in: the origin's other caches belong to other apps (and old pp-shell-* ones
// are on their way out).
const fromShell = (req, opts) => caches.open(SHELL_CACHE).then(cache => cache.match(req, opts));

// Fetch the whole app shell (past the browser's HTTP cache) and write it to the cache only if every file came through.
async function cacheShell() {
  const fetched = await Promise.all(APP_SHELL.map(url =>
    fetch(url, { cache: 'no-store' }).then(res => {
      if (!res.ok) throw new Error(`Bad response (${res.status}) for ${url}`);
      return [url, res];
    })));
  const cache = await caches.open(SHELL_CACHE);
  await Promise.all(fetched.map(([url, res]) => cache.put(url, res)));
}

// A worker that can't get all of the app doesn't install: the previous one, if any, stays, and the browser tries again later.
self.addEventListener('install', event => {
  event.waitUntil(cacheShell().then(() => self.skipWaiting()));
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      // only old *shell* caches are removed: an app update never wipes the cached puzzle books
      .then(keys => Promise.all(keys.filter(k => k.startsWith('pp-shell-') && k !== SHELL_CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

// The page asks (js/offline.js) whether the whole app is cached, and has it fetched if not: the caches can be removed under
// a worker that is still running (offline play switched off, then on again, without a reload), which installs nothing anew.
async function ensureShell() {
  const cache = await caches.open(SHELL_CACHE);
  const have = await Promise.all(APP_SHELL.map(url => cache.match(url)));
  if (have.some(hit => !hit)) await cacheShell();
}

self.addEventListener('message', event => {
  if (event.data !== 'ensure-shell') return;
  const reply = ok => event.ports?.[0]?.postMessage(ok);
  event.waitUntil(ensureShell().then(() => reply(true), () => reply(false)));
});

let shellUpdate = null;
function updateShellAtomically() {
  if (shellUpdate) return shellUpdate;
  shellUpdate = cacheShell()
    .catch(err => console.warn('[sw] shell refresh skipped (staying on the cached version):', err))
    .finally(() => { shellUpdate = null; });
  return shellUpdate;
}

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;       // only our own files

  if (isDataRequest(url)) {
    event.respondWith(caches.open(DATA_CACHE).then(async cache => {
      const cached = await cache.match(req);
      const network = fetch(req)
        .then(res => { if (res && res.ok) cache.put(req, res.clone()); return res; })
        .catch(() => null);
      if (cached) { event.waitUntil(network); return cached; }
      const res = await network;
      if (res) return res;
      throw new Error(`Offline and no cached copy of ${req.url}`);
    }));
    return;
  }

  // Every URL of the app (whatever its ?book=...&puzzle=... query) is the same page, and routing
  // happens in the browser, so a navigation always resolves to the one cached index.html. That
  // also lets a link to a never-visited puzzle open offline.
  if (req.mode === 'navigate') {
    event.waitUntil(updateShellAtomically());
    event.respondWith(fromShell('./index.html').then(cached => cached || fetch(req)));
    return;
  }

  // Anything else goes to the network: stray requests (the favicon), and a shell file missing from the cache, which only
  // a whole-shell refresh writes (writing one file here could mix versions).
  event.respondWith(fromShell(req, { ignoreSearch: true }).then(cached => cached || fetch(req)));
});
