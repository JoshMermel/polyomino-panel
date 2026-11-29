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

let saving = null;                     // the save in progress (saveForOffline), shared by everyone who asks while it runs
let removals = 0;                      // a save that was begun before a removal is abandoned
let removing = Promise.resolve();      // the latest removal: a new save waits for it to finish

export function removeOffline() {
  removals++;
  saving = null;
  return (removing = removeOwn());
}

// Remove this app's worker and caches, and nothing else: the origin is shared with other apps, and getRegistrations() lists
// all of their workers too.
async function removeOwn() {
  const own = new URL('./', location.href).href;
  const regs = await navigator.serviceWorker.getRegistrations();
  await Promise.all(regs.filter(r => r.scope === own).map(r => r.unregister()));
  const keys = await caches.keys();
  await Promise.all(keys.filter(k => k.startsWith('pp-')).map(k => caches.delete(k)));
}

// Resolves to the registration's active worker, once it has one; rejects if its install fails (sw.js installs all of the
// app or none).
function activated(reg) {
  if (reg.active) return Promise.resolve(reg.active);
  const worker = reg.installing ?? reg.waiting;
  return new Promise((resolve, reject) => {
    const check = () => {
      if (worker.state === 'activated') resolve(worker);
      else if (worker.state === 'redundant') reject(new Error('the service worker did not install'));
    };
    if (!worker) { reject(new Error('there is no service worker')); return; }
    worker.addEventListener('statechange', check);
    check();
  });
}

// Ask the worker to make sure the whole app is in the cache (it knows the list of files).
function ensureShell(worker, patience = 30000) {
  return new Promise((resolve, reject) => {
    const { port1, port2 } = new MessageChannel();
    const done = ok => { clearTimeout(timer); port1.close(); if (ok) resolve(); else reject(new Error('the app files are not in the cache')); };
    const timer = setTimeout(done, patience, false);
    port1.onmessage = event => done(event.data);
    worker.postMessage('ensure-shell', [port2]);
  });
}

// One save: register the worker, then fetch whatever isn't cached yet. The page writes the cache itself, so it need not
// wait for the worker to take control of it.
async function save(files, abandoned) {
  await removing.catch(() => {});                    // one still under way would take the new worker with it
  if (abandoned()) return null;
  const reg = await navigator.serviceWorker.register('sw.js');
  await ensureShell(await activated(reg));
  const cache = await caches.open(DATA_CACHE);
  for (const url of files) {                         // one at a time: asked for all at once, a small server refuses some
    if (abandoned()) return null;
    try {
      if (!(await cache.match(url))) await cache.add(url);
    } catch { /* offline, or no room: asked again next time */ }
  }
  // counted afresh at the end: the cache may have been emptied while it was being filled
  const after = await caches.open(DATA_CACHE);
  const found = await Promise.all(files.map(url => after.match(url)));
  return { total: files.length, missing: found.filter(hit => !hit).length };
}

// Make sure the app and every file in `files` (the manifest and the books) are on the device, and report what is really in
// the cache: { total, missing }. Rejects if the worker can't be set up.
// A save is abandoned when offline play is turned off, or removed (even if it is on again by now: that is a new save's job).
// An abandoned save stops downloading and resolves to null, whatever else happens to it.
export function saveForOffline(files) {
  if (saving) return saving;
  const begun = removals;
  const abandoned = () => removals !== begun || !offlineIsOn();
  const run = (async () => {
    let report;
    try {
      report = await save(files, abandoned);
    } catch (err) {
      if (!abandoned()) throw err;
    }
    if (!abandoned()) return report;
    if (!offlineIsOn()) await removeOffline();       // still off: clear away whatever this save put back
    return null;
  })().finally(() => { if (saving === run) saving = null; });
  saving = run;
  return run;
}
