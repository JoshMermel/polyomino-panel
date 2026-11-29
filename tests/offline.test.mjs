// js/offline.js (the page's side of offline play) without a browser: the browser's globals are stand-ins.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { boot, removeOffline, saveForOffline } from '../js/offline.js';

const BASE = 'https://example.test/polyomino-panel/';
const abs = u => new URL(u, BASE).href;
const settle = () => new Promise(resolve => setImmediate(resolve));
// a few turns of the microtask queue: enough to reach register(), too soon for the stand-in worker to finish installing
const registerCalled = async b => { for (let i = 0; i < 100 && !b.registered.length; i++) await null; assert.equal(b.registered.length, 1); };

// A browser with a few apps' workers on one origin. `net` holds the files that can be fetched; `installs` says whether the
// worker installs (a list: for each register() call in turn).
function browser({ stored = null, query = '', installs = true, shell = true, cached = [], net = [], onFetch = () => {}, onRegister = () => {} } = {}) {
  const reg = scope => ({ scope, gone: false, async unregister() { this.gone = true; return true; } });
  const regs = ['https://example.test/', 'https://example.test/other-app/', BASE, 'https://example.test/polyomino-panel-2/'].map(reg);
  const stores = new Map([['pp-shell-v2', new Set()], ['pp-data-v1', new Set(cached.map(abs))], ['msb-shell', new Set()]]);
  const settings = new Map(stored === null ? [] : [['pp_offline', stored]]);
  const fetched = [], online = new Set(net.map(abs)), registered = [], loadHandlers = [];
  const newWorker = () => ({
    state: 'installing', handlers: [], addEventListener(_, fn) { this.handlers.push(fn); },
    postMessage: (message, [port]) => { assert.equal(message, 'ensure-shell'); port.postMessage(shell); port.close(); },
  });
  const globals = {
    location: new URL(`${BASE}index.html${query}`),
    localStorage: { getItem: k => settings.get(k) ?? null, setItem: (k, v) => settings.set(k, v) },
    window: { addEventListener: (type, fn) => { if (type === 'load') loadHandlers.push(fn); } },
    navigator: { serviceWorker: {
      getRegistrations: async () => regs,
      register: async url => {
        registered.push(url);
        onRegister(stores);
        const worker = newWorker(), ok = [installs].flat()[registered.length - 1] ?? installs;
        setImmediate(() => { worker.state = ok ? 'activated' : 'redundant'; worker.handlers.forEach(fn => fn()); });
        return { installing: worker };
      },
    } },
    caches: {
      keys: async () => [...stores.keys()],
      delete: async name => stores.delete(name),
      open: async name => {
        if (!stores.has(name)) stores.set(name, new Set());
        const s = stores.get(name);
        return {
          match: async url => (s.has(abs(url)) ? {} : undefined),
          add: async url => { fetched.push(url); await onFetch(url, stores); if (!online.has(abs(url))) throw new TypeError('Failed to fetch'); s.add(abs(url)); },
        };
      },
    },
  };
  for (const [name, value] of Object.entries(globals)) Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  return { regs, stores, settings, fetched, registered, load: () => loadHandlers.forEach(fn => fn()), removed: () => regs.filter(r => r.gone).map(r => r.scope) };
}

test('offline: switched off, page load removes only this app\'s worker and caches', async () => {
  const b = browser();
  boot();
  await settle();
  assert.deepEqual(b.removed(), [BASE]);
  assert.deepEqual([...b.stores.keys()], ['msb-shell']);
  assert.deepEqual(b.registered, []);
});

test('offline: ?sw=on and ?sw=off flip the stored setting', async () => {
  const on = browser({ query: '?sw=on' });
  boot();
  on.load();
  await settle();
  assert.equal(on.settings.get('pp_offline'), '1');
  assert.deepEqual([on.registered, on.removed()], [['sw.js'], []]);
  const off = browser({ stored: '1', query: '?sw=off' });
  boot();
  await settle();
  assert.equal(off.settings.get('pp_offline'), '0');
  assert.deepEqual(off.removed(), [BASE]);
});

test('offline: only offline.js touches the other workers\' list, and it filters by scope', async () => {
  const b = browser({ stored: '1' });
  await removeOffline();
  assert.deepEqual(b.removed(), [BASE]);
  const root = new URL('../', import.meta.url);
  const sources = ['index.html', 'sw.js', ...readdirSync(new URL('js/', root)).filter(f => f !== 'offline.js').map(f => `js/${f}`)];
  for (const f of sources) assert.ok(!readFileSync(new URL(f, root), 'utf8').includes('serviceWorker.getRegistrations'), `${f} lists workers`);
});

