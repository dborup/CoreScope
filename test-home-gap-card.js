/**
 * Unit tests for #1034 M3, the Home page recruiting card
 * (public/home-gap-card.js).
 *
 * The real dagi-filter.js, analytics-dagi-areas.js and home-gap-card.js run
 * in ONE vm sandbox (tests/fake-dom.js), so the card is tested with M2's
 * real gap helpers (AnalyticsDagiAreas.gapHelpers) and the real Danish
 * collation, not copies. The comparison rows are in
 * GET /api/analytics/dagi-areas' shape (synthetic numbers, the server's one
 * gap definition from #1117).
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { makeDoc, flush } = require('./tests/fake-dom');

let passed = 0, failed = 0;
const queue = [];
function test(name, fn) { queue.push([name, fn]); }

// One sandbox with the three real files, as index.html loads them.
function sandbox() {
  const doc = makeDoc();
  const ctx = { window: {}, document: doc, console, Date, Math, Number, String, JSON, Array, Object, Set, Map, Promise,
    isFinite, isNaN, parseInt, encodeURIComponent, URLSearchParams, AbortController, Intl,
    fetch: () => new Promise(() => {}), localStorage: { getItem: () => null, setItem() {}, removeItem() {} } };
  vm.createContext(ctx);
  ['dagi-filter.js', 'analytics-dagi-areas.js', 'home-gap-card.js'].forEach((f) => {
    const p = path.join('public', f);
    vm.runInContext(fs.readFileSync(path.join(__dirname, p), 'utf8'), ctx, { filename: p });
  });
  return { doc, win: ctx.window };
}

function row(code, name, over) {
  return Object.assign({ code, name, nodes: 3, repeaters: 0, activeRepeaters: 0, observers: 0, observersListed: 0, gaps: undefined }, over || {});
}

// Kommuner with a mix of gaps, in the server's definition: an empty area
// has all three flags; a stale repeater counts (no no-repeater).
function rows() {
  return [
    row('0101', 'København', { repeaters: 22, activeRepeaters: 19, observersListed: 4 }),
    row('0270', 'Gribskov', { repeaters: 18, activeRepeaters: 18, gaps: ['no-observer'] }),
    row('0621', 'Kolding', { repeaters: 16, activeRepeaters: 15, gaps: ['no-observer'] }),
    // Ties with Kolding on active repeaters: Danish order puts Æ after K.
    row('0492', 'Ærø', { repeaters: 15, activeRepeaters: 15, gaps: ['no-observer'] }),
    row('0746', 'Skanderborg', { repeaters: 14, activeRepeaters: 14, gaps: ['no-observer'] }),
    row('0175', 'Rødovre', { repeaters: 1, activeRepeaters: 0, staleRepeaterLastSeen: '2026-11-28T10:00:00Z', gaps: ['no-observer'] }),
    row('0727', 'Odder', { nodes: 0, gaps: ['no-nodes', 'no-repeater', 'no-observer'] }),
    row('0187', 'Vallensbæk', { observersListed: 1, gaps: ['no-repeater'] }),
    row('0751', 'Aarhus', { repeaters: 71, activeRepeaters: 60, observersListed: 12 }),
  ];
}

function cmpResp(rs) {
  return { layer: 'kommune', param: 'kommune', generatedAt: '2026-12-04T10:00:00Z', rows: rs || rows() };
}

// A fake DagiFilter: on/off and gap links, with the real compareNames.
function fakeDagi(win, on, links) {
  return {
    enabled: () => Promise.resolve(on),
    gapLinks: () => links || { observerGuideUrl: '', hardwareUrl: '' },
    compareNames: win.DagiFilter.compareNames,
  };
}

const LINKS = { observerGuideUrl: '/observer/', hardwareUrl: 'https://example.org/hardware/' };

/* ---------- the selection ---------- */

test('select: counts the observer gaps (empty areas too, the one definition) and ranks the top 3 by active repeaters', () => {
  const { win } = sandbox();
  const s = win.HomeGapCard._test.select(rows(), win.DagiFilter.compareNames);
  assert.strictEqual(s.observer.count, 6);
  assert.deepStrictEqual(Array.from(s.observer.top, (r) => r.name), ['Gribskov', 'Kolding', 'Ærø']);
  assert.strictEqual(s.repeater.count, 2);
});

