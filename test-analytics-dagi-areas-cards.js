/**
 * Unit tests for #1230: in Analytics › Areas (DAGI), a click on a card
 * count lists the nodes behind it in place of "Busiest repeaters"
 * (public/analytics-dagi-areas.js), from
 * GET /api/analytics/dagi-area/nodes?layer=&key=&kind= (cmd/server
 * dagi_area_nodes.go). The real file runs in a vm sandbox
 * (tests/fake-dom.js); the answers are in the server's shape (curled from a
 * local server, synthetic names).
 */
'use strict';
const assert = require('assert');
const { makeDoc, loadPublic, flush } = require('./tests/fake-dom');
const URLState = require('./public/url-state.js');

let passed = 0, failed = 0;
const queue = [];
function test(name, fn) { queue.push([name, fn]); }

function overview(over) {
  return Object.assign({
    layer: 'kommune', param: 'kommune', generatedAt: '2026-12-09T10:00:00Z', windowFrom: '2026-12-08T10:00:00Z', windowTo: '2026-12-09T10:00:00Z',
    partialWindow: false, coveredHours: 24, credit: 'DAGI credit',
    row: { code: '0751', name: 'Aarhus', areaKm2: 468.9, nodes: 7, repeaters: 5, activeRepeaters: 4, rooms: 1, companions: 1, sensors: 0, otherRoles: 0,
      active: 6, degraded: 1, silent: 1, new7d: 1, observers: 2, heard: 3, relayed: 1, avgHopsHeard: 1, avgHopsRelayed: 2, repeatersPer100Km2: 0.85 },
    heardPerHour: Array(24).fill(0), relayedPerHour: Array(24).fill(0),
    busiestRepeaters: [{ publicKey: 'ab'.repeat(32), name: 'AAR-Rptr-01', relayed: 12 }],
    totals: { nodes: 20, unpositioned: 0, outsideDenmark: 0 },
  }, over || {});
}

function list(kind, rows, over) {
  return Object.assign({ layer: 'kommune', param: 'kommune', code: '0751', name: 'Aarhus', kind: kind, generatedAt: '2026-12-09T10:00:00Z',
    windowFrom: '2026-12-08T10:00:00Z', windowTo: '2026-12-09T10:00:00Z', total: rows.length, truncated: false, limit: 500, rows: rows }, over || {});
}

const QUIET = [
  { publicKey: 'aa'.repeat(32), name: 'Aarhus quiet', role: 'companion', lastHeard: '2026-09-01T10:00:00Z', state: 'silent' },
  { publicKey: 'bb'.repeat(32), name: 'Aarhus stale', role: 'repeater', lastHeard: '2026-12-08T04:00:00Z', state: 'degraded' },
];
const OBSERVERS = [
  { publicKey: 'cc'.repeat(32), name: 'Aarhus C', role: 'repeater', lastHeard: '2026-12-09T09:59:00Z', observerId: 'CC'.repeat(32), observerName: 'AAR obs', lastObservation: '2026-12-09T09:50:00Z' },
  { publicKey: 'dd'.repeat(32), name: '<img src=x onerror=alert(1)>', role: 'repeater', lastHeard: '2026-12-09T09:59:00Z', observerId: 'DD'.repeat(32), observerName: '', lastObservation: '2026-12-09T09:00:00Z' },
];