test('offline: saving fetches only what is missing and reports what is really there', async () => {
  const files = ['data/manifest.json', 'data/a.csv', 'data/b.csv'];
  const b = browser({ stored: '1', cached: ['data/a.csv'], net: ['data/manifest.json', 'data/b.csv'] });
  assert.deepEqual(await saveForOffline(files), { total: 3, missing: 0 });
  assert.deepEqual(b.fetched, ['data/manifest.json', 'data/b.csv']);
  const partial = browser({ stored: '1', net: ['data/manifest.json'] });
  assert.deepEqual(await saveForOffline(files), { total: 3, missing: 2 });
  assert.deepEqual(partial.registered, ['sw.js']);
});

test('offline: the report is of what is in the cache at the end, not of what was fetched', async () => {
  browser({ stored: '1', net: ['data/a.csv', 'data/b.csv'], onFetch: (url, stores) => { if (url === 'data/b.csv') stores.get('pp-data-v1').clear(); } });
  assert.deepEqual(await saveForOffline(['data/a.csv', 'data/b.csv']), { total: 2, missing: 1 });
});

test('offline: saving fails if the worker does not install or the app is not cached', async () => {
  browser({ stored: '1', installs: false });
  await assert.rejects(saveForOffline(['data/a.csv']), /did not install/);
  browser({ stored: '1', shell: false, net: ['data/a.csv'] });
  await assert.rejects(saveForOffline(['data/a.csv']), /not in the cache/);
});

test('offline: switched off while saving, nothing is left behind', async () => {
  const b = browser({ stored: '1', net: ['data/a.csv'] });
  const saving = saveForOffline(['data/a.csv']);
  b.settings.set('pp_offline', '0');
  assert.equal(await saving, null);
  assert.deepEqual([...b.stores.keys()], ['msb-shell']);
  assert.deepEqual(b.removed(), [BASE]);
});

// Offline play switched off and on again from Settings (what js/main.js calls), while a save is held at its first download.
function heldSave() {
  const gates = [];
  const b = browser({ stored: '1', net: ['data/a.csv', 'data/b.csv'], onFetch: () => new Promise(release => gates.push(release)) });
  const toggle = async on => { b.settings.set('pp_offline', on ? '1' : '0'); if (!on) await removeOffline(); };
  const held = async () => { for (let i = 0; i < 100 && !gates.length; i++) await settle(); assert.ok(gates.length, 'no download is waiting'); };
  const release = async () => { await held(); gates.shift()(); };
  return { b, held, toggle, release };
}

test('offline: an abandoned save stops downloading', async () => {
  const { b, held, toggle, release } = heldSave();
  const first = saveForOffline(['data/a.csv', 'data/b.csv']);
  await held();
  await toggle(false);
  await release();
  assert.equal(await first, null);
  assert.deepEqual(b.fetched, ['data/a.csv']);
  assert.deepEqual([...b.stores.keys()], ['msb-shell']);
});

test('offline: off and on again while saving starts a new save, which the old one leaves alone', async () => {
  const files = ['data/a.csv', 'data/b.csv'];
  const { b, held, toggle, release } = heldSave();
  const first = saveForOffline(files);
  await held();
  await toggle(false);
  await toggle(true);
  const second = saveForOffline(files);
  assert.notEqual(second, first);
  await release();                                          // the old save's download
  assert.equal(await first, null);
  assert.equal(saveForOffline(files), second);              // the old save ending did not forget the new one
  await release();                                          // the new save's two downloads
  await release();
  assert.deepEqual(await second, { total: 2, missing: 0 });
  assert.deepEqual(b.registered, ['sw.js', 'sw.js']);
  assert.deepEqual(files.map(f => b.stores.get('pp-data-v1').has(abs(f))), [true, true]);
});

test('offline: an abandoned save that fails stays quiet', async () => {
  const failing = browser({ stored: '1', installs: false });
  const off = saveForOffline(['data/a.csv']);
  await registerCalled(failing);
  await removeOffline();
  assert.equal(await off, null);
  const b = browser({ stored: '1', installs: [false, true], net: ['data/a.csv'] });
  const first = saveForOffline(['data/a.csv']);
  await registerCalled(b);                                  // its worker is installing
  await removeOffline();                                    // off ...
  const second = saveForOffline(['data/a.csv']);            // ... and on again
  assert.equal(await first, null);
  assert.deepEqual(await second, { total: 1, missing: 0 });
  assert.equal(b.registered.length, 2);
});

test('offline: a save begun while a removal is under way waits for it', async () => {
  let atRegister;
  browser({ stored: '1', net: ['data/a.csv'], onRegister: stores => { atRegister = [...stores.keys()]; } });
  const removal = removeOffline();                          // not waited for
  assert.deepEqual(await saveForOffline(['data/a.csv']), { total: 1, missing: 0 });
  assert.deepEqual(atRegister, ['msb-shell']);              // the removal was over before the worker was registered
  await removal;
});

test('offline: a save abandoned before it starts registers nothing', async () => {
  const b = browser({ stored: '1' });
  const saving = saveForOffline(['data/a.csv']);
  await removeOffline();
  assert.equal(await saving, null);
  assert.deepEqual(b.registered, []);
});