test('select: ties on active repeaters go by Danish name order (Ærø after Kolding), then the next', () => {
  const { win } = sandbox();
  const rs = rows().filter((r) => r.name !== 'Gribskov');
  const s = win.HomeGapCard._test.select(rs, win.DagiFilter.compareNames);
  assert.deepStrictEqual(Array.from(s.observer.top, (r) => r.name), ['Kolding', 'Ærø', 'Skanderborg']);
});

test('select: active repeaters rank, not the total (a stale-only kommune is last among them)', () => {
  const { win } = sandbox();
  const rs = [
    row('1', 'Alpha', { repeaters: 9, activeRepeaters: 1, gaps: ['no-observer'] }),
    row('2', 'Beta', { repeaters: 2, activeRepeaters: 2, gaps: ['no-observer'] }),
  ];
  const s = win.HomeGapCard._test.select(rs, win.DagiFilter.compareNames);
  assert.deepStrictEqual(Array.from(s.observer.top, (r) => r.name), ['Beta', 'Alpha']);
});

test('select: fewer than 3 gaps gives fewer; no gaps gives 0 and none', () => {
  const { win } = sandbox();
  const two = rows().filter((r) => ['Gribskov', 'Kolding', 'København'].includes(r.name));
  let s = win.HomeGapCard._test.select(two, win.DagiFilter.compareNames);
  assert.strictEqual(s.observer.count, 2);
  assert.strictEqual(s.observer.top.length, 2);
  s = win.HomeGapCard._test.select([rows()[0]], win.DagiFilter.compareNames);
  assert.strictEqual(s.observer.count, 0);
  assert.strictEqual(s.observer.top.length, 0);
  assert.strictEqual(s.repeater.count, 0);
  s = win.HomeGapCard._test.select(null, win.DagiFilter.compareNames);
  assert.strictEqual(s.observer.count, 0);
});

test('select: a kommune with 0 active repeaters never enters the top 3 (N1); the count keeps it', () => {
  const { win } = sandbox();
  const rs = [
    row('1', 'Aarhus', { repeaters: 3, activeRepeaters: 3, gaps: ['no-observer'] }),
    row('2', 'Albertslund', { repeaters: 0, activeRepeaters: 0, gaps: ['no-observer', 'no-repeater'] }),
    row('3', 'Allerød', { repeaters: 1, activeRepeaters: 0, gaps: ['no-observer'] }),
  ];
  const s = win.HomeGapCard._test.select(rs, win.DagiFilter.compareNames);
  assert.strictEqual(s.observer.count, 3);
  assert.deepStrictEqual(Array.from(s.observer.top, (r) => r.name), ['Aarhus']);
});

test('the Gaps view deep link is M2\'s: tab, layer, gap; the default sort is left out', () => {
  const { win } = sandbox();
  const H = win.AnalyticsDagiAreas.gapHelpers;
  assert.strictEqual(H.gapViewHash('kommune', 'observer'), '#/analytics?tab=dagi-areas&layer=kommune&gap=observer');
  assert.strictEqual(H.gapViewHash('kommune', 'repeater'), '#/analytics?tab=dagi-areas&layer=kommune&gap=repeater');
  // The M2 view reads it back as that gap list with its default sort.
  const v = win.AnalyticsDagiAreas._test.parseView(H.gapViewHash('kommune', 'observer'), null);
  assert.strictEqual(v.gap, 'observer');
  assert.strictEqual(v.layer, 'kommune');
  assert.strictEqual(v.sort, win.AnalyticsDagiAreas._test.defaultSort('observer'));
});

test('the card reuses M2\'s helpers: home-gap-card.js has no gap flag, link check or URL of its own', () => {
  const src = fs.readFileSync(path.join(__dirname, 'public', 'home-gap-card.js'), 'utf8');
  assert(!/no-observer|no-repeater/.test(src), 'a gap flag in the card: use gapHelpers.inGap');
  assert(!/https\?|javascript:/i.test(src), 'a URL check in the card: use gapHelpers.gapLinkList');
  assert(!/tab=dagi-areas/.test(src), 'the view URL in the card: use gapHelpers.gapViewHash');
  assert(!/innerHTML|insertAdjacentHTML/.test(src), 'an HTML sink in the card');
});

