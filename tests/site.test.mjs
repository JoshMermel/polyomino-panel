// The page head and the install / link-preview files it points at: everything referenced exists, with the size it claims.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import vm from 'node:vm';
import { SITE_URL } from '../js/print.js';

const root = new URL('../', import.meta.url);
const read = f => readFileSync(new URL(f, root), 'utf8');
const html = read('index.html');
const attr = (tag, name) => new RegExp(`${name}="([^"]*)"`).exec(tag)?.[1];
const tags = re => [...html.matchAll(re)].map(m => m[0]);

// width and height of a PNG, from its header
function pngSize(file) {
  const b = readFileSync(new URL(file, root));
  assert.equal(b.toString('latin1', 1, 4), 'PNG', `${file} is a PNG`);
  return [b.readUInt32BE(16), b.readUInt32BE(20)];
}

test('site: every file the page head links to exists', () => {
  const links = tags(/<link [^>]*href="[^"]*"[^>]*>/g).map(t => attr(t, 'href')).filter(h => !/^https?:/.test(h));
  assert.ok(links.includes('favicon.svg') && links.includes('manifest.webmanifest') && links.includes('icons/apple-touch-icon.png'));
  for (const href of links) assert.ok(existsSync(new URL(href, root)), `${href} exists`);
  for (const t of tags(/<script [^>]*src="[^"]*"[^>]*>/g)) assert.ok(existsSync(new URL(attr(t, 'src'), root)), `${attr(t, 'src')} exists`);
});

test('site: the link-preview image is a 1200x630 PNG at an absolute address on the site', () => {
  const og = tags(/<meta property="og:image"[^>]*>/g).map(t => attr(t, 'content'))[0];
  assert.ok(og.startsWith(SITE_URL), `og:image ${og} is under ${SITE_URL}`);
  assert.deepEqual(pngSize(og.slice(SITE_URL.length)), [1200, 630]);
  assert.match(html, /<meta property="og:image:width" content="1200">/);
  assert.match(html, /<meta property="og:image:height" content="630">/);
  assert.equal(attr(tags(/<meta property="og:url"[^>]*>/g)[0], 'content'), SITE_URL);
  for (const p of ['og:title', 'og:description']) assert.ok(tags(new RegExp(`<meta property="${p}"[^>]*>`, 'g')).length === 1, `${p} is set once`);
});

test('site: the Home Screen icons are the sizes they say', () => {
  assert.deepEqual(pngSize('icons/apple-touch-icon.png'), [180, 180]);
  const manifest = JSON.parse(read('manifest.webmanifest'));
  assert.ok(manifest.name && manifest.short_name && manifest.start_url && manifest.display === 'standalone');
  assert.ok(manifest.icons.some(i => i.sizes === '192x192') && manifest.icons.some(i => i.sizes === '512x512'));
  for (const i of manifest.icons) assert.deepEqual(pngSize(i.src), i.sizes.split('x').map(Number), `${i.src} is ${i.sizes}`);
});

test('site: the theme color is set in the head, and by both scripts that change the theme', () => {
  assert.ok(tags(/<meta name="theme-color"[^>]*>/g).length === 1);
  assert.match(html, /meta\[name="theme-color"\]/);                       // the head script, before first paint
  assert.match(read('js/main.js'), /meta\[name="theme-color"\]/);          // the dark-mode switch
  // the colors it uses are the page backgrounds of the two themes
  const css = read('style.css');
  const dark = /:root\[data-theme="dark"\] \{[^}]*--bg-white: (#[0-9a-f]+)/i.exec(css)?.[1];
  const light = /--bg-white: (#[0-9a-f]+)/i.exec(css)?.[1];
  assert.ok(html.includes(`'${dark}'`) && html.includes(`'#ffffff'`) && light === '#fff', 'theme-color matches --bg-white in both themes');
});

test('site: dialogs sit outside #game-container, which main.js makes inert while one is open', () => {
  // walk the <div> nesting to find where #game-container ends
  const start = html.indexOf('<div id="game-container"');
  let depth = 0, end = -1;
  for (const m of html.matchAll(/<div\b|<\/div>/g)) {
    if (m.index < start) continue;
    depth += m[0] === '</div>' ? -1 : 1;
    if (depth === 0) { end = m.index; break; }
  }
  assert.ok(start >= 0 && end > start, 'found #game-container');
  const modals = [...html.matchAll(/<div id="[^"]+" class="modal-overlay[^"]*"[^>]*role="dialog"/g)];
  assert.ok(modals.length >= 5, 'the five dialogs are there');
  for (const m of modals) assert.ok(m.index > end, `${m[0].slice(0, 30)}... is outside #game-container`);
  assert.match(read('js/main.js'), /\$\('game-container'\)\.inert = /);
});

// Offline off must remove this app's worker and caches only: the origin is shared with other apps.
async function runBootstrap({ stored }) {
  const code = tags(/<script>[\s\S]*?<\/script>/g).find(s => s.includes('getRegistrations')).replace(/^<script>|<\/script>$/g, '');
  const page = 'https://example.test/polyomino-panel/index.html?book=one-6&puzzle=2';
  const reg = scope => ({ scope, gone: false, unregister() { this.gone = true; } });
  const regs = ['https://example.test/', 'https://example.test/other-app/', 'https://example.test/polyomino-panel/',
    'https://example.test/polyomino-panel-2/'].map(reg);
  const deleted = [];
  const caches = { keys: async () => ['pp-shell-v1', 'pp-data-v1', 'msb-shell', 'other'], delete: async k => deleted.push(k) };
  const navigator = { serviceWorker: { getRegistrations: async () => regs, register: async () => {} } };
  vm.runInNewContext(code, {
    navigator, caches, window: { caches, addEventListener() {} }, location: new URL(page), URL, URLSearchParams, console,
    localStorage: { getItem: () => stored, setItem() {} },
  });
  await new Promise(resolve => setImmediate(resolve));
  return { removed: regs.filter(r => r.gone).map(r => r.scope), deleted };
}

test('site: with offline play off, only this app\'s worker and caches are removed', async () => {
  const { removed, deleted } = await runBootstrap({ stored: null });
  assert.deepEqual(removed, ['https://example.test/polyomino-panel/']);
  assert.deepEqual(deleted, ['pp-shell-v1', 'pp-data-v1']);
});

test('site: nothing unregisters every worker on the origin', async () => {
  assert.deepEqual((await runBootstrap({ stored: '1' })).removed, []);
  // the Settings switch removes workers too (js/main.js): it must filter by scope as well
  for (const src of [html, read('js/main.js')]) {
    for (const m of src.matchAll(/serviceWorker\.getRegistrations\(\)[^\n]*/g)) assert.match(m[0], /\.scope === own/, m[0]);
  }
});