// A world: the module, a container, a fake DagiFilter, a hash and a fetch
// that answers the overview and each list from `answers` by kind.
function world(opts) {
  opts = opts || {};
  const doc = makeDoc();
  const calls = [];
  const entry = { layer: 'kommune', param: 'kommune', code: '0751', name: 'Aarhus', label: 'Aarhus', title: 'Kommune' };
  const dagi = {
    enabled: () => Promise.resolve(true),
    ready: () => Promise.resolve(),
    selectedEntry: () => entry,
    queryString: () => '&kommune=0751',
    creditElement: () => null,
    compareNames: (a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
  };
  const answers = Object.assign({ quiet: list('quiet', QUIET), observers: list('observers', OBSERVERS), new: list('new', [QUIET[0]]) }, opts.answers || {});
  const held = [];
  const fetch = (url) => {
    const ok = (body) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
    if (/\/dagi-areas\?/.test(url)) return ok({ layer: 'kommune', param: 'kommune', rows: [], totals: {} });
    calls.push(url);
    if (/\/dagi-area\?/.test(url)) return ok(overview(opts.overview));
    const kind = /[?&]kind=([^&]+)/.exec(url)[1];
    if (opts.hold) return new Promise((resolve) => held.push(() => resolve({ ok: true, status: 200, json: () => Promise.resolve(answers[kind]) })));
    if (opts.fail) return Promise.resolve({ ok: false, status: 500, json: () => Promise.resolve({}) });
    return ok(answers[kind]);
  };
  const w = {
    doc, calls, held, hash: opts.hash || '#/analytics?tab=dagi-areas&kommune=0751', box: doc.createElement('div'),
    mod: loadPublic('analytics-dagi-areas.js', { document: doc, URLState, AbortController }).AnalyticsDagiAreas,
  };
  w.render = () => w.mod.render(w.box, { doc, dagi, fetch, urlState: URLState, getHash: () => w.hash, setHash: (h) => { w.hash = h; }, reveal() {} });
  w.find = (cls) => w.box.find(cls);
  w.card = (key) => w.box.all().find((e) => e.getAttribute('data-stat') === key);
  w.listCalls = () => calls.filter((u) => /dagi-area\/nodes/.test(u));
  return w;
}

async function settle() { for (let i = 0; i < 8; i++) await flush(); }

test('cardKind: every count card maps to its list kind; the others to none', () => {
  const t = world().mod._test;
  const want = { nodes: 'nodes', repeaters: 'repeaters', rooms: 'rooms', companions: 'companions', sensors: 'sensors', other: 'other',
    active: 'active', quiet: 'quiet', new: 'new', observers: 'observers' };
  Object.keys(want).forEach((k) => assert.strictEqual(t.cardKind(k), want[k], k));
  ['density', 'hops-heard', 'hops-relayed', 'heard', 'relayed', '', 'constructor', '__proto__', 'toString', 'Quiet'].forEach((k) => assert.strictEqual(t.cardKind(k), '', k));
  // Every card statCards draws for a count has a kind.
  t.statCards(overview({ row: Object.assign(overview().row, { otherRoles: 2 }) })).forEach((c) => {
    const counted = ['density', 'hops-heard', 'hops-relayed', 'heard', 'relayed'].indexOf(c[0]) < 0;
    assert.strictEqual(!!t.cardKind(c[0]), counted, c[0]);
  });
});

test('the hash round-trip: card= is written, read back, checked and removed', () => {
  const t = world().mod._test;
  const base = '#/analytics?tab=dagi-areas&kommune=0751&layer=kommune';
  ['nodes', 'quiet', 'new', 'observers', 'other'].forEach((k) => {
    const h = URLState.updateHashParams(t.cardParams(k), base);
    assert.ok(h.indexOf('card=' + k) > 0, h);
    assert.ok(h.indexOf('kommune=0751') > 0 && h.indexOf('layer=kommune') > 0, 'keeps the other params: ' + h);
    assert.strictEqual(t.parseCard(h), k);
    assert.strictEqual(URLState.updateHashParams(t.cardParams(''), h), base, 'closing removes it');
  });
  ['', 'density', 'degraded', 'inactive-repeaters', '<b>', 'Quiet'].forEach((bad) => assert.strictEqual(t.parseCard(base + '&card=' + encodeURIComponent(bad)), '', bad));
  assert.strictEqual(t.parseCard(base), '');
});

test('the count cards are buttons with aria-pressed; the other cards stay plain', async () => {
  const w = world();
  await w.render();
  await settle();
  ['nodes', 'repeaters', 'rooms', 'companions', 'sensors', 'active', 'quiet', 'new', 'observers'].forEach((k) => {
    const c = w.card(k);
    assert.strictEqual(c.tagName, 'BUTTON', k);
    assert.strictEqual(c.type, 'button', k);
    assert.strictEqual(c.getAttribute('aria-pressed'), 'false', k);
  });
  ['density', 'hops-heard', 'heard', 'relayed'].forEach((k) => {
    assert.strictEqual(w.card(k).tagName, 'DIV', k);
    assert.strictEqual(w.card(k).getAttribute('aria-pressed'), null, k);
  });
  assert.strictEqual(w.listCalls().length, 0, 'no list before a click');
  assert.strictEqual(w.find('analytics-dagi-busiest').length, 1);
});

test('a click lists the nodes in place of the busiest repeaters; one request; card= in the hash', async () => {
  const w = world();
  await w.render();
  await settle();
  w.card('quiet').click();
  await settle();
  assert.deepStrictEqual(w.listCalls(), ['/api/analytics/dagi-area/nodes?layer=kommune&key=0751&kind=quiet']);
  assert.strictEqual(w.find('analytics-dagi-busiest').length, 0, 'the busiest box is replaced');
  const box = w.find('analytics-dagi-list')[0];
  assert.strictEqual(box.find('analytics-dagi-list-title')[0].textContent, 'Quiet nodes: Aarhus (2)');
  const rows = box.find('analytics-dagi-list-row');
  assert.strictEqual(rows.length, 2, 'the list length is the card count (degraded + silent)');
  assert.strictEqual(rows.length, Number(w.card('quiet').find('stat-value')[0].textContent));
  const links = box.find('analytics-dagi-list-name');
  assert.strictEqual(links[0].textContent, 'Aarhus quiet');
  assert.strictEqual(links[0].href, '#/nodes/' + 'aa'.repeat(32));
  assert.ok(box.find('analytics-dagi-list-detail')[0].textContent.indexOf('silent') >= 0);
  assert.ok(box.find('analytics-dagi-list-detail')[1].textContent.indexOf('degraded') >= 0);
  assert.strictEqual(w.card('quiet').getAttribute('aria-pressed'), 'true');
  assert.ok(w.card('quiet').classList.contains('selected'));
  assert.strictEqual(w.card('nodes').getAttribute('aria-pressed'), 'false');
  assert.strictEqual(URLState.parseHash(w.hash).params.card, 'quiet');
  assert.strictEqual(URLState.parseHash(w.hash).params.kommune, '0751', 'the other params stay');
});

test('a second click on the same card closes the list, with no request', async () => {
  const w = world();
  await w.render();
  await settle();
  w.card('quiet').click();
  await settle();
  w.card('quiet').click();
  await settle();
  assert.strictEqual(w.listCalls().length, 1);
  assert.strictEqual(w.find('analytics-dagi-list').length, 0);
  assert.strictEqual(w.find('analytics-dagi-busiest').length, 1, 'the busiest repeaters are back');
  assert.strictEqual(w.card('quiet').getAttribute('aria-pressed'), 'false');
  assert.ok(!('card' in URLState.parseHash(w.hash).params), w.hash);
});

test('the back button closes the list; another card switches it', async () => {
  const w = world();
  await w.render();
  await settle();
  w.card('quiet').click();
  await settle();
  w.card('observers').click();
  await settle();
  assert.strictEqual(w.card('quiet').getAttribute('aria-pressed'), 'false');
  assert.strictEqual(w.card('observers').getAttribute('aria-pressed'), 'true');
  const box = w.find('analytics-dagi-list')[0];
  assert.strictEqual(box.find('analytics-dagi-list-title')[0].textContent, 'Observers: Aarhus (2)');
  const links = box.find('analytics-dagi-list-name');
  assert.strictEqual(links[0].href, '#/observers/' + 'CC'.repeat(32), 'an observer row opens the observer');
  assert.strictEqual(links[1].textContent, '<img src=x onerror=alert(1)>', 'a name is text');
  assert.strictEqual(links[1].children.length, 0);
  const back = box.find('analytics-dagi-list-back')[0];
  assert.strictEqual(back.tagName, 'BUTTON');
  assert.strictEqual(back.textContent, 'Back to busiest repeaters');
  back.click();
  await settle();
  assert.strictEqual(w.find('analytics-dagi-list').length, 0);
  assert.strictEqual(w.find('analytics-dagi-busiest').length, 1);
  assert.strictEqual(w.card('observers').getAttribute('aria-pressed'), 'false');
  assert.ok(!('card' in URLState.parseHash(w.hash).params), w.hash);
  assert.strictEqual(w.listCalls().length, 2);
});

test('a deep link with card= restores the list after the overview', async () => {
  const w = world({ hash: '#/analytics?tab=dagi-areas&kommune=0751&card=new' });
  await w.render();
  await settle();
  assert.deepStrictEqual(w.listCalls(), ['/api/analytics/dagi-area/nodes?layer=kommune&key=0751&kind=new']);
  assert.strictEqual(w.card('new').getAttribute('aria-pressed'), 'true');
  assert.strictEqual(w.find('analytics-dagi-list-title')[0].textContent, 'New nodes (7 days): Aarhus (1)');
});

test('a deep link to a card the area does not show (other roles, 0) or an unknown one is dropped', async () => {
  for (const card of ['other', 'density', 'bogus']) {
    const w = world({ hash: '#/analytics?tab=dagi-areas&kommune=0751&card=' + card });
    await w.render();
    await settle();
    assert.strictEqual(w.listCalls().length, 0, card);
    assert.strictEqual(w.find('analytics-dagi-busiest').length, 1, card);
    assert.ok(!('card' in URLState.parseHash(w.hash).params), card + ': ' + w.hash);
  }
});

test('a truncated list says so; a failed one says so and keeps the back button', async () => {
  const many = Array.from({ length: 3 }, (_, i) => ({ publicKey: String(i).repeat(64), name: 'N' + i, role: 'companion', lastHeard: '2026-12-09T09:00:00Z' }));
  const w = world({ answers: { nodes: list('nodes', many, { total: 812, truncated: true, limit: 3 }) } });
  await w.render();
  await settle();
  w.card('nodes').click();
  await settle();
  assert.strictEqual(w.find('analytics-dagi-list-title')[0].textContent, 'Nodes: Aarhus (812)');
  assert.strictEqual(w.find('analytics-dagi-list-more')[0].textContent, 'Showing the first 3 of 812, by name.');
  const f = world({ fail: true });
  await f.render();
  await settle();
  f.card('quiet').click();
  await settle();
  assert.ok(f.find('analytics-dagi-list')[0].textContent.indexOf('Could not load') >= 0);
  assert.strictEqual(f.find('analytics-dagi-list-back').length, 1);
});

test('an answer that arrives after the list was closed is dropped', async () => {
  const w = world({ hold: true });
  await w.render();
  await settle();
  w.card('quiet').click();
  await settle();
  w.card('quiet').click(); // closed while loading
  await settle();
  w.held[0]();
  await settle();
  assert.strictEqual(w.find('analytics-dagi-list').length, 0);
  assert.strictEqual(w.find('analytics-dagi-busiest').length, 1);
});

let finished = 0;
process.on('exit', (code) => {
  if (code === 0 && finished !== queue.length) {
    console.error(`only ${finished} of ${queue.length} tests finished`);
    process.exitCode = 1;
  }
});
(async () => {
  for (const [name, fn] of queue) {
    try { await fn(); passed++; console.log('  ✓ ' + name); }
    catch (e) { failed++; console.error('  ✗ ' + name + '\n    ' + (e && e.stack || e)); }
    finished++;
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