/* ---------- mount ---------- */

function mountWorld(o) {
  const { doc, win } = sandbox();
  const el = doc.createElement('div');
  el.hidden = true;
  const calls = [];
  const api = o.api || ((p, opts) => { calls.push([p, opts]); return Promise.resolve(o.resp || cmpResp()); });
  const p = win.HomeGapCard.mount(el, { doc, dagi: fakeDagi(win, o.on !== false, o.links), api, ttl: 300000 });
  return { doc, win, el, calls, p };
}

test('DAGI off: hidden, no comparison request', async () => {
  const w = mountWorld({ on: false, links: LINKS });
  await w.p; await flush();
  assert.strictEqual(w.el.hidden, true);
  assert.strictEqual(w.calls.length, 0);
});

test('DAGI on, no gapLinks: hidden, no comparison request', async () => {
  const w = mountWorld({ links: { observerGuideUrl: '', hardwareUrl: '' } });
  await w.p; await flush();
  assert.strictEqual(w.el.hidden, true);
  assert.strictEqual(w.calls.length, 0);
});

test('DAGI on, only unsafe gapLinks (javascript:, //host): hidden, no request', async () => {
  const w = mountWorld({ links: { observerGuideUrl: 'javascript:alert(1)', hardwareUrl: '//evil.example/x' } });
  await w.p; await flush();
  assert.strictEqual(w.el.hidden, true);
  assert.strictEqual(w.calls.length, 0);
});

test('DAGI on with links: ONE request to the comparison endpoint with the client TTL; the card shows', async () => {
  const w = mountWorld({ links: LINKS });
  await w.p; await flush();
  assert.strictEqual(w.calls.length, 1);
  assert.strictEqual(w.calls[0][0], '/analytics/dagi-areas?layer=kommune');
  assert.strictEqual(w.calls[0][1].ttl, 300000);
  assert.strictEqual(w.el.hidden, false);
  const h = w.el.find('home-gap-title')[0];
  assert.strictEqual(h.textContent, 'We are missing observers in 6 kommuner');
  const items = w.el.find('home-gap-item').map((li) => li.textContent);
  assert.deepStrictEqual(items, ['Gribskov · 18 active repeaters', 'Kolding · 15 active repeaters', 'Ærø · 15 active repeaters']);
  assert.strictEqual(w.el.find('home-gap-repeaters')[0].textContent, '2 kommuner have no repeater. See them');
});

test('the links: the Gaps view (observer and repeater) and the configured recruiting links', async () => {
  const w = mountWorld({ links: LINKS });
  await w.p; await flush();
  const links = w.el.all().filter((e) => e.tagName === 'A').map((a) => [a.textContent, a.href, a.target || '']);
  assert.deepStrictEqual(links, [
    ['See them', '#/analytics?tab=dagi-areas&layer=kommune&gap=repeater', ''],
    ['See all gaps', '#/analytics?tab=dagi-areas&layer=kommune&gap=observer', ''],
    ['Set up an observer', '/observer/', ''],
    ['Recommended hardware', 'https://example.org/hardware/', '_blank'],
  ]);
  const ext = w.el.all().find((e) => e.tagName === 'A' && e.target === '_blank');
  assert.strictEqual(ext.rel, 'noopener');
});

test('one safe link and one javascript: link: only the safe one shows', async () => {
  const w = mountWorld({ links: { observerGuideUrl: 'javascript:alert(1)', hardwareUrl: '/hardware/' } });
  await w.p; await flush();
  const hrefs = w.el.all().filter((e) => e.tagName === 'A').map((a) => a.href);
  assert(hrefs.includes('/hardware/'));
  assert(!hrefs.some((h) => /javascript:/i.test(h)), hrefs.join(' '));
});

