/**
 * #998 — Live: a visible "TV mode" button that builds and starts the kiosk
 * link (#883 kiosk, #968 operator preset).
 *
 * The real public/live-tv-mode.js, public/live-kiosk.js and
 * public/area-filter.js run in vm sandboxes with the shared fake DOM
 * (tests/fake-dom.js); nothing is copied.
 *   1. the link builder: tour order, bounds, theme, Moments, unknown and
 *      duplicate area keys dropped, the step cap, and a round trip through
 *      LiveKiosk.parseKioskParams (the kiosk's own rules);
 *   2. the dialog's defaults from the operator preset (window.MC_KIOSK_CFG);
 *   3. the dialog (fake DOM): the area list in tick order, the bounded
 *      seconds field, the theme, Moments shown only when the server has
 *      them, Start here, Copy link, the QR code, Escape and its listener;
 *   4. AreaFilter.list(): the cached areas config, one request at most;
 *   5. live.js, index.html and the customizer pointer (source pins);
 *   6. #1040 M3, one Danish area: buildHash/resolveChoice with an area
 *      (tour= spelled out, the area wins over a tour), the "What to show"
 *      choice only with DAGI on, the search listbox (textContent, keyboard),
 *      the prefill from Live's selection.
 * Usage: node test-998-live-tv-mode.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { makeDoc, loadPublic, flush } = require('./tests/fake-dom');

let passed = 0, failed = 0;
const tests = [];
function test(name, fn) { tests.push([name, fn]); }
const plain = (v) => JSON.parse(JSON.stringify(v === undefined ? null : v));
const eq = (a, b, m) => assert.deepStrictEqual(plain(a), b, m);

const K = loadPublic('live-kiosk.js').LiveKiosk;
const T = loadPublic('live-tv-mode.js').LiveTvMode;

// As /api/config/areas serves them: random order, key and label.
const AREAS = [
  { key: 'jyl', label: 'Jylland' },
  { key: 'sj', label: 'Sjælland' },
  { key: 'fyn', label: 'Fyn' },
];
const query = (hash) => {
  assert.ok(hash.indexOf('#/live?') === 0, 'not a Live link: ' + hash);
  return new URLSearchParams(hash.slice('#/live?'.length));
};
const build = (choice, o) => T.buildHash(Object.assign({ tour: [], every: 60, theme: 'dark', moments: true }, choice), (o && o.areas) || AREAS, K, o && o.preset);

// ── 1. The link builder ─────────────────────────────────────────────────────

test('buildHash: kiosk=1, the tour in the given order (not sorted), every and theme', () => {
  assert.strictEqual(build({ tour: ['sj', 'fyn', 'jyl'], every: 90, theme: 'light' }),
    '#/live?kiosk=1&tour=sj,fyn,jyl&every=90&theme=light');
  assert.strictEqual(build({ tour: ['jyl', 'sj'] }), '#/live?kiosk=1&tour=jyl,sj&every=60&theme=dark');
});

test('buildHash: an empty tour is written as tour= (a static view, not the preset tour)', () => {
  const h = build({ tour: [] }, { preset: { tour: ['sj', 'fyn'] } });
  assert.strictEqual(h, '#/live?kiosk=1&tour=&every=60&theme=dark');
  eq(K.parseKioskParams(query(h), { tour: ['sj', 'fyn'] }).tour, []);
});

test('buildHash: every within the kiosk bounds (15-3600, whole seconds); not a number is the preset value', () => {
  const every = (v, preset) => query(build({ every: v }, { preset })).get('every');
  const cases = [[5, '15'], [14, '15'], [15, '15'], [60.9, '60'], ['45', '45'], [' 120', '120'], [3600, '3600'], [3601, '3600'], [99999, '3600'], [-5, '15']];
  for (const [v, want] of cases) assert.strictEqual(every(v), want, 'every ' + JSON.stringify(v));
  assert.strictEqual(every('abc'), '60', 'NaN, no preset');
  assert.strictEqual(every('', { everySeconds: 30 }), '30', 'empty: the preset');
  assert.strictEqual(every(null, { everySeconds: 30 }), '30', 'null: the preset');
  assert.strictEqual(K.EVERY_MIN, 15);
  assert.strictEqual(K.EVERY_MAX, 3600);
});

test('buildHash: theme dark, light or auto; anything else is the preset theme, then dark', () => {
  for (const t of ['dark', 'light', 'auto']) assert.strictEqual(query(build({ theme: t })).get('theme'), t);
  assert.strictEqual(query(build({ theme: 'neon' })).get('theme'), 'dark');
  assert.strictEqual(query(build({ theme: 'Light' }, { preset: { theme: 'auto' } })).get('theme'), 'auto');
  assert.strictEqual(query(build({ theme: null }, { preset: { theme: 'light' } })).get('theme'), 'light');
});

test('buildHash: Moments off adds moments=0; on adds nothing (on is the kiosk default)', () => {
  assert.strictEqual(query(build({ moments: false })).get('moments'), '0');
  assert.strictEqual(query(build({ moments: true })).get('moments'), null);
  assert.ok(!/moments/.test(build({ moments: true })));
});

test('buildHash: unknown and duplicate area keys are dropped; the rest keep their order', () => {
  assert.strictEqual(query(build({ tour: ['nope', 'fyn', 'SJ', 'fyn', 'jyl', '', null, 7] })).get('tour'), 'fyn,jyl');
  // Case matters here: the dialog offers the configured keys only.
  assert.strictEqual(query(build({ tour: ['Fyn'] })).get('tour'), '');
  assert.strictEqual(query(build({ tour: ['fyn'] }, { areas: [] })).get('tour'), '', 'no areas configured');
});

test('buildHash: at most LiveKiosk.MAX_STEPS steps', () => {
  const many = Array.from({ length: 20 }, (_, i) => ({ key: 'a' + i, label: 'Area ' + i }));
  const tour = query(build({ tour: many.map((a) => a.key).reverse() }, { areas: many })).get('tour').split(',');
  assert.strictEqual(K.MAX_STEPS, 12);
  assert.strictEqual(tour.length, 12);
  assert.strictEqual(tour[0], 'a19', 'the first ticked stays first');
});

test('buildHash: a key is percent-encoded; a key the link cannot carry is not offered', () => {
  const areas = [{ key: 'Nord & Syd', label: 'NS' }, { key: 'a,b', label: 'comma' }, { key: ' pad', label: 'pad' }, { key: 'ø', label: 'oe' }];
  const h = build({ tour: ['ø', 'Nord & Syd', 'a,b', ' pad'] }, { areas });
  assert.ok(h.indexOf('tour=%C3%B8,Nord%20%26%20Syd&') !== -1, h);
  eq(K.parseKioskParams(query(h)).tour, ['ø', 'Nord & Syd']);
});

test('buildHash: round trip through LiveKiosk.parseKioskParams gives exactly the choice', () => {
  const preset = { tour: ['jyl'], everySeconds: 300, theme: 'auto' };
  const h = build({ tour: ['fyn', 'sj'], every: 45, theme: 'light', moments: false }, { preset });
  const p = K.parseKioskParams(query(h), preset);
  assert.strictEqual(p.kiosk, true);
  eq(p.tour, ['fyn', 'sj']);
  assert.strictEqual(p.every, 45);
  assert.strictEqual(p.theme, 'light');
  // Live reads moments= itself (live.js initMoments): moments=0 is off.
  assert.strictEqual(query(h).get('moments'), '0');
});

test('linkUrl: the page\'s origin and path with the hash; the query (cache busters) is dropped', () => {
  const loc = { origin: 'https://mesh.example', pathname: '/corescope/', search: '?r=123', hash: '#/live' };
  assert.strictEqual(T.linkUrl(loc, '#/live?kiosk=1&tour=&every=60&theme=dark'),
    'https://mesh.example/corescope/#/live?kiosk=1&tour=&every=60&theme=dark');
  assert.strictEqual(T.linkUrl({ origin: 'http://localhost:3000', pathname: '/' }, '#/live?kiosk=1'), 'http://localhost:3000/#/live?kiosk=1');
});

test('areaList: valid keys only, deduped by key, sorted by label', () => {
  const list = T.areaList([{ key: 'b', label: 'Beta' }, { key: 'a', label: 'alpha' }, { key: 'b', label: 'Again' },
    { key: '', label: 'empty' }, { key: 'x' }, null, { key: 'a,b', label: 'comma' }, { key: 'n', label: 7 }, { key: 'c', label: 'Gamma' }]);
  // No usable label: the key, as the kiosk's step label (resolveSteps).
  eq(list, [{ key: 'a', label: 'alpha' }, { key: 'b', label: 'Beta' }, { key: 'c', label: 'Gamma' }, { key: 'n', label: 'n' }, { key: 'x', label: 'x' }]);
  eq(T.areaList(null), []);
  eq(T.areaList({ key: 'a' }), []);
});

// ── 2. The defaults from the operator preset ────────────────────────────────

test('defaults: no preset is no tour, 60 s, dark, Moments on', () => {
  eq(T.defaults(null, AREAS, K), { tour: [], every: 60, theme: 'dark', moments: true });
});

test('defaults: the preset\'s tour (its order, keys matched as the kiosk does, unknown dropped), every and theme', () => {
  const preset = { tour: ['SJ', 'nope', 'jyl', 'sj'], everySeconds: 120, theme: 'light', tiles: ['rate'], remountHours: 2 };
  eq(T.defaults(preset, AREAS, K), { tour: ['sj', 'jyl'], every: 120, theme: 'light', moments: true });
});

test('defaults: an invalid preset value is the built-in default (LiveKiosk.SETTINGS.resolve)', () => {
  eq(T.defaults({ tour: 'sj', everySeconds: 5, theme: 'neon' }, AREAS, K), { tour: [], every: 60, theme: 'dark', moments: true });
  eq(T.defaults({ everySeconds: 3600 }, AREAS, K).every, 3600);
});

// ── 3. The dialog ───────────────────────────────────────────────────────────

function fakeQr() {
  const calls = { data: [] };
  const factory = (type, level) => {
    calls.type = type; calls.level = level;
    return { addData: (d) => calls.data.push(d), make: () => {}, getModuleCount: () => 3, isDark: (r, c) => (r + c) % 2 === 0 };
  };
  factory.calls = calls;
  return factory;
}

function openDialog(o) {
  o = o || {};
  const doc = makeDoc();
  const h = { doc, nav: [], copies: [], closed: 0, focused: 0 };
  const returnFocus = { focus: () => { h.focused++; } };
  h.ctl = T.open({
    doc,
    root: doc.body,
    K,
    areas: o.areas || AREAS,
    preset: o.preset || null,
    dagi: o.dagi || null,
    momentsAvailable: o.moments !== false,
    location: { origin: 'https://mesh.example', pathname: '/', search: '?r=1', hash: '#/live' },
    qrcode: o.qr === undefined ? fakeQr() : o.qr,
    copy: (text, ok, fail) => { h.copies.push(text); if (o.copyFails) fail(); else ok(); },
    navigate: (hash) => h.nav.push(hash),
    returnFocus,
    onClose: () => { h.closed++; },
  });
  h.root = doc.body.children[0];
  h.one = (cls) => { const f = h.root.find(cls); assert.strictEqual(f.length, 1, cls + ': ' + f.length); return f[0]; };
  h.boxes = () => h.root.find('live-tv-area-input');
  h.box = (key) => h.boxes().find((b) => b.getAttribute('data-area') === key);
  h.tick = (key, on) => { const b = h.box(key); b.checked = on; b.fire('change', { target: b }); };
  h.url = () => h.one('live-tv-url').textContent;
  h.orders = () => h.root.find('live-tv-area').map((li) => li.find('live-tv-area-label')[0].textContent + ':' + li.find('live-tv-order')[0].textContent);
  return h;
}

test('dialog: a modal labelled TV mode, in the root, with the areas sorted by label', () => {
  const h = openDialog();
  assert.strictEqual(h.doc.body.children.length, 1);
  assert.strictEqual(h.root.getAttribute('role'), 'dialog');
  assert.strictEqual(h.root.getAttribute('aria-modal'), 'true');
  const title = h.one('live-tv-title');
  assert.strictEqual(title.textContent, 'TV mode');
  assert.strictEqual(h.root.getAttribute('aria-labelledby'), title.id);
  eq(h.orders(), ['Fyn:', 'Jylland:', 'Sjælland:']);
  assert.strictEqual(h.url(), 'https://mesh.example/#/live?kiosk=1&tour=&every=60&theme=dark');
});

test('dialog: the tour is the tick order, shown as 1, 2, …; unticking renumbers', () => {
  const h = openDialog();
  h.tick('sj', true);
  h.tick('fyn', true);
  h.tick('jyl', true);
  eq(h.orders(), ['Fyn:2', 'Jylland:3', 'Sjælland:1']);
  assert.ok(h.url().endsWith('#/live?kiosk=1&tour=sj,fyn,jyl&every=60&theme=dark'), h.url());
  h.tick('sj', false);
  eq(h.orders(), ['Fyn:1', 'Jylland:2', 'Sjælland:']);
  assert.ok(/tour=fyn,jyl&/.test(h.url()), h.url());
  eq(h.ctl.state().tour, ['fyn', 'jyl']);
});

test('dialog: the preset fills it: its tour ticked in order, its seconds and its theme', () => {
  const h = openDialog({ preset: { tour: ['jyl', 'fyn'], everySeconds: 30, theme: 'auto' } });
  eq(h.orders(), ['Fyn:2', 'Jylland:1', 'Sjælland:']);
  assert.strictEqual(h.box('jyl').checked, true);
  assert.strictEqual(h.box('sj').checked, false);
  assert.strictEqual(h.one('live-tv-every').value, '30');
  assert.strictEqual(h.one('live-tv-theme').value, 'auto');
  assert.ok(h.url().endsWith('tour=jyl,fyn&every=30&theme=auto'), h.url());
});

test('dialog: seconds field bounded by the kiosk (min/max/step); a value outside is pulled in on change', () => {
  const h = openDialog();
  const inp = h.one('live-tv-every');
  assert.strictEqual(inp.type, 'number');
  assert.strictEqual(inp.getAttribute('min'), '15');
  assert.strictEqual(inp.getAttribute('max'), '3600');
  assert.strictEqual(inp.getAttribute('step'), '1');
  inp.value = '5';
  inp.fire('input', { target: inp });
  assert.ok(/&every=15&/.test(h.url()), 'input: ' + h.url());
  inp.fire('change', { target: inp });
  assert.strictEqual(inp.value, '15', 'shown as the kiosk will use it');
  inp.value = '90000';
  inp.fire('change', { target: inp });
  assert.strictEqual(inp.value, '3600');
  inp.value = '';
  inp.fire('change', { target: inp });
  assert.strictEqual(inp.value, '60', 'empty: the default');
});

test('dialog: the theme select offers dark, light and auto, and writes the link', () => {
  const h = openDialog();
  const sel = h.one('live-tv-theme');
  eq(sel.children.map((o) => o.value), ['dark', 'light', 'auto']);
  sel.value = 'light';
  sel.fire('change', { target: sel });
  assert.ok(h.url().endsWith('&theme=light'), h.url());
});

test('dialog: Moments on by default; off adds moments=0; not offered without server Moments', () => {
  const h = openDialog();
  const m = h.one('live-tv-moments');
  assert.strictEqual(m.checked, true);
  m.checked = false;
  m.fire('change', { target: m });
  assert.ok(h.url().endsWith('&moments=0'), h.url());
  const n = openDialog({ moments: false });
  assert.strictEqual(n.root.find('live-tv-moments').length, 0);
  assert.ok(!/moments/.test(n.url()));
});

test('dialog: at the step cap the unticked areas are disabled until one is unticked', () => {
  const many = Array.from({ length: 14 }, (_, i) => ({ key: 'k' + String(i).padStart(2, '0'), label: 'Area ' + String(i).padStart(2, '0') }));
  const h = openDialog({ areas: many });
  many.slice(0, 12).forEach((a) => h.tick(a.key, true));
  assert.strictEqual(h.box('k12').disabled, true);
  assert.strictEqual(h.box('k13').disabled, true);
  assert.strictEqual(h.box('k00').disabled, false, 'a ticked one can be unticked');
  h.tick('k03', false);
  assert.strictEqual(h.box('k12').disabled, false);
});

test('dialog: without configured areas it says the screen shows one view, and offers no list', () => {
  const h = openDialog({ areas: [] });
  assert.strictEqual(h.boxes().length, 0);
  assert.ok(/No areas are configured/.test(h.root.textContent), h.root.textContent);
});

test('dialog: Start here closes the dialog and navigates to the built link in this tab', () => {
  const h = openDialog();
  h.tick('fyn', true);
  h.one('live-tv-start').click();
  eq(h.nav, ['#/live?kiosk=1&tour=fyn&every=60&theme=dark']);
  assert.strictEqual(h.doc.body.children.length, 0, 'dialog removed');
  assert.strictEqual(h.closed, 1);
});

test('dialog: Copy link copies the full URL and says so; a failure says how to copy by hand', () => {
  const h = openDialog();
  h.tick('jyl', true);
  h.one('live-tv-copy').click();
  eq(h.copies, ['https://mesh.example/#/live?kiosk=1&tour=jyl&every=60&theme=dark']);
  assert.ok(/copied/i.test(h.one('live-tv-status').textContent));
  assert.strictEqual(h.one('live-tv-status').getAttribute('role'), 'status');
  assert.strictEqual(h.doc.body.children.length, 1, 'stays open');
  const f = openDialog({ copyFails: true });
  f.one('live-tv-copy').click();
  assert.ok(/select the link/i.test(f.one('live-tv-status').textContent), f.one('live-tv-status').textContent);
});

test('dialog: opening the QR code scrolls it into view once drawn (phone: it opens below the fold, #998)', () => {
  const h = openDialog();
  const btn = h.one('live-tv-qr-btn');
  const box = h.one('live-tv-qr');
  btn.click();
  eq(box.scrolls, [{ opts: { block: 'nearest' }, svg: 1 }]);
  h.tick('sj', true);
  assert.strictEqual(box.scrolls.length, 1, 'a redraw while editing does not scroll');
  btn.click();
  assert.strictEqual(box.scrolls.length, 1, 'hiding it does not scroll');
});

test('dialog: QR code of the full URL on demand, redrawn when the link changes; no button without the helper', () => {
  const qr = fakeQr();
  const h = openDialog({ qr });
  const btn = h.one('live-tv-qr-btn');
  const box = h.one('live-tv-qr');
  assert.strictEqual(box.hidden, true);
  assert.strictEqual(qr.calls.data.length, 0, 'nothing drawn before asked');
  btn.click();
  assert.strictEqual(box.hidden, false);
  assert.strictEqual(btn.getAttribute('aria-expanded'), 'true');
  assert.strictEqual(qr.calls.type, 0);
  assert.strictEqual(qr.calls.level, 'M');
  eq(qr.calls.data, ['https://mesh.example/#/live?kiosk=1&tour=&every=60&theme=dark']);
  const svg = box.children[0];
  assert.strictEqual(svg.tagName, 'SVG');
  // 3 modules plus a 4-module quiet zone on each side; the dark ones in one path.
  assert.strictEqual(svg.getAttribute('viewBox'), '0 0 11 11');
  const d = svg.children[0].getAttribute('d');
  assert.strictEqual((d.match(/M/g) || []).length, 5, d);
  assert.ok(d.indexOf('M4 4h1v1h-1z') === 0, d);
  h.tick('sj', true);
  assert.strictEqual(qr.calls.data[qr.calls.data.length - 1], 'https://mesh.example/#/live?kiosk=1&tour=sj&every=60&theme=dark');
  btn.click();
  assert.strictEqual(box.hidden, true);
  const n = openDialog({ qr: null });
  assert.strictEqual(n.root.find('live-tv-qr-btn').length, 0);
});

test('dialog: Escape, the close button and the backdrop close it; the keydown listener goes, focus returns', () => {
  for (const how of ['escape', 'button', 'backdrop']) {
    const h = openDialog();
    assert.strictEqual(h.doc.count('keydown'), 1);
    if (how === 'escape') h.doc.fire('keydown', { key: 'Escape' });
    else if (how === 'button') h.one('live-tv-close').click();
    else h.root.fire('click', { target: h.root });
    assert.strictEqual(h.doc.body.children.length, 0, how);
    assert.strictEqual(h.doc.count('keydown'), 0, how + ': listener left');
    assert.strictEqual(h.closed, 1, how);
    assert.strictEqual(h.focused, 1, how + ': focus');
    h.ctl.close();
    assert.strictEqual(h.closed, 1, how + ': close() twice is one close');
  }
  const h = openDialog();
  h.one('live-tv-panel').fire('click', { target: h.one('live-tv-panel') });
  assert.strictEqual(h.doc.body.children.length, 1, 'a click inside does not close');
});

test('dialog: every target is at least 44 px (the CSS), and the panel fits 375x560 (scrolls inside)', () => {
  const css = fs.readFileSync(path.join(__dirname, 'public/live.css'), 'utf8');
  const at = css.indexOf('/* #998');
  assert.ok(at >= 0, 'no #998 block in live.css');
  const block = css.slice(at);
  const rules = [...block.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .map((m) => ({ sels: m[1].split(',').map((s) => s.trim()), body: m[2] }));
  ['.live-tv-btn', '.live-tv-close', '.live-tv-action', '.live-tv-area', '.live-tv-every', '.live-tv-theme', '.live-tv-check']
    .forEach((sel) => assert.ok(rules.some((r) => r.sels.includes(sel) && /min-height:\s*44px/.test(r.body) &&
      (sel === '.live-tv-area' || sel === '.live-tv-check' || /min-width:\s*44px/.test(r.body))), sel + ' < 44 px'));
  assert.ok(/\.live-tv-panel\s*\{[^}]*max-height:[^}]*overflow-y: auto/.test(block), 'the panel scrolls inside');
  assert.ok(!/#[0-9a-fA-F]{3,8}\b/.test(block.replace(/\/\*[\s\S]*?\*\//g, '')), 'a hard-coded colour');
});

// ── 4. AreaFilter.list(): the cached areas config ───────────────────────────

test('AreaFilter.list(): one /api/config/areas request for any number of callers; a copy each time', async () => {
  let fetches = 0, release;
  const gate = new Promise((r) => { release = r; });
  const W = loadPublic('area-filter.js', {
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    fetch: (url) => { fetches++; assert.strictEqual(url, '/api/config/areas'); return gate.then(() => ({ json: () => AREAS })); },
  });
  const A = W.AreaFilter;
  const a = A.list(), b = A.list();
  release();
  const [la, lb] = await Promise.all([a, b]);
  assert.strictEqual(fetches, 1, 'concurrent callers share one request');
  const want = plain(AREAS);
  eq(la, want);
  la.push({ key: 'x', label: 'X' });
  eq(await A.list(), want, 'a copy');
  assert.strictEqual(fetches, 1, 'cached');
  await flush();
});

// ── 6. #1040 M3: one Danish area ────────────────────────────────────────────

const AARHUS = { param: 'kommune', code: '0751' };
test('buildHash: an area writes tour= and its param last: the kiosk shows that one area', () => {
  assert.strictEqual(build({ area: AARHUS }), '#/live?kiosk=1&tour=&every=60&theme=dark&kommune=0751');
  assert.strictEqual(build({ area: AARHUS, moments: false, every: 90, theme: 'light' }),
    '#/live?kiosk=1&tour=&every=90&theme=light&moments=0&kommune=0751');
  for (const param of K.AREA_PARAMS) {
    const p = K.parseKioskParams(query(build({ area: { param, code: '42' } })), null);
    eq(p.area, { param, code: '42' }, param);
  }
});

test('buildHash: the area wins over a tour, and tour= stays in the link even with an operator preset tour', () => {
  const preset = { tour: ['sj', 'fyn'] };
  const h = build({ tour: ['jyl', 'sj'], area: AARHUS }, { preset });
  assert.strictEqual(h, '#/live?kiosk=1&tour=&every=60&theme=dark&kommune=0751');
  const p = K.parseKioskParams(query(h), preset);
  eq(p.tour, [], 'the preset tour must not run');
  eq(p.area, AARHUS);
});

test('resolveChoice: an area only with a kiosk param and a code; the code is percent-encoded in the link', () => {
  eq(T.resolveChoice({ area: AARHUS }, AREAS, K).area, AARHUS);
  eq(T.resolveChoice({ area: { param: 'nope', code: '0751' } }, AREAS, K).area, null);
  eq(T.resolveChoice({ area: { param: 'kommune', code: '' } }, AREAS, K).area, null);
  eq(T.resolveChoice({ area: { param: 'kommune', code: '  ' } }, AREAS, K).area, null);
  eq(T.resolveChoice({ area: null, tour: ['fyn'] }, AREAS, K).area, null);
  eq(T.resolveChoice({ tour: ['fyn'] }, AREAS, K).tour, ['fyn'], 'no area: the tour as before');
  // Review PR#1310 N4: an area the kiosk cannot read is no area, so it
  // does not drop the tour of the same choice (the AREA_PARAMS whitelist).
  const bad = T.resolveChoice({ area: { param: 'nope', code: '0751' }, tour: ['fyn', 'sj'] }, AREAS, K);
  eq([bad.tour, bad.area], [['fyn', 'sj'], null]);
  assert.strictEqual(build({ area: { param: 'nope', code: '0751' }, tour: ['fyn'] }), '#/live?kiosk=1&tour=fyn&every=60&theme=dark');
  assert.ok(build({ area: { param: 'postnr', code: 'a&b c' } }).endsWith('&postnr=a%26b%20c'));
});

// A DagiFilter stand-in with the shape of DagiFilter.search() and entryFor().
function fakeDagi(o) {
  o = o || {};
  const rows = [
    { layer: 'kommune', param: 'kommune', title: 'Kommune', code: '0751', label: 'Aarhus' },
    { layer: 'kommune', param: 'kommune', title: 'Kommune', code: '0461', label: 'Odense' },
    { layer: 'postnummer', param: 'postnr', title: 'Postnr', code: '8000', label: '8000 Aarhus C' },
    { layer: 'postnummer', param: 'postnr', title: 'Postnr', code: '1050', label: '1050–1473 København K', codes: ['1050', '1051'] },
    { layer: 'region', param: 'dkregion', title: 'Region', code: '1082', label: '<img src=x onerror=alert(1)>' },
  ];
  const d = { searches: 0, selected: o.selected || null };
  d.search = (q) => {
    d.searches++;
    q = String(q || '').trim().toLowerCase();
    if (!q) return [];
    const out = [];
    rows.forEach((r) => {
      if (r.label.toLowerCase().split(/[\s–]+/).every((w) => w.indexOf(q) !== 0) && r.code.indexOf(q) !== 0) return;
      let l = out.find((x) => x.layer === r.layer);
      if (!l) out.push(l = { layer: r.layer, param: r.param, title: r.title, hits: [], more: 0 });
      l.hits.push({ code: r.code, label: r.label, note: '' });
    });
    return out;
  };
  d.entryFor = (sel) => {
    const r = sel && rows.find((x) => x.param === sel.param && (x.code === sel.code || (x.codes || []).includes(sel.code)));
    return r ? { layer: r.layer, param: r.param, code: r.code, label: r.label, title: r.title } : null;
  };
  return d;
}
const typeIn = (h, text) => { const f = h.one('live-tv-dagi-input'); f.value = text; f.fire('input', { target: f }); };
const key = (h, k) => { const f = h.one('live-tv-dagi-input'); return f.fire('keydown', { key: k, target: f }); };
const hits = (h) => h.root.find('live-tv-hit');
const showArea = (h) => { const r = h.root.find('live-tv-show-input').find((b) => b.value === 'area'); r.checked = true; r.fire('change', { target: r }); };
const showTour = (h) => { const r = h.root.find('live-tv-show-input').find((b) => b.value === 'tour'); r.checked = true; r.fire('change', { target: r }); };

test('dialog: with DAGI off there is no "What to show" choice and no area in the link', () => {
  const h = openDialog({ preset: { tour: ['fyn'] } });
  assert.strictEqual(h.root.find('live-tv-show').length, 0, 'the choice is offered with DAGI off');
  assert.strictEqual(h.root.find('live-tv-dagi-input').length, 0, 'the area field is offered with DAGI off');
  assert.ok(h.url().endsWith('#/live?kiosk=1&tour=fyn&every=60&theme=dark'), h.url());
  assert.ok(!K.AREA_PARAMS.some((p) => new RegExp('[?&]' + p + '=').test(h.url())), h.url());
  assert.ok(!h.one('live-tv-tour').hidden);
  h.ctl.close();
});

test('dialog: with DAGI on, "What to show" offers Tour of areas (the default, as before) and One Danish area', () => {
  const dagi = fakeDagi();
  const h = openDialog({ dagi, preset: { tour: ['fyn'] } });
  const radios = h.root.find('live-tv-show-input');
  eq(radios.map((r) => r.value + ':' + r.checked), ['tour:true', 'area:false']);
  eq(radios.map((r) => r.parentNode.textContent), ['Tour of areas', 'One Danish area']);
  assert.ok(radios.every((r) => r.type === 'radio' && r.name === radios[0].name && r.name));
  assert.ok(!h.one('live-tv-tour').hidden && h.one('live-tv-dagi').hidden);
  assert.ok(h.url().endsWith('#/live?kiosk=1&tour=fyn&every=60&theme=dark'), h.url());
  assert.strictEqual(dagi.searches, 0, 'nothing searched before the viewer types');
  h.ctl.close();
});

test('dialog: One Danish area: type, the hits as a listbox (textContent), a tap picks it; the choice is exclusive', () => {
  const h = openDialog({ dagi: fakeDagi(), preset: { tour: ['fyn'] } });
  showArea(h);
  assert.ok(h.one('live-tv-tour').hidden && !h.one('live-tv-dagi').hidden, 'the tour list stays shown');
  assert.ok(h.one('live-tv-every').parentNode.hidden, 'seconds per area is for a tour');
  assert.ok(h.ctl.hash().endsWith('#/live?kiosk=1&tour=&every=60&theme=dark'), 'no pick yet: one fixed view, not the tour: ' + h.ctl.hash());
  assert.strictEqual(h.url(), 'Pick an area first.', 'no pick yet: the link line shows no link');
  const field = h.one('live-tv-dagi-input');
  const list = h.one('live-tv-hits');
  assert.strictEqual(list.getAttribute('role'), 'listbox');
  assert.strictEqual(field.getAttribute('role'), 'combobox');
  assert.strictEqual(field.getAttribute('aria-controls'), list.id);
  assert.strictEqual(field.getAttribute('aria-expanded'), 'false');
  typeIn(h, 'aar');
  assert.strictEqual(field.getAttribute('aria-expanded'), 'true');
  eq(hits(h).map((o) => o.getAttribute('role') + ':' + o.find('live-tv-hit-label')[0].textContent + ':' + o.find('live-tv-hit-meta')[0].textContent),
    ['option:Aarhus:Kommune', 'option:8000 Aarhus C:Postnr']);
  hits(h)[0].click();
  assert.strictEqual(field.value, 'Aarhus');
  assert.strictEqual(field.getAttribute('aria-expanded'), 'false');
  assert.ok(list.hidden);
  assert.strictEqual(h.one('live-tv-dagi-picked').textContent, 'Shows Aarhus (Kommune).');
  assert.ok(h.url().endsWith('#/live?kiosk=1&tour=&every=60&theme=dark&kommune=0751'), h.url());
  eq(h.ctl.state().tour, []);
  eq(h.ctl.state().area, AARHUS);
  // Back to the tour: its ticks are kept, and the area leaves the link.
  showTour(h);
  assert.ok(h.url().endsWith('#/live?kiosk=1&tour=fyn&every=60&theme=dark'), h.url());
  showArea(h);
  assert.ok(h.url().endsWith('&kommune=0751'), 'the pick is kept: ' + h.url());
  h.one('live-tv-start').click();
  eq(h.nav, ['#/live?kiosk=1&tour=&every=60&theme=dark&kommune=0751']);
});

test('dialog: a hit\'s name is text, never markup; typing again drops the pick until a hit is chosen', () => {
  const h = openDialog({ dagi: fakeDagi() });
  showArea(h);
  typeIn(h, '1082');
  const o = hits(h)[0];
  assert.strictEqual(o.find('live-tv-hit-label')[0].textContent, '<img src=x onerror=alert(1)>');
  assert.strictEqual(o.find('live-tv-hit-label')[0].children.length, 0);
  o.click();
  assert.ok(h.url().endsWith('&dkregion=1082'), h.url());
  typeIn(h, 'Odens');
  assert.strictEqual(h.url(), 'Pick an area first.', 'a stale pick: ' + h.url());
  assert.ok(h.ctl.hash().endsWith('&theme=dark'), 'a stale pick: ' + h.ctl.hash());
  assert.strictEqual(h.one('live-tv-dagi-picked').textContent, 'Pick an area from the list.');
  typeIn(h, 'nowhere');
  eq(hits(h), []);
  assert.strictEqual(h.one('live-tv-dagi-empty').hidden, false, 'no "no area" line');
  h.ctl.close();
});

test('dialog: the keyboard: ArrowDown/ArrowUp move the active option, Enter picks it, Escape closes only the list', () => {
  const h = openDialog({ dagi: fakeDagi() });
  showArea(h);
  const field = h.one('live-tv-dagi-input');
  typeIn(h, 'aar');
  assert.strictEqual(field.getAttribute('aria-activedescendant'), null);
  key(h, 'ArrowDown');
  assert.strictEqual(field.getAttribute('aria-activedescendant'), hits(h)[0].id);
  assert.strictEqual(hits(h)[0].getAttribute('aria-selected'), 'true');
  key(h, 'ArrowDown');
  assert.strictEqual(field.getAttribute('aria-activedescendant'), hits(h)[1].id);
  assert.strictEqual(hits(h)[0].getAttribute('aria-selected'), 'false');
  key(h, 'ArrowDown');
  assert.strictEqual(field.getAttribute('aria-activedescendant'), hits(h)[1].id, 'stops at the last');
  key(h, 'ArrowUp');
  const e = key(h, 'Enter');
  assert.ok(e.defaultPrevented, 'Enter must not submit anything');
  assert.ok(h.url().endsWith('&kommune=0751'), h.url());
  // With one hit, Enter picks it without an arrow.
  typeIn(h, 'odense');
  key(h, 'Enter');
  assert.ok(h.url().endsWith('&kommune=0461'), h.url());
  typeIn(h, 'aar');
  const esc = key(h, 'Escape');
  assert.ok(esc.defaultPrevented && h.one('live-tv-hits').hidden, 'Escape closes the open list');
  assert.strictEqual(h.closed, 0, 'and not the dialog');
  h.doc.fire('keydown', esc);
  assert.strictEqual(h.closed, 0, 'the dialog leaves an Escape the field has used alone');
  h.doc.fire('keydown', { key: 'Escape' });
  assert.strictEqual(h.closed, 1, 'a second Escape closes the dialog');
});

test('dialog: prefilled with Live\'s DAGI selection (a street postcode gives its group); unknown: no prefill', () => {
  const h = openDialog({ dagi: fakeDagi({ selected: { param: 'postnr', code: '1051' } }), preset: { tour: ['fyn'] } });
  eq(h.root.find('live-tv-show-input').map((r) => r.value + ':' + r.checked), ['tour:false', 'area:true']);
  assert.strictEqual(h.one('live-tv-dagi-input').value, '1050–1473 København K');
  assert.ok(h.url().endsWith('#/live?kiosk=1&tour=&every=60&theme=dark&postnr=1050'), h.url());
  h.ctl.close();
  const u = openDialog({ dagi: fakeDagi({ selected: { param: 'kommune', code: '9999' } }) });
  eq(u.root.find('live-tv-show-input').map((r) => r.checked), [true, false]);
  assert.strictEqual(u.one('live-tv-dagi-input').value, '');
  u.ctl.close();
});

test('dialog: review: no actions before an area is picked; a picked label is not searched again; the list hint for more hits', () => {
  const dagi = fakeDagi();
  const many = [{ layer: 'postnummer', param: 'postnr', title: 'Postnr', hits: [{ code: '8000', label: '8000 Aarhus C', note: '' }], more: 12 }];
  const h = openDialog({ dagi });
  const actions = () => ['live-tv-start', 'live-tv-copy', 'live-tv-qr-btn'].map((c) => h.one(c).disabled);
  eq(actions(), [false, false, false], 'the tour mode is as before');
  h.one('live-tv-qr-btn').click();
  showArea(h);
  eq(actions(), [true, true, true], 'a link without the area would show the whole mesh');
  assert.ok(h.one('live-tv-qr').hidden, 'the QR code of a link that is not offered');
  typeIn(h, 'aar');
  hits(h)[1].click();
  eq(actions(), [false, false, false]);
  // The field holds the pick's label: an arrow opens no "no match" list.
  const searched = dagi.searches;
  key(h, 'ArrowDown');
  assert.strictEqual(dagi.searches, searched, 'the label was searched');
  assert.ok(h.one('live-tv-dagi-empty').hidden && h.one('live-tv-hits').hidden);
  // A capped search says so.
  dagi.search = () => many;
  typeIn(h, '8');
  assert.strictEqual(h.one('live-tv-dagi-more').hidden, false);
  assert.strictEqual(h.one('live-tv-dagi-more').textContent, '12 more match: type more of the name.');
  typeIn(h, '');
  assert.ok(h.one('live-tv-dagi-more').hidden);
  h.ctl.close();
});

test('dialog: review: a tap pick refocuses the field, Tab and the tour close the list', () => {
  let focused = null;
  const h = openDialog({ dagi: fakeDagi({ selected: AARHUS }) });
  const field = h.one('live-tv-dagi-input');
  field.focus = () => { focused = field; };
  typeIn(h, 'aar');
  hits(h)[0].click();
  assert.strictEqual(focused, field, 'the focus went to the page behind');
  typeIn(h, 'aar');
  assert.ok(!h.one('live-tv-hits').hidden);
  const tab = key(h, 'Tab');
  assert.ok(!tab.defaultPrevented, 'Tab moves on');
  assert.ok(h.one('live-tv-hits').hidden && field.getAttribute('aria-expanded') === 'false', 'Tab left the list open');
  typeIn(h, 'aar');
  showTour(h);
  assert.ok(h.one('live-tv-hits').hidden, 'the tour left the list open');
  showArea(h);
  // ArrowDown on a closed list with text and no pick opens it.
  key(h, 'ArrowDown');
  assert.ok(!h.one('live-tv-hits').hidden, 'ArrowDown did not open the list');
  // Enter with several hits and none active picks nothing.
  typeIn(h, 'aar');
  key(h, 'Enter');
  assert.ok(!/kommune=|postnr=/.test(h.url()), h.url());
  h.ctl.close();
});

test('dialog: review PR#1310: the link line shows no link before a pick (a hint, not selectable as a link); the intro fits the mode', () => {
  const tourIntro = 'A link for a TV or wall screen: Live in full screen with big numbers, touring the areas you pick.';
  const areaIntro = 'A link for a TV or wall screen: Live in full screen with big numbers, showing the one Danish area you pick.';
  const off = openDialog();
  assert.strictEqual(off.one('live-tv-intro').textContent, tourIntro, 'DAGI off: as before');
  assert.ok(!off.one('live-tv-url').classList.contains('live-tv-url-none'));
  off.ctl.close();
  const h = openDialog({ dagi: fakeDagi(), preset: { tour: ['fyn'] } });
  const line = h.one('live-tv-url');
  assert.strictEqual(h.one('live-tv-intro').textContent, tourIntro);
  showArea(h);
  assert.strictEqual(h.one('live-tv-intro').textContent, areaIntro);
  assert.strictEqual(line.textContent, 'Pick an area first.');
  assert.ok(line.classList.contains('live-tv-url-none'));
  assert.ok(!/https?:|#\//.test(line.textContent), 'a link without the area: ' + line.textContent);
  typeIn(h, 'aar');
  assert.strictEqual(line.textContent, 'Pick an area first.', 'typing is no pick');
  hits(h)[0].click();
  assert.strictEqual(line.textContent, 'https://mesh.example/#/live?kiosk=1&tour=&every=60&theme=dark&kommune=0751');
  assert.ok(!line.classList.contains('live-tv-url-none'));
  showTour(h);
  assert.strictEqual(h.one('live-tv-intro').textContent, tourIntro);
  assert.strictEqual(line.textContent, 'https://mesh.example/#/live?kiosk=1&tour=fyn&every=60&theme=dark');
  h.ctl.close();
  // A prefill opens on the area: its intro from the start.
  const p = openDialog({ dagi: fakeDagi({ selected: AARHUS }) });
  assert.strictEqual(p.one('live-tv-intro').textContent, areaIntro);
  p.ctl.close();
});

test('dialog: the first focus is the shown choice (the area with a prefill, else the tour)', () => {
  const seen = [];
  const T2 = loadPublic('live-tv-mode.js').LiveTvMode;
  for (const selected of [null, AARHUS]) {
    const doc = makeDoc();
    const make = doc.createElement;
    doc.createElement = (t) => { const e = make(t); e.focus = () => seen.push(e.value || e.className); return e; };
    const ctl = T2.open({ doc, root: doc.body, K, areas: AREAS, preset: null, dagi: fakeDagi({ selected }), momentsAvailable: false,
      location: { origin: 'https://mesh.example', pathname: '/' }, qrcode: null, copy: () => {}, navigate: () => {}, returnFocus: null, onClose: () => {} });
    ctl.close();
  }
  eq(seen, ['tour', 'area']);
});

// ── 5. live.js, index.html, the customizer ──────────────────────────────────

const live = fs.readFileSync(path.join(__dirname, 'public/live.js'), 'utf8');
const html = fs.readFileSync(path.join(__dirname, 'public/index.html'), 'utf8');
test('dialog: Tab keeps the focus inside, also when it is outside the dialog (wraps at both ends)', () => {
  const h = openDialog({ moments: false });
  const order = [h.one('live-tv-close'), ...h.boxes(), h.one('live-tv-every'), h.one('live-tv-theme'),
    h.one('live-tv-start'), h.one('live-tv-copy'), h.one('live-tv-qr-btn')];
  let to = null;
  order.forEach((el) => { el.focus = () => { to = el; }; });
  const tab = (from, shift) => {
    to = null;
    h.doc.activeElement = from;
    const e = { key: 'Tab', shiftKey: !!shift, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
    h.doc.fire('keydown', e);
    return to;
  };
  const first = order[0], last = order[order.length - 1];
  assert.strictEqual(tab(last), first, 'Tab on the last');
  assert.strictEqual(tab(first, true), last, 'Shift+Tab on the first');
  assert.strictEqual(tab(order[2]), null, 'Tab in the middle is the browser\'s');
  // Focus outside the dialog (a click on the page behind, or on the
  // dialog's text in some browsers): Tab goes to the first, Shift+Tab to the last.
  const outside = h.doc.createElement('button');
  h.doc.body.appendChild(outside);
  assert.strictEqual(tab(outside), first, 'Tab from outside');
  assert.strictEqual(tab(outside, true), last, 'Shift+Tab from outside');
  h.ctl.close();
});

const tv = fs.readFileSync(path.join(__dirname, 'public/live-tv-mode.js'), 'utf8');

test('live.js: the TV mode button is in the node-filter row of the Live controls (the gear menu), not a row of its own', () => {
  const body = live.slice(live.indexOf('id="liveControlsBody"'), live.indexOf('<!-- /#liveHeader -->'));
  assert.ok(body.indexOf('id="liveTvModeBtn"') > 0, 'no button in #liveControlsBody');
  // The node-filter row: its `.live-toggles` div, up to the region filter
  // that follows it. Its 48px hit area sets the row's height, so a 44px
  // button there adds none (review PR#1022 F1/F2, #670).
  const rowStart = body.lastIndexOf('<div class="live-toggles">', body.indexOf('class="live-node-filter-wrap"'));
  const row = body.slice(rowStart, body.indexOf('id="liveRegionFilter"'));
  assert.ok(rowStart > 0 && row.indexOf('id="liveTvModeBtn"') > row.indexOf('id="liveNodeFilterCount"'), 'not after the node filter in its row');
  assert.ok(/<button type="button" id="liveTvModeBtn" class="vcr-btn live-tv-btn" aria-haspopup="dialog">TV mode<\/button>/.test(row));
  const css = fs.readFileSync(path.join(__dirname, 'public/live.css'), 'utf8');
  assert.ok(!/live-tv-toggles/.test(live + css), 'a row of its own');
  const px = (re) => { const m = css.replace(/\/\*[\s\S]*?\*\//g, '').match(re); assert.ok(m, String(re)); return Number(m[1]); };
  const hit = px(/\.live-toggles \.live-node-filter-hitarea\s*\{[^}]*min-height:\s*(\d+)px/);
  const btn = px(/\.live-tv-btn\s*\{[^}]*min-height:\s*(\d+)px/);
  assert.ok(btn >= 44 && btn <= hit, 'button ' + btn + ' px, row ' + hit + ' px');
});

test('live.js: it opens LiveTvMode with the cached areas, the preset and the kiosk rule; destroy() closes it', () => {
  const fn = live.slice(live.indexOf('async function openTvMode('), live.indexOf('function closeTvMode('));
  assert.ok(/AreaFilter\.list\(\)/.test(fn), 'areas not from the cached config');
  assert.ok(/LiveTvMode\.open\(/.test(fn) && /preset: window\.MC_KIOSK_CFG/.test(fn) && /K: window\.LiveKiosk/.test(fn), fn);
  assert.ok(/momentsAvailable: !!window\.MC_MOMENTS_CFG/.test(fn));
  assert.ok(!/\bapi\(|fetch\(/.test(fn), 'a request of its own');
  const destroy = live.slice(live.indexOf('function destroy()'));
  assert.ok(/closeTvMode\(\)/.test(destroy), 'destroy() leaves the dialog');
  // Wired with the other controls, before init()'s first await (#125, #220).
  const wire = live.slice(live.indexOf('  function wireLiveControls()'), live.indexOf('  function wireFollowNext()'));
  assert.ok(/wireTvMode\(\);/.test(wire), 'not wired in wireLiveControls()');
  const tvWire = live.slice(live.indexOf('  function wireTvMode()'), live.indexOf('  function setLiveHashParam('));
  assert.ok(/getElementById\('liveTvModeBtn'\)/.test(tvWire) && /openTvMode\(btn\)/.test(tvWire), tvWire);
  const init = live.slice(live.indexOf('  async function init(app)'), live.indexOf("    map = L.map('liveMap'"));
  assert.ok(!/getElementById\('liveTvModeBtn'\)/.test(init), 'init() reaches for the button itself');
});

test('live.js: the Live f shortcut does nothing while the TV mode dialog is open (review PR#1022 F3)', () => {
  const at = live.indexOf('_fullscreenKeyHandler = function (e) {');
  assert.ok(at > 0, 'no fullscreen key handler');
  const fn = live.slice(at, live.indexOf("window.addEventListener('keydown', _fullscreenKeyHandler)", at));
  const guard = fn.search(/if \(tvDialog\) return;/);
  assert.ok(guard > 0, 'no guard for the open dialog');
  assert.ok(guard < fn.indexOf('toggleFullscreen()'), 'guard after the toggle');
});

test('live.js: the dialog gets DagiFilter\'s loaded search only when the DAGI control is shown and on (#1040 M3)', () => {
  const fn = live.slice(live.indexOf('async function openTvMode('), live.indexOf('function closeTvMode('));
  assert.ok(/DagiFilter\.controlShown\(\)/.test(fn) && /await DagiFilter\.enabled\(\)/.test(fn), fn);
  assert.ok(/search: DagiFilter\.search/.test(fn) && /entryFor: DagiFilter\.entryFor/.test(fn) && /selected: DagiFilter\.getSelected\(\)/.test(fn), fn);
  assert.ok(/dagi: dagi\b/.test(fn), 'not handed to the dialog');
  assert.ok(!/DagiFilter\.init\(/.test(fn), 'init() writes the page\'s selection');
});

test('index.html loads live-tv-mode.js after live-kiosk.js and before live.js', () => {
  const k = html.indexOf('src="live-kiosk.js?v=__BUST__"'), t = html.indexOf('src="live-tv-mode.js?v=__BUST__"'), l = html.indexOf('src="live.js?v=__BUST__"');
  assert.ok(k > 0 && t > k && l > t, [k, t, l].join(' '));
});

test('live-tv-mode.js builds DOM only: no HTML sink', () => {
  const src = tv.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|createImgTag|createSvgTag|document\.write/.test(src));
});

test('the customizer\'s Display → Live kiosk section points to the TV mode button', () => {
  const { loadCustomizer } = require('./tests/customizer-sandbox');
  const c = loadCustomizer({ scripts: ['live-kiosk.js'], setup: (ctx) => { ctx.window.MC_KIOSK_CFG = null; } });
  const out = c.api.renderKioskSettings();
  assert.ok(/TV mode/.test(out), 'no pointer');
  assert.ok(/Live/.test(out) && /gear|settings/i.test(out), 'says where the button is');
});

test('docs/CUSTOMIZATION.md describes the TV mode button next to the kiosk preset', () => {
  const doc = fs.readFileSync(path.join(__dirname, 'docs/CUSTOMIZATION.md'), 'utf8');
  const at = doc.indexOf('### Live kiosk preset');
  assert.ok(at >= 0);
  const sec = doc.slice(at, doc.indexOf('\n## ', at));
  assert.ok(/\*\*TV mode\*\*/.test(sec) && /QR code/.test(sec) && /empty `tour=`/.test(sec), 'TV mode not described');
});

(async () => {
  console.log('\n=== #998 Live TV mode: link builder, dialog, wiring ===');
  for (const [name, fn] of tests) {
    try { await fn(); passed++; console.log('  ✓ ' + name); }
    catch (e) { failed++; console.error('  ✗ ' + name + '\n    ' + (e && e.stack || e)); }
  }
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})();
