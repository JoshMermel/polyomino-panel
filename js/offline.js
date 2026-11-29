// Offline play (opt-in: Settings, or visit with ?sw=on / ?sw=off): everything that registers or removes the service worker
// (sw.js) and saves the puzzle books for it. index.html calls boot() from its own script, so ?sw=off still works if the
// rest of the app is broken.

const KEY = 'pp_offline';
const DATA_CACHE = 'pp-data-v1';     // the same name as in sw.js

export const offlineSupported = () => 'serviceWorker' in navigator && typeof caches !== 'undefined';
export function offlineIsOn() { try { return localStorage.getItem(KEY) === '1'; } catch { return false; } }
export function setOfflineOn(on) { try { localStorage.setItem(KEY, on ? '1' : '0'); } catch { /* storage unavailable: stay online-only */ } }

// Runs on every page load. On: register the worker. Off: remove any left from an earlier visit, so the app is fetched fresh.
export function boot() {
  const asked = new URLSearchParams(location.search).get('sw');
  if (asked === 'on' || asked === 'off') setOfflineOn(asked === 'on');
  if (!offlineSupported()) return;
  if (offlineIsOn()) window.addEventListener('load', () => navigator.serviceWorker.register('sw.js').catch(err => console.warn('Service worker registration failed:', err)));
  else removeOffline().catch(err => console.warn('Could not remove the offline copy:', err));
}

// Remove this app's worker and caches, and nothing else: the origin is shared with other apps, and getRegistrations() lists
// all of their workers too.
export async function removeOffline() {
  const own = new URL('./', location.href).href;
  const regs = await navigator.serviceWorker.getRegistrations();
  await Promise.all(regs.filter(r => r.scope === own).map(r => r.unregister()));
  const keys = await caches.keys();
  await Promise.all(keys.filter(k => k.startsWith('pp-')).map(k => caches.delete(k)));
}

// Resolves once the registration has an active worker; rejects if its install fails (sw.js installs all of the app or none).
function activated(reg) {
  if (reg.active) return Promise.resolve();
  const worker = reg.installing ?? reg.waiting;
  return new Promise((resolve, reject) => {
    const check = () => {
      if (worker.state === 'activated') resolve();
      else if (worker.state === 'redundant') reject(new Error('the service worker did not install'));
    };
    if (!worker) { reject(new Error('there is no service worker')); return; }
    worker.addEventListener('statechange', check);
    check();
  });
}

// Make sure the app and every file in `files` (the manifest and the books) are on the device, fetching what is missing, and
// report what is really in the cache: { total, missing }. Rejects if the worker can't be set up; resolves to null if offline
// play was turned off meanwhile. The page writes the cache itself, so it need not wait for the worker to take control of it.
let saving = null;
export function saveForOffline(files) {
  saving ??= (async () => {
    const reg = await navigator.serviceWorker.register('sw.js');
    await activated(reg);
    if (!(await caches.match('./index.html'))) throw new Error('the app files are not in the cache');
    const cache = await caches.open(DATA_CACHE);
    const saved = await Promise.all(files.map(async url => {
      try {
        if (!(await cache.match(url))) await cache.add(url);
        return Boolean(await cache.match(url));
      } catch { return false; }                     // offline, or no room: asked again next time
    }));
    if (!offlineIsOn()) { await removeOffline(); return null; }
    return { total: files.length, missing: saved.filter(ok => !ok).length };
  })().finally(() => { saving = null; });
  return saving;
}