test('a single gap reads in the singular; no repeater gap leaves its line out', async () => {
  const rs = [row('1', 'Gribskov', { repeaters: 1, activeRepeaters: 1, gaps: ['no-observer'] }), row('2', 'Aarhus', { observersListed: 2, repeaters: 3, activeRepeaters: 3 })];
  const w = mountWorld({ links: LINKS, resp: cmpResp(rs) });
  await w.p; await flush();
  assert.strictEqual(w.el.find('home-gap-title')[0].textContent, 'We are missing observers in 1 kommune');
  assert.deepStrictEqual(w.el.find('home-gap-item').map((li) => li.textContent), ['Gribskov · 1 active repeater']);
  assert.strictEqual(w.el.find('home-gap-repeaters').length, 0);
});

test('the lead names kommuner, not repeaters (N1)', async () => {
  const w = mountWorld({ links: LINKS });
  await w.p; await flush();
  assert.strictEqual(w.el.find('home-gap-lead')[0].textContent, 'Kommuner with the most active repeaters and no observer:');
});

test('observer gaps that all have 0 active repeaters: the title counts them, with no lead or top list (N1)', async () => {
  const rs = [
    row('1', 'Albertslund', { gaps: ['no-observer', 'no-repeater'] }),
    row('2', 'Allerød', { repeaters: 1, activeRepeaters: 0, gaps: ['no-observer'] }),
    row('3', 'Aarhus', { observersListed: 2, repeaters: 3, activeRepeaters: 3 }),
  ];
  const w = mountWorld({ links: LINKS, resp: cmpResp(rs) });
  await w.p; await flush();
  assert.strictEqual(w.el.hidden, false);
  assert.strictEqual(w.el.find('home-gap-title')[0].textContent, 'We are missing observers in 2 kommuner');
  assert.strictEqual(w.el.find('home-gap-lead').length, 0);
  assert.strictEqual(w.el.find('home-gap-item').length, 0);
  assert.strictEqual(w.el.find('home-gap-repeaters')[0].textContent, '1 kommune has no repeater. See them');
});

test('only repeater gaps: the title says repeaters, with no observer list', async () => {
  const rs = [row('1', 'Vallensbæk', { observersListed: 1, gaps: ['no-repeater'] }), row('2', 'Aarhus', { observersListed: 2, repeaters: 3, activeRepeaters: 3 })];
  const w = mountWorld({ links: LINKS, resp: cmpResp(rs) });
  await w.p; await flush();
  assert.strictEqual(w.el.hidden, false);
  assert.strictEqual(w.el.find('home-gap-title')[0].textContent, 'We are missing repeaters in 1 kommune');
  assert.strictEqual(w.el.find('home-gap-item').length, 0);
  const hrefs = w.el.all().filter((e) => e.tagName === 'A').map((a) => a.href);
  assert(hrefs.includes('#/analytics?tab=dagi-areas&layer=kommune&gap=repeater'), hrefs.join(' '));
});

test('no gaps at all: hidden', async () => {
  const w = mountWorld({ links: LINKS, resp: cmpResp([rows()[0], rows()[8]]) });
  await w.p; await flush();
  assert.strictEqual(w.el.hidden, true);
});

test('a failed request: hidden', async () => {
  const w = mountWorld({ links: LINKS, api: () => Promise.reject(new Error('HTTP 503')) });
  await w.p; await flush();
  assert.strictEqual(w.el.hidden, true);
});

test('a name with markup is text, never HTML', async () => {
  const rs = [row('1', '<img src=x onerror=alert(1)>', { repeaters: 5, activeRepeaters: 5, gaps: ['no-observer'] })];
  const w = mountWorld({ links: LINKS, resp: cmpResp(rs) });
  await w.p; await flush();
  const li = w.el.find('home-gap-item')[0];
  assert.strictEqual(li.textContent, '<img src=x onerror=alert(1)> · 5 active repeaters');
  assert(!li.all().some((e) => e.tagName === 'IMG'));
});

test('stop() before the answer: the old answer is not drawn', async () => {
  let resolve;
  const w = mountWorld({ links: LINKS, api: () => new Promise((r) => { resolve = r; }) });
  await flush();
  w.win.HomeGapCard.stop();
  resolve(cmpResp());
  await w.p; await flush();
  assert.strictEqual(w.el.hidden, true);
  assert.strictEqual(w.el.children.length, 0);
});

