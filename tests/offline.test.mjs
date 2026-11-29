// js/offline.js (the page's side of offline play) without a browser: the browser's globals are stand-ins.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { boot, removeOffline, saveForOffline } from '../js/offline.js';

const BASE = 'https://example.test/polyomino-panel/';
const abs = u => new URL(u, BASE).href;
const settle = () => new Promise(resolve => setImmediate(resolve));

// A browser with a few apps' workers on one origin. `net` holds the files that can be fetched.
function browser({ stored = null, query = '', installs = true, shell = true, cached = [], net = [], onFetch = () => {} } = {}) {
  const reg = scope => ({ scope, gone: false, async unregister() { this.gone = true; return true; } });
  const regs = ['https://example.test/', 'https://example.test/other-app/', BASE, 'https://example.test/polyomino-panel-2/'].map(reg);
  const stores = new Map([['pp-shell-v2', new Set()], ['pp-data-v1', new Set(cached.map(abs))], ['msb-shell', new Set()]]);
  const settings = new Map(stored === null ? [] : [['pp_offline', stored]]);
  const fetched = [], online = new Set(net.map(abs)), registered = [], loadHandlers = [];
  const worker = {
    state: 'installing', handlers: [], addEventListener(_, fn) { this.handlers.push(fn); },
    postMessage: (message, [port]) => { assert.equal(message, 'ensure-shell'); port.postMessage(shell); port.close(); },
  };
  const globals = {
    location: new URL(`${BASE}index.html${query}`),
    localStorage: { getItem: k => settings.get(k) ?? null, setItem: (k, v) => settings.set(k, v) },
    window: { addEventListener: (type, fn) => { if (type === 'load') loadHandlers.push(fn); } },
    navigator: { serviceWorker: {
      getRegistrations: async () => regs,
      register: async url => {
        registered.push(url);
        setImmediate(() => { worker.state = installs ? 'activated' : 'redundant'; worker.handlers.forEach(fn => fn()); });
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
          add: async url => { fetched.push(url); onFetch(url, stores); if (!online.has(abs(url))) throw new TypeError('Failed to fetch'); s.add(abs(url)); },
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