/* ---------- the default deps: /api/config/client, never /api/config/dagi ---------- */

// Home must not fetch the 29 KB /api/config/dagi before the postnummer field
// is touched (#1039 M1). Without a `dagi` dep the card reads DAGI on/off and
// the gap links from /api/config/client (MC_DAGI, MC_DAGI_GAP_LINKS) once
// MeshConfigReady settles, and never calls DagiFilter.enabled().
function defaultWorld(flags, ready) {
  const { doc, win } = sandbox();
  let enabledCalls = 0;
  win.DagiFilter.enabled = () => { enabledCalls++; return Promise.resolve(true); };
  win.MeshConfigReady = ready || Promise.resolve();
  Object.assign(win, flags);
  const el = doc.createElement('div');
  const calls = [];
  const api = (p, opts) => { calls.push([p, opts]); return Promise.resolve(cmpResp()); };
  const p = win.HomeGapCard.mount(el, { doc, api, ttl: 300000 });
  return { win, el, calls, p, enabledCalls: () => enabledCalls };
}

test('default deps: DAGI on and gap links from /api/config/client: the card, one comparison request, no DagiFilter.enabled()', async () => {
  const w = defaultWorld({ MC_DAGI: true, MC_DAGI_GAP_LINKS: LINKS });
  await w.p; await flush();
  assert.strictEqual(w.el.hidden, false);
  assert.strictEqual(w.calls.length, 1);
  assert.strictEqual(w.enabledCalls(), 0, 'the card fetched /api/config/dagi on Home');
  const hrefs = w.el.all().filter((e) => e.tagName === 'A').map((a) => a.href);
  assert.ok(hrefs.includes('/observer/') && hrefs.includes('https://example.org/hardware/'), 'links: ' + hrefs.join(' '));
});

test('default deps: DAGI off (MC_DAGI false) with gap links: hidden, no request of any kind', async () => {
  const w = defaultWorld({ MC_DAGI: false, MC_DAGI_GAP_LINKS: LINKS });
  await w.p; await flush();
  assert.strictEqual(w.el.hidden, true);
  assert.strictEqual(w.calls.length, 0);
  assert.strictEqual(w.enabledCalls(), 0);
});

test('default deps: DAGI on, no dagiGapLinks: hidden, no request of any kind', async () => {
  const w = defaultWorld({ MC_DAGI: true });
  await w.p; await flush();
  assert.strictEqual(w.el.hidden, true);
  assert.strictEqual(w.calls.length, 0);
  assert.strictEqual(w.enabledCalls(), 0);
});

test('default deps: waits for MeshConfigReady before reading the flags', async () => {
  let release;
  const ready = new Promise((r) => { release = r; });
  const w = defaultWorld({}, ready);
  await flush();
  assert.strictEqual(w.calls.length, 0, 'asked before the client config arrived');
  w.win.MC_DAGI = true;
  w.win.MC_DAGI_GAP_LINKS = LINKS;
  release();
  await w.p; await flush();
  assert.strictEqual(w.calls.length, 1);
  assert.strictEqual(w.el.hidden, false);
});

test('a second mount (Home re-rendered) drops the first one\'s answer', async () => {
  const { doc, win } = sandbox();
  const resolvers = [];
  const api = () => new Promise((r) => resolvers.push(r));
  const a = doc.createElement('div'), b = doc.createElement('div');
  const deps = { doc, dagi: fakeDagi(win, true, LINKS), api, ttl: 1 };
  win.HomeGapCard.mount(a, deps);
  await flush();
  const pb = win.HomeGapCard.mount(b, deps);
  await flush();
  resolvers.forEach((r) => r(cmpResp()));
  await pb; await flush();
  assert.strictEqual(a.children.length, 0, 'the old container was filled');
  assert.strictEqual(b.hidden, false);
});

/* ---------- refresh (#1248: theme-refresh patches, never rebuilds) ---------- */

// A drawn card whose gap links the test can change, as a config change would.
async function refreshWorld(links) {
  const { doc, win } = sandbox();
  const el = doc.createElement('div');
  const box = { links };
  const dagi = Object.assign(fakeDagi(win, true, links), { gapLinks: () => box.links });
  const calls = [];
  const api = (p) => { calls.push(p); return Promise.resolve(cmpResp()); };
  await win.HomeGapCard.mount(el, { doc, dagi, api, ttl: 300000 });
  await flush();
  const links_ = () => el.all().filter((e) => e.tagName === 'A').map((a) => [a.textContent, a.href]);
  return { doc, win, el, box, calls, links: links_ };
}

test('refresh with unchanged links: nothing is rebuilt and nothing is asked', async () => {
  const w = await refreshWorld(LINKS);
  const before = w.el.all();
  w.win.HomeGapCard.refresh(w.el);
  const after = w.el.all();
  assert.strictEqual(after.length, before.length);
  after.forEach((e, i) => assert.strictEqual(e, before[i], 'element replaced: ' + e.tagName + '.' + e.className));
  assert.strictEqual(w.calls.length, 1);
});

test('refresh with changed links: only the recruiting links change, in place; no request', async () => {
  const w = await refreshWorld(LINKS);
  const title = w.el.find('home-gap-title')[0];
  const items = w.el.find('home-gap-item');
  const view = w.el.find('home-gap-view');
  const row = w.el.find('home-gap-links')[0];
  w.box.links = { observerGuideUrl: '/observer-v2/', hardwareUrl: '' };
  w.win.HomeGapCard.refresh(w.el);
  assert.strictEqual(w.el.hidden, false);
  assert.strictEqual(w.el.find('home-gap-title')[0], title, 'title rebuilt');
  assert.deepStrictEqual(w.el.find('home-gap-item'), items, 'top list rebuilt');
  assert.deepStrictEqual(w.el.find('home-gap-view'), view, 'view links rebuilt');
  assert.strictEqual(w.el.find('home-gap-links')[0], row, 'link row rebuilt');
  assert.deepStrictEqual(w.links(), [
    ['See them', '#/analytics?tab=dagi-areas&layer=kommune&gap=repeater'],
    ['See all gaps', '#/analytics?tab=dagi-areas&layer=kommune&gap=observer'],
    ['Set up an observer', '/observer-v2/'],
  ]);
  assert.strictEqual(w.calls.length, 1);
  // And back: a second change patches the patched card.
  w.box.links = LINKS;
  w.win.HomeGapCard.refresh(w.el);
  assert.deepStrictEqual(w.links().slice(2), [['Set up an observer', '/observer/'], ['Recommended hardware', 'https://example.org/hardware/']]);
});

test('refresh to only unsafe links: the card hides, as mount would leave it', async () => {
  const w = await refreshWorld(LINKS);
  w.box.links = { observerGuideUrl: 'javascript:alert(1)', hardwareUrl: '' };
  w.win.HomeGapCard.refresh(w.el);
  assert.strictEqual(w.el.hidden, true);
  assert.strictEqual(w.el.children.length, 0);
});

test('refresh of a card not drawn, another element, or after stop(): nothing happens', async () => {
  const w = await refreshWorld(LINKS);
  const other = w.doc.createElement('div');
  w.box.links = { observerGuideUrl: '/x/', hardwareUrl: '' };
  w.win.HomeGapCard.refresh(other);
  assert.strictEqual(other.children.length, 0);
  assert.strictEqual(w.links()[2][1], '/observer/', 'another element patched this card');
  w.win.HomeGapCard.stop();
  w.win.HomeGapCard.refresh(w.el);
  assert.strictEqual(w.links()[2][1], '/observer/', 'patched after stop()');
  // Hidden (DAGI off): refresh draws nothing.
  const off = mountWorld({ on: false, links: LINKS });
  await off.p; await flush();
  off.win.HomeGapCard.refresh(off.el);
  assert.strictEqual(off.el.hidden, true);
  assert.strictEqual(off.el.children.length, 0);
});

(async () => {
  for (const [name, fn] of queue) {
    try { await fn(); passed++; console.log('  ✓ ' + name); }
    catch (e) { failed++; console.error('  ✗ ' + name + '\n    ' + (e && e.stack || e)); }
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
